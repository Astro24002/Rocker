import { createHash, randomUUID } from "node:crypto"
import { lstat as lstatLocal, mkdir as mkdirLocal, readdir as readdirLocal } from "node:fs/promises"
import { commitDownload, commitUpload, localVersion, remoteVersion, verifyCommittedFile, type FileVersion } from "./file-commit"
import { discardStage, entryType, makeDirectory, relayBytes, suggestCopyName } from "./remote-copy"
import { TransferQueue } from "./transfer-queue"
import { isDownloadName } from "./download-name"
import { verifyCopy } from "./integrity"
import { basename, dirname as dirnameLocal, join as joinLocal, posix } from "node:path"
import type { Client, FileEntryWithStats, SFTPWrapper } from "ssh2"
import { SftpCleanupError, sftpOperation, trackSftpClosure } from "./sftp-operation"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import type {
  ConnectionAcquireRequest,
  ConnectionEvent,
  ConnectionLease
} from "../ssh/connection-manager"
import type {
  OwnedSftpRuntimeEvent,
  RemoteCopyRequest,
  RemoteCopyResult,
  RemoteCopyConflict,
  SftpDirectory,
  SftpDirectoryEntry,
  SftpDownloadSelection,
  SftpRuntimeEvent,
  SftpTransferStartResult,
  SftpTransferTask,
  SftpUploadSelection,
  SftpWorkspaceInfo,
  SftpWorkspaceState
} from "./types"

export interface SftpConnectionAccess {
  acquire(request: ConnectionAcquireRequest): Promise<ConnectionLease>
  release(leaseId: string): Promise<void>
  getClientForConnection(connectionId: string): Client
  onEvent(listener: (event: ConnectionEvent) => void): () => void
}

export interface SftpResourceSnapshot {
  workspaces: number
  selections: number
  transfers: number
  activeTransfers: number
}

interface SftpWorkspaceRecord {
  info: SftpWorkspaceInfo
  owner: RuntimeOwner
  lease: ConnectionLease
  recovery?: { controller: AbortController; opening?: Promise<SftpWorkspaceInfo> }
  controller: AbortController
  operations: Set<Promise<unknown>>
}

interface SftpSelectionRecord {
  confirmedTarget?: FileVersion
  selectionId: string
  workspaceId: string
  owner: RuntimeOwner
  direction: "upload" | "download"
  localPath: string
  remotePath: string
  name: string
  entryType: "file" | "directory"
  size?: number
}

interface RemotePlan {
  sourceWorkspaceId: string
  sourceHostId: string
  sourcePath: string
  workspaceId: string
  hostId: string
  remotePath: string
  entryType: "file" | "directory"
  action: NonNullable<SftpTransferTask["copyAction"]>
  original?: FileVersion
  mergeTargets?: Map<string, FileVersion | undefined>
}

interface SftpTransferRecord {
  remotePlan?: RemotePlan
  confirmedTarget?: FileVersion
  expiry?: ReturnType<typeof setTimeout>
  releasing?: boolean
  overwrite: boolean
  directoryProgress?: { source: string; committed: Map<string, FileVersion> }
  task: SftpTransferTask
  owner: RuntimeOwner
  localPath?: string
  controller?: AbortController
  lease?: ConnectionLease
  channel?: SFTPWrapper
  runPromise?: Promise<void>
}

type TransferAttempt = SftpTransferRecord & { controller: AbortController }

interface TransferManifestFile {
  modified: number
  pathSegments: string[]
  size: number
  sourcePath: string
}

interface TransferManifest {
  directories: string[][]
  files: TransferManifestFile[]
  totalBytes: number
}

const MAX_REMOTE_PATH_BYTES = 4_096
const MAX_LOCAL_PATH_BYTES = 4_096

export class SftpManager {
  private readonly remoteCopies = new Map<string, { owner: RuntimeOwner; plan: RemotePlan; conflict: RemoteCopyConflict }>()
  private readonly transferQueue = new TransferQueue(3)
  private readonly remoteDestinations = new Set<string>()
  private readonly workspaces = new Map<string, SftpWorkspaceRecord>()
  private readonly opening = new Map<string, { hostId: string; owner: RuntimeOwner; controller: AbortController; promise: Promise<SftpWorkspaceInfo> }>()
  private readonly closing = new Set<string>()
  private readonly selections = new Map<string, SftpSelectionRecord>()
  private readonly transfers = new Map<string, SftpTransferRecord>()
  private readonly listeners = new Set<(event: OwnedSftpRuntimeEvent) => void>()
  private readonly unsubscribeConnectionEvents: () => void

  public constructor(
    private readonly connections: SftpConnectionAccess,
    private readonly onWorkspace?: (lease: ConnectionLease, hostId: string, open: boolean) => void
  ) {
    this.unsubscribeConnectionEvents = connections.onEvent((event) => this.handleConnectionEvent(event))
  }

  public onEvent(listener: (event: OwnedSftpRuntimeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  public resourceSnapshot(): SftpResourceSnapshot {
    return {
      workspaces: this.workspaces.size,
      selections: this.selections.size + this.remoteCopies.size,
      transfers: this.transfers.size,
      activeTransfers: [...this.transfers.values()].filter((record) => record.task.status === "running").length
    }
  }

  public activeTransferCount(): number {
    return this.activeTransfers().length
  }

  public activeTransfers(): Pick<SftpTransferTask, "hostId" | "direction" | "status">[] {
    return [...this.transfers.values()]
      .filter(({ task }) => task.status === "queued" || task.status === "running")
      .map(({ task: { hostId, direction, status } }) => ({ hostId, direction, status }))
  }

  public async open(workspaceId: string, hostId: string, owner: RuntimeOwner, context?: "refresh"): Promise<SftpWorkspaceInfo> {
    if (this.closing.has(workspaceId)) throw new Error("SFTP workspace is closing")
    const existing = this.workspaces.get(workspaceId)
    if (existing) {
      this.assertWorkspaceOwner(existing, owner)
      if (existing.info.hostId !== hostId) throw new Error("SFTP workspace is bound to another host")
      const recovery = existing.recovery
      if (recovery?.opening) return recovery.opening
      if (recovery && context === "refresh") {
        // Only a final failure invalidates the lease. A retry still owns its transport.
        recovery.opening = this.openWorkspace(workspaceId, hostId, owner, recovery.controller.signal)
          .finally(() => { recovery.opening = undefined })
        return recovery.opening
      }
      return { ...existing.info }
    }
    const pending = this.opening.get(workspaceId)
    if (pending) {
      if (pending.hostId !== hostId || !sameRuntimeOwner(pending.owner, owner)) {
        throw new Error("SFTP workspace is owned by another window")
      }
      return pending.promise
    }
    const controller = new AbortController()
    const promise = this.openWorkspace(workspaceId, hostId, owner, controller.signal)
    this.opening.set(workspaceId, { hostId, owner, controller, promise })
    try {
      return await promise
    } finally {
      this.opening.delete(workspaceId)
    }
  }

  public async close(workspaceId: string, owner: RuntimeOwner): Promise<void> {
    const record = this.workspaces.get(workspaceId)
    if (record) {
      this.assertWorkspaceOwner(record, owner)
      await this.closeWorkspaceRecord(record)
      return
    } else {
      const pending = this.opening.get(workspaceId)
      if (!pending) return
      if (!sameRuntimeOwner(pending.owner, owner)) throw new Error("SFTP workspace is owned by another window")
      this.closing.add(workspaceId)
      pending.controller.abort()
      try {
        await pending.promise
      } catch {
        // The pending open already released its lease or failed.
      }
    }
    try {
      const opened = this.workspaces.get(workspaceId)
      if (!opened) return
      this.assertWorkspaceOwner(opened, owner)
      await this.closeWorkspaceRecord(opened)
    } finally {
      this.closing.delete(workspaceId)
    }
  }

  public async releaseOwner(owner: RuntimeOwner): Promise<void> {
    await this.releaseWhere((candidate) => sameRuntimeOwner(candidate, owner))
  }

  public async releaseWebContents(webContentsId: number): Promise<void> {
    await this.releaseWhere((candidate) => candidate.webContentsId === webContentsId)
  }

  public async list(workspaceId: string, path: string, owner: RuntimeOwner): Promise<SftpDirectory> {
    const record = this.requireWorkspace(workspaceId, owner)
    const directory = await this.withSftp(record, async (sftp) => {
      const normalizedPath = path === "."
        ? normalizeRemotePath(await new Promise<string>((resolve, reject) => {
            sftp.realpath(".", (error, resolved) => error ? reject(error) : resolve(resolved))
          }))
        : normalizeRemotePath(path)
      return new Promise<SftpDirectory>((resolve, reject) => sftp.readdir(normalizedPath, (error, entries) => {
        if (error) {
          reject(error)
          return
        }
        resolve({
          path: normalizedPath,
          entries: entries.map((entry) => toDirectoryEntry(normalizedPath, entry))
        })
      }))
    })
    this.assertWorkspaceCurrent(record)
    return directory
  }

  public async mkdir(workspaceId: string, path: string, owner: RuntimeOwner): Promise<void> {
    const record = this.requireWorkspace(workspaceId, owner)
    const normalizedPath = normalizeRemotePath(path)
    if (normalizedPath === "/") throw new Error("Cannot create the root directory")
    await this.withSftp(record, (sftp) => new Promise<void>((resolve, reject) => {
      sftp.mkdir(normalizedPath, { mode: 0o755 }, (error) => error ? reject(error) : resolve())
    }))
  }

  public async rename(workspaceId: string, path: string, nextPath: string, owner: RuntimeOwner): Promise<void> {
    const record = this.requireWorkspace(workspaceId, owner)
    const normalizedPath = normalizeRemotePath(path)
    const normalizedNextPath = normalizeRemotePath(nextPath)
    if (normalizedPath === "/" || normalizedNextPath === "/") throw new Error("Cannot rename the root directory")
    if (normalizedPath === normalizedNextPath) throw new Error("The new name must be different")
    await this.withSftp(record, sftp => this.withRemoteDestination(record.info.hostId, normalizedNextPath, () =>
      moveRemoteEntry(sftp, normalizedPath, normalizedNextPath, record.controller.signal)))
  }

  public async copyRemote(request: RemoteCopyRequest, owner: RuntimeOwner): Promise<RemoteCopyResult> {
    if ("selectionId" in request) {
      const pending = this.remoteCopies.get(request.selectionId)
      if (!pending || !sameRuntimeOwner(pending.owner, owner)) throw new Error("Remote copy selection not found")
      this.remoteCopies.delete(request.selectionId)
      if (request.choice === "cancel") return { kind: "skipped" }
      if (request.choice !== "copy" && request.choice !== "overwrite") throw new Error("Invalid remote copy choice")
      const { plan, conflict } = pending
      if (request.choice === "copy") {
        plan.remotePath = joinRemotePath(conflict.directory, [conflict.copyName])
        plan.action = "copy"
        plan.original = undefined
      }
      return this.enqueueCopy(plan, owner)
    }
    const source = this.requireWorkspace(request.sourceWorkspaceId, owner)
    const target = this.requireWorkspace(request.workspaceId, owner)
    if (source.info.hostId === target.info.hostId) throw new Error("Choose two different hosts")
    const sourcePath = normalizeRemotePath(request.sourcePath)
    const directory = normalizeRemotePath(request.directory)
    if (sourcePath === "/" || !request.directory.startsWith("/") || !request.sourcePath.startsWith("/")) {
      throw new Error("Invalid remote copy path")
    }
    const name = posix.basename(sourcePath)
    const remotePath = joinRemotePath(directory, [name])
    const kind = await this.withSftp(source, channel => entryType(channel, sourcePath, source.controller.signal))
    this.assertWorkspaceCurrent(source)
    const signal = target.controller.signal
    const result = await this.withSftp(target, async channel => {
      const original = await remoteVersion(channel, remotePath, signal)
      if (!original) return
      if (await entryType(channel, remotePath, signal) !== kind) throw new Error("File and directory names conflict")
      const names = new Set((await readRemoteDirectory(channel, directory, signal)).map(entry => entry.filename))
      const copyName = await suggestCopyName(name, kind === "directory", async next =>
        names.has(next) || Boolean(await remoteVersion(channel, joinRemotePath(directory, [next]), signal)))
      return { original, copyName }
    })
    this.assertWorkspaceCurrent(source)
    this.assertWorkspaceCurrent(target)
    const plan: RemotePlan = {
      sourceWorkspaceId: source.info.workspaceId, sourceHostId: source.info.hostId,
      workspaceId: target.info.workspaceId, hostId: target.info.hostId,
      sourcePath, remotePath, entryType: kind, action: "new"
    }
    if (!result) return this.enqueueCopy(plan, owner)
    plan.original = result.original
    plan.action = kind === "file" ? "overwrite" : "merge"
    const conflict: RemoteCopyConflict = {
      kind: "conflict", selectionId: randomUUID(), name, directory, entryType: kind, copyName: result.copyName
    }
    this.remoteCopies.set(conflict.selectionId, { owner, plan, conflict })
    return { ...conflict }
  }

  private enqueueCopy(plan: RemotePlan, owner: RuntimeOwner): RemoteCopyResult {
    const now = new Date().toISOString()
    const { action, sourceWorkspaceId, sourceHostId, sourcePath, workspaceId, hostId, remotePath, entryType } = plan
    const task: SftpTransferTask = {
      sourceWorkspaceId, sourceHostId, sourcePath, workspaceId, hostId, remotePath, entryType,
      direction: "copy", id: randomUUID(), name: posix.basename(remotePath), copyAction: action,
      status: "queued", bytesTransferred: 0, attempt: 1, createdAt: now, updatedAt: now
    }
    return this.startAttempt({ task, owner, overwrite: false, remotePlan: plan })
  }

  public async move(
    workspaceId: string,
    path: string,
    nextPath: string,
    kind: "file" | "directory",
    owner: RuntimeOwner
  ): Promise<SftpTransferStartResult> {
    const record = this.requireWorkspace(workspaceId, owner)
    const normalizedPath = normalizeRemotePath(path)
    const normalizedNextPath = normalizeRemotePath(nextPath)
    if (normalizedPath === "/" || normalizedNextPath === "/") throw new Error("Cannot move the root directory")
    if (normalizedPath === normalizedNextPath) throw new Error("The destination must be different")
    if (kind === "directory" && normalizedNextPath.startsWith(`${normalizedPath}/`)) {
      throw new Error("A directory cannot be moved into itself")
    }
    const destinationExists = await this.remotePathExists(record, normalizedNextPath)
    this.assertWorkspaceCurrent(record)
    if (destinationExists) throw new Error("Remote destination already exists")
    return this.enqueueMove(record.info.workspaceId, record.info.hostId, normalizedPath, normalizedNextPath, posix.basename(normalizedPath), kind, owner)
  }

  public async remove(workspaceId: string, path: string, kind: "file" | "directory", owner: RuntimeOwner): Promise<void> {
    const record = this.requireWorkspace(workspaceId, owner)
    const normalizedPath = normalizeRemotePath(path)
    if (normalizedPath === "/") throw new Error("Cannot remove the root directory")
    await this.withSftp(record, (sftp) => new Promise<void>((resolve, reject) => {
      if (kind === "directory") {
        sftp.rmdir(normalizedPath, (error) => error ? reject(error) : resolve())
      } else {
        sftp.unlink(normalizedPath, (error) => error ? reject(error) : resolve())
      }
    }))
  }

  public async selectUpload(
    workspaceId: string,
    remoteDirectory: string,
    localPath: string,
    owner: RuntimeOwner
  ): Promise<SftpUploadSelection> {
    const record = this.requireWorkspace(workspaceId, owner)
    const normalizedLocalPath = normalizeLocalPath(localPath)
    const local = await lstatLocal(normalizedLocalPath)
    this.assertWorkspaceCurrent(record)
    const entryType = local.isFile() ? "file" : local.isDirectory() ? "directory" : undefined
    if (!entryType) throw new Error("The selected upload source is not a file or directory")
    const name = basename(normalizedLocalPath)
    if (!name) throw new Error("The local filesystem root cannot be uploaded")
    const remotePath = posix.join(normalizeRemotePath(remoteDirectory), name)
    const selectionId = randomUUID()
    this.selections.set(selectionId, {
      selectionId,
      workspaceId,
      owner,
      direction: "upload",
      localPath: normalizedLocalPath,
      remotePath,
      name,
      entryType,
      ...(entryType === "file" ? { size: local.size } : {})
    })
    return { selectionId, workspaceId, name, entryType, ...(entryType === "file" ? { size: local.size } : {}), remotePath }
  }

  public async selectDownload(
    workspaceId: string,
    remotePath: string,
    localPath: string,
    owner: RuntimeOwner
  ): Promise<SftpDownloadSelection> {
    const record = this.requireWorkspace(workspaceId, owner)
    const normalizedRemotePath = normalizeRemotePath(remotePath)
    if (normalizedRemotePath === "/") throw new Error("The remote filesystem root cannot be downloaded")
    const normalizedLocalPath = normalizeLocalPath(localPath)
    const entryType = await this.withSftp(record, (sftp) => new Promise<"file" | "directory">((resolve, reject) => {
      sftp.lstat(normalizedRemotePath, (error, stats) => {
        if (error) {
          reject(error)
          return
        }
        if (stats.isFile()) resolve("file")
        else if (stats.isDirectory()) resolve("directory")
        else reject(new Error("Only files and directories can be downloaded"))
      })
    }))
    this.assertWorkspaceCurrent(record)
    const selectionId = randomUUID()
    const name = posix.basename(normalizedRemotePath)
    this.selections.set(selectionId, {
      selectionId,
      workspaceId,
      owner,
      direction: "download",
      localPath: normalizedLocalPath,
      remotePath: normalizedRemotePath,
      name,
      entryType
    })
    return { selectionId, workspaceId, name, entryType, remotePath: normalizedRemotePath }
  }

  public async upload(selectionId: string, overwrite: boolean | "copy" | "skip", owner: RuntimeOwner, verify = false): Promise<SftpTransferStartResult> {
    const selection = this.requireSelection(selectionId, owner, "upload")
    if (overwrite === "skip") { this.selections.delete(selectionId); return { kind: "skipped" } }
    const workspace = this.requireWorkspace(selection.workspaceId, owner)
    if (overwrite === "copy") {
      selection.name = await copyName(selection.name, selection.entryType, name => this.remotePathExists(workspace, posix.join(posix.dirname(selection.remotePath), name)))
      selection.remotePath = posix.join(posix.dirname(selection.remotePath), selection.name)
    }
    const destination = !overwrite && await this.withSftp(workspace, sftp => remoteVersion(sftp, selection.remotePath, workspace.controller.signal))
    this.assertWorkspaceCurrent(workspace)
    this.assertSelectionCurrent(selection)
    if (destination) {
      if (selection.entryType === "file") selection.confirmedTarget = destination
      return { kind: "overwrite-required", selectionId, path: selection.remotePath }
    }
    this.selections.delete(selectionId)
    return this.enqueueTransfer(selection, workspace.info.hostId, owner, overwrite === true, verify)
  }

  public async download(selectionId: string, overwrite: boolean | "copy" | "skip", owner: RuntimeOwner, verify = false): Promise<SftpTransferStartResult> {
    const selection = this.requireSelection(selectionId, owner, "download")
    if (overwrite === "skip") { this.selections.delete(selectionId); return { kind: "skipped" } }
    const workspace = this.requireWorkspace(selection.workspaceId, owner)
    if (overwrite === "copy") {
      const dir = dirnameLocal(selection.localPath)
      const name = await copyName(basename(selection.localPath), selection.entryType, name => localPathExists(joinLocal(dir, name)))
      selection.localPath = joinLocal(dir, name)
    }
    const destination = !overwrite && await localVersion(selection.localPath)
    this.assertWorkspaceCurrent(workspace)
    this.assertSelectionCurrent(selection)
    if (destination) {
      if (selection.entryType === "file") selection.confirmedTarget = destination
      return { kind: "overwrite-required", selectionId, path: selection.localPath }
    }
    this.selections.delete(selectionId)
    return this.enqueueTransfer(selection, workspace.info.hostId, owner, overwrite === true, verify)
  }

  public listTransfers(owner: RuntimeOwner, workspaceId?: string): SftpTransferTask[] {
    return [...this.transfers.values()]
      .filter((record) => sameRuntimeOwner(record.owner, owner) && (workspaceId === undefined || record.task.workspaceId === workspaceId || record.task.sourceWorkspaceId === workspaceId))
      .map((record) => ({ ...record.task }))
  }

  public async cancelTransfer(taskId: string, owner: RuntimeOwner): Promise<void> {
    const record = this.requireTransfer(taskId, owner)
    if (record.task.status === "completed" || record.task.status === "failed" || record.task.status === "cancelled") {
      await record.runPromise
      return
    }
    record.controller?.abort()
    record.channel?.destroy()
    this.updateTask(record, { status: "cancelled", error: undefined })
    if (record.runPromise) await record.runPromise
  }

  public async dismissTransfer(taskId: string, attempt: number, owner: RuntimeOwner): Promise<void> {
    // A completed task may already have expired while the footer was visible.
    if (!this.transfers.has(taskId)) return
    const record = this.requireTransfer(taskId, owner)
    if (record.task.attempt !== attempt) throw new Error("SFTP transfer attempt changed")
    if (record.task.status === "queued" || record.task.status === "running") {
      throw new Error("Cannot dismiss an active SFTP transfer")
    }
    // Cancellation is visible before channel and lease cleanup finish. A retry may win this race.
    await record.runPromise
    if (record.releasing || this.transfers.get(taskId) !== record) return
    if (record.task.attempt !== attempt) throw new Error("SFTP transfer attempt changed")
    clearTimeout(record.expiry)
    this.transfers.delete(taskId)
  }

  public async retryTransfer(taskId: string, owner: RuntimeOwner): Promise<SftpTransferStartResult> {
    const record = this.requireTransfer(taskId, owner)
    if (record.task.status !== "failed" && record.task.status !== "cancelled") {
      throw new Error("Only failed or cancelled transfers can be retried")
    }
    await record.runPromise
    if (record.releasing || this.transfers.get(taskId) !== record) throw new Error("SFTP transfer was released")
    if (record.task.status !== "failed" && record.task.status !== "cancelled") throw new Error("SFTP transfer is already retrying")
    record.overwrite = false
    record.confirmedTarget = undefined
    record.task = {
      ...record.task,
      status: "queued",
      bytesTransferred: 0,
      error: undefined,
      attempt: record.task.attempt + 1,
      updatedAt: new Date().toISOString()
    }
    return this.startAttempt(record)
  }

  private async openWorkspace(workspaceId: string, hostId: string, owner: RuntimeOwner, signal: AbortSignal): Promise<SftpWorkspaceInfo> {
    const lease = await this.connections.acquire({ hostId, owner, kind: "sftp", signal })
    if (signal.aborted || this.closing.has(workspaceId)) {
      await this.connections.release(lease.id)
      throw new Error("SFTP workspace was closed")
    }
    const info: SftpWorkspaceInfo = { workspaceId, hostId, connectionId: lease.connectionId, state: "ready" }
    const record: SftpWorkspaceRecord = { info, owner, lease, controller: new AbortController(), operations: new Set() }
    this.workspaces.set(workspaceId, record)
    this.onWorkspace?.(lease, hostId, true)
    this.emit(owner, { kind: "workspace", workspace: { ...info } })
    return { ...info }
  }

  private async releaseWhere(predicate: (owner: RuntimeOwner) => boolean): Promise<void> {
    const failures: unknown[] = []
    const pendingClosures = [...this.opening.entries()].filter(([, pending]) => predicate(pending.owner)).map(async ([workspaceId, pending]) => {
      this.closing.add(workspaceId)
      pending.controller.abort()
      try {
        await pending.promise
      } catch {
        // The pending open already released its lease or failed.
      } finally {
        this.closing.delete(workspaceId)
      }
    })
    const workspaces = [...this.workspaces.values()].filter((record) => predicate(record.owner))
    const workspaceResults = Promise.allSettled(workspaces.map((record) => this.closeWorkspaceRecord(record)))
    const transfers = [...this.transfers.values()].filter((record) => predicate(record.owner))
    const transferRuns = transfers.map((record) => record.runPromise)
    for (const record of transfers) {
      record.releasing = true
      clearTimeout(record.expiry)
      if (record.task.status === "queued" || record.task.status === "running") {
        record.controller?.abort()
        try {
          record.channel?.end()
        } catch (error) {
          failures.push(error)
        }
        try {
          this.updateTask(record, { status: "cancelled", error: undefined })
        } catch (error) {
          failures.push(error)
        }
      }
    }
    const transferResults = await Promise.allSettled(transferRuns.map((run) => run ?? Promise.resolve()))
    for (const result of transferResults) if (result.status === "rejected") failures.push(result.reason)
    for (const record of transfers) {
      if (this.transfers.get(record.task.id) === record) this.transfers.delete(record.task.id)
    }
    for (const result of await workspaceResults) if (result.status === "rejected") failures.push(result.reason)
    await Promise.all(pendingClosures)
    if (failures.length > 0) throw new AggregateError(failures, "SFTP resource cleanup failed")
  }

  private async closeWorkspaceRecord(record: SftpWorkspaceRecord): Promise<void> {
    const workspaceId = record.info.workspaceId
    this.closing.add(workspaceId)
    this.workspaces.delete(workspaceId)
    if (!record.recovery) this.onWorkspace?.(record.lease, record.info.hostId, false)
    this.clearSelections(workspaceId, record.owner)
    record.controller.abort()
    const failures: unknown[] = []
    try {
      record.recovery?.controller.abort()
      await record.recovery?.opening?.catch(() => undefined)
      const results = await Promise.allSettled([...record.operations])
      for (const result of results) {
        if (result.status === "rejected" && result.reason instanceof SftpCleanupError) failures.push(result.reason)
      }
      try {
        await this.connections.release(record.lease.id)
      } catch (error) {
        failures.push(error)
      }
      if (failures.length > 0) throw new AggregateError(failures, "SFTP workspace cleanup failed")
    } finally {
      this.closing.delete(workspaceId)
    }
  }

  private requireWorkspace(workspaceId: string, owner: RuntimeOwner): SftpWorkspaceRecord {
    const record = this.workspaces.get(workspaceId)
    if (!record) throw new Error("SFTP workspace was not opened")
    this.assertWorkspaceOwner(record, owner)
    if (record.recovery) throw new Error("SFTP workspace is disconnected")
    return record
  }

  private assertWorkspaceCurrent(record: SftpWorkspaceRecord): void {
    if (record.recovery || this.workspaces.get(record.info.workspaceId) !== record) throw new Error("SFTP workspace was closed")
  }

  private assertSelectionCurrent(selection: SftpSelectionRecord): void {
    if (this.selections.get(selection.selectionId) !== selection) throw new Error("SFTP selection was not found")
  }

  private assertWorkspaceOwner(record: SftpWorkspaceRecord, owner: RuntimeOwner): void {
    if (!sameRuntimeOwner(record.owner, owner)) {
      throw new Error(record.owner.webContentsId === owner.webContentsId
        ? "SFTP workspace is owned by another renderer generation"
        : "SFTP workspace is owned by another window")
    }
  }

  private requireSelection(selectionId: string, owner: RuntimeOwner, direction: "upload" | "download"): SftpSelectionRecord {
    const selection = this.selections.get(selectionId)
    if (!selection || selection.direction !== direction) throw new Error("SFTP selection was not found")
    if (!sameRuntimeOwner(selection.owner, owner)) throw new Error("SFTP selection is owned by another window")
    return selection
  }

  private requireTransfer(taskId: string, owner: RuntimeOwner): SftpTransferRecord {
    const record = this.transfers.get(taskId)
    if (!record) throw new Error("SFTP transfer was not found")
    if (!sameRuntimeOwner(record.owner, owner)) throw new Error("SFTP transfer is owned by another window")
    return record
  }

  private clearSelections(workspaceId: string, owner: RuntimeOwner): void {
    for (const [id, { plan, owner: creator }] of this.remoteCopies) {
      if ((plan.workspaceId === workspaceId || plan.sourceWorkspaceId === workspaceId) && sameRuntimeOwner(creator, owner)) {
        this.remoteCopies.delete(id)
      }
    }
    for (const [selectionId, selection] of this.selections) {
      if (selection.workspaceId === workspaceId && sameRuntimeOwner(selection.owner, owner)) this.selections.delete(selectionId)
    }
  }

  private enqueueTransfer(selection: SftpSelectionRecord, hostId: string, owner: RuntimeOwner, overwrite: boolean, verify: boolean): SftpTransferStartResult {
    const now = new Date().toISOString()
    const task: SftpTransferTask = {
      id: randomUUID(),
      workspaceId: selection.workspaceId,
      hostId,
      direction: selection.direction,
      ...(verify ? { verify } : {}),
      name: selection.name,
      remotePath: selection.remotePath,
      ...(selection.direction === "upload" ? { sourcePath: selection.localPath } : {}),
      ...(selection.direction === "download" ? { localPath: selection.localPath } : {}),
      entryType: selection.entryType,
      status: "queued",
      bytesTransferred: 0,
      ...(selection.size === undefined ? {} : { totalBytes: selection.size }),
      attempt: 1,
      createdAt: now,
      updatedAt: now
    }
    return this.startAttempt({
      overwrite,
      confirmedTarget: overwrite ? selection.confirmedTarget : undefined,
      task,
      owner,
      localPath: selection.localPath
    })
  }

  private enqueueMove(
    workspaceId: string,
    hostId: string,
    sourcePath: string,
    remotePath: string,
    name: string,
    entryType: "file" | "directory",
    owner: RuntimeOwner
  ): SftpTransferStartResult {
    const now = new Date().toISOString()
    const task: SftpTransferTask = {
      id: randomUUID(),
      workspaceId,
      hostId,
      direction: "move",
      name,
      remotePath,
      sourcePath,
      entryType,
      status: "queued",
      bytesTransferred: 0,
      attempt: 1,
      createdAt: now,
      updatedAt: now
    }
    return this.startAttempt({ overwrite: false, task, owner })
  }

  private startAttempt(record: SftpTransferRecord): Extract<SftpTransferStartResult, { kind: "started" }> {
    const { task, owner } = record
    const attempt = Object.assign(record, { controller: new AbortController() })
    this.transfers.set(task.id, record)
    // Publish the cleanup barrier before listeners can cancel, retry or dismiss this attempt.
    record.runPromise = Promise.resolve().then(() => this.runTransfer(attempt)).then(() => {
      record.controller = undefined
      record.runPromise = undefined
      record.confirmedTarget = undefined
      record.overwrite = false
    })
    void record.runPromise.catch(() => undefined)
    this.emit(owner, { kind: "transfer", task: { ...task } })
    return { kind: "started", task: { ...task } }
  }

  private async runTransfer(record: TransferAttempt): Promise<void> {
    await this.transferQueue.run(record.controller.signal, () => this.performTransfer(record))
    if (record.task.status === "completed" && !record.releasing) {
      // The footer keeps successful tasks visible for one minute. Failed tasks retain retry state.
      record.expiry = setTimeout(() => this.transfers.delete(record.task.id), 60_000)
      record.expiry.unref()
    }
  }

  private async performTransfer(record: TransferAttempt): Promise<void> {
    if (record.controller.signal.aborted || record.task.status === "cancelled") return
    this.updateTask(record, { status: "running", error: undefined })
    try {
      const lease = await this.connections.acquire({ hostId: record.task.hostId, owner: record.owner, kind: "sftp", signal: record.controller.signal })
      record.lease = lease
      if (record.controller.signal.aborted) return
      await this.withSftpLease(lease, async (sftp) => {
        record.channel = sftp
        if (record.controller.signal.aborted) {
          sftp.destroy()
          return
        }
        if (record.remotePlan) return this.copyBetweenHosts(sftp, record, record.remotePlan)
        if (record.task.direction === "move") {
          await this.withRemoteDestination(record.task.hostId, record.task.remotePath, () =>
            moveRemoteEntry(sftp, record.task.sourcePath, record.task.remotePath, record.controller.signal))
          return
        }
        if (!record.localPath) throw new Error("The local transfer path is missing")
        if (record.task.direction === "upload") {
          if (record.task.entryType === "directory") await this.uploadDirectory(sftp, record)
          else {
            const local = await lstatLocal(record.localPath)
            if (!local.isFile()) throw new Error("The upload source is no longer a file")
            this.updateTask(record, { totalBytes: local.size })
            await this.transferFile(sftp, record, "upload", record.localPath, record.task.remotePath, 0, local.size, local.size)
          }
        } else if (record.task.entryType === "directory") {
          await this.downloadDirectory(sftp, record)
        } else {
          const totalBytes = await this.remoteFileSize(sftp, record.task.remotePath, record.controller.signal)
          this.updateTask(record, { totalBytes })
          await this.transferFile(sftp, record, "download", record.localPath, record.task.remotePath, 0, totalBytes, totalBytes)
        }
      }, record.controller.signal)
      if (!record.controller.signal.aborted && !isTransferCancelled(record)) {
        record.directoryProgress = undefined
        record.remotePlan = undefined
        this.updateTask(record, { status: "completed", error: undefined })
      }
    } catch (error) {
      if (!record.controller.signal.aborted && !isTransferCancelled(record)) {
        this.updateTask(record, { status: "failed", error: errorMessage(error) })
      }
      if (error instanceof SftpCleanupError) throw error
    } finally {
      record.channel = undefined
      if (record.lease) {
        await this.connections.release(record.lease.id)
        record.lease = undefined
      }
    }
  }

  private async copyBetweenHosts(target: SFTPWrapper, record: TransferAttempt, plan: RemotePlan): Promise<void> {
    const signal = record.controller.signal
    const source = await this.connections.acquire({ hostId: plan.sourceHostId, owner: record.owner, kind: "sftp", signal })
    try {
      await this.withSftpLease(source, channel => this.withRemoteDestination(plan.hostId, plan.remotePath, () =>
        this.relay(channel, target, record, plan)), signal)
    } finally {
      await this.connections.release(source.id)
    }
  }

  private async relay(source: SFTPWrapper, target: SFTPWrapper, record: TransferAttempt, plan: RemotePlan): Promise<void> {
    const signal = record.controller.signal
    const { sourcePath, remotePath, action } = plan
    const directory = plan.entryType === "directory"
    const stage = directory && action !== "merge"
    const root = stage ? joinRemotePath(posix.dirname(remotePath), [".rocker-" + randomUUID() + ".part"]) : remotePath
    const existing = await remoteVersion(target, remotePath, signal)
    if (action === "merge") {
      if (await entryType(target, root, signal) !== "directory") throw new Error("Merge target changed")
    } else if (action !== "overwrite" && existing) throw new Error("Remote destination already exists")
    if (!record.lease) throw new Error("SFTP transfer lease was released")
    const lease = record.lease
    const client = this.connections.getClientForConnection(lease.connectionId)
    const manifest: TransferManifest = directory ? await collectRemoteDirectory(source, sourcePath, signal, "remote") :
      { directories: [], files: [], totalBytes: 0 }
    if (!directory) {
      const file = await remoteVersion(source, sourcePath, signal)
      if (!file?.regular) throw new Error("Source is no longer a regular file")
      manifest.files.push({ pathSegments: [], sourcePath, size: file.size, modified: file.mtime })
      manifest.totalBytes = file.size
    }
    prepareDirectoryRetry(record, manifest)
    this.updateTask(record, { totalBytes: manifest.totalBytes })
    const owned: { path: string; directory: boolean }[] = []
    const committed = record.directoryProgress!.committed
    // Check every conflicting path before writing the first file. Preserve the
    // target snapshot across retries so a later file cannot silently opt in.
    if (action === "merge" && !plan.mergeTargets) {
      const targets = new Map<string, FileVersion | undefined>()
      for (const segments of manifest.directories.slice(1)) {
        const path = joinRemotePath(root, segments)
        const info = await remoteVersion(target, path, signal)
        if (info && (info.mode & 0o170000) !== 0o040000) throw new Error("File and directory names conflict")
      }
      for (const file of manifest.files) {
        const path = joinRemotePath(root, file.pathSegments)
        const info = await remoteVersion(target, path, signal)
        if (info && !info.regular) throw new Error("File and directory names conflict")
        targets.set(path, info)
      }
      plan.mergeTargets = targets
    }
    let bytes = 0
    try {
      for (const segments of manifest.directories) {
        const path = joinRemotePath(root, segments)
        if (stage) {
          await makeDirectory(target, path, signal)
          owned.push({ path, directory: true })
        } else if (segments.length) await ensureRemoteDirectory(target, path, signal)
      }
      for (const file of manifest.files) {
        const path = joinRemotePath(root, file.pathSegments)
        const prior = committed.get(path)
        if (prior) {
          await verifyCommittedFile(target, signal, path, true, prior)
        } else {
          const expected = await remoteVersion(source, file.sourcePath, signal)
          if (!expected?.regular || expected.size !== file.size || expected.mtime !== file.modified) throw new Error("Remote source changed")
          const write = async () => {
            const confirmedTarget = action === "merge" ? plan.mergeTargets?.get(path) : plan.original
            return commitUpload(target, path, {
              anonymousPart: true, signal, size: file.size, overwrite: Boolean(confirmedTarget), confirmedTarget,
              write: temporary => relayBytes(source, target, file.sourcePath, temporary, expected, signal,
                count => this.updateTask(record, { bytesTransferred: bytes + count })),
              cleanupOnFreshChannel: temporary => cleanupInterruptedUpload(client, temporary)
            })
          }
          const written = directory ? await this.withRemoteDestination(plan.hostId, path, write) : await write()
          if (stage) owned.push({ path, directory: false })
          else committed.set(path, written)
        }
        bytes += file.size
        this.updateTask(record, { bytesTransferred: bytes })
      }
      if (stage) {
        await moveRemoteEntry(target, root, remotePath, signal)
        owned.length = 0
      }
    } finally {
      if (owned.length) {
        const cleanup = AbortSignal.timeout(3000)
        await this.withSftpLease(lease, channel => discardStage(channel, owned, cleanup), cleanup).catch(() => undefined)
      }
    }
  }

  private async remoteFileSize(sftp: SFTPWrapper, path: string, signal: AbortSignal): Promise<number> {
    const stats = await sftpOperation<import("ssh2").Stats>(sftp, signal, (done) => sftp.lstat(path, done))
    if (!stats.isFile()) throw new Error("Only files can be downloaded")
    return stats.size
  }

  private async uploadDirectory(sftp: SFTPWrapper, record: TransferAttempt): Promise<void> {
    const sourcePath = record.localPath
    if (!sourcePath) throw new Error("The local upload source is missing")
    const manifest = await collectLocalDirectory(sourcePath, record.controller.signal)
    prepareDirectoryRetry(record, manifest)
    this.updateTask(record, { totalBytes: manifest.totalBytes })
    await ensureRemoteDirectory(sftp, record.task.remotePath, record.controller.signal)
    for (const segments of manifest.directories.slice(1)) {
      assertTransferActive(record.controller.signal)
      await ensureRemoteDirectory(sftp, joinRemotePath(record.task.remotePath, segments), record.controller.signal)
    }
    let completedBytes = 0
    for (const file of manifest.files) {
      assertTransferActive(record.controller.signal)
      const destination = joinRemotePath(record.task.remotePath, file.pathSegments)
      completedBytes = await this.transferFile(sftp, record, "upload", file.sourcePath, destination, completedBytes, manifest.totalBytes, file.size)
    }
  }

  private async downloadDirectory(sftp: SFTPWrapper, record: TransferAttempt): Promise<void> {
    const destinationPath = record.localPath
    if (!destinationPath) throw new Error("The local download destination is missing")
    const manifest = await collectRemoteDirectory(sftp, record.task.remotePath, record.controller.signal)
    prepareDirectoryRetry(record, manifest)
    this.updateTask(record, { totalBytes: manifest.totalBytes })
    await ensureLocalDirectory(destinationPath)
    for (const segments of manifest.directories.slice(1)) {
      assertTransferActive(record.controller.signal)
      await ensureLocalDirectory(joinLocal(destinationPath, ...segments))
    }
    let completedBytes = 0
    for (const file of manifest.files) {
      assertTransferActive(record.controller.signal)
      const localPath = joinLocal(destinationPath, ...file.pathSegments)
      await ensureLocalDirectory(dirnameLocal(localPath))
      completedBytes = await this.transferFile(sftp, record, "download", localPath, file.sourcePath, completedBytes, manifest.totalBytes, file.size)
    }
  }

  private async transferFile(
    sftp: SFTPWrapper,
    record: TransferAttempt,
    direction: "upload" | "download",
    localPath: string,
    remotePath: string,
    completedBytes: number,
    totalBytes: number,
    fileSize: number
  ): Promise<number> {
    const signal = record.controller.signal
    const progress = (bytesTransferred: number) => {
      this.updateTask(record, { bytesTransferred: completedBytes + bytesTransferred, totalBytes })
    }
    const options = { signal, size: fileSize, overwrite: record.overwrite, confirmedTarget: record.confirmedTarget }
    const verify = async (local: string, remote: string) => {
      if (!record.task.verify) return
      this.updateTask(record, { verifying: true })
      try { await verifyCopy(sftp, local, remote, fileSize, signal) }
      finally { this.updateTask(record, { verifying: false }) }
    }
    const committed = record.directoryProgress?.committed
    const previous = committed?.get(remotePath)
    if (previous) {
      const upload = direction === "upload"
      await verifyCommittedFile(sftp, signal, upload ? remotePath : localPath, upload, previous)
      await verify(localPath, remotePath)
    } else if (direction === "upload") {
      if (!record.lease) throw new Error("SFTP transfer lease was released")
      const client = this.connections.getClientForConnection(record.lease.connectionId)
      const written = await this.withRemoteDestination(record.task.hostId, remotePath, () => commitUpload(sftp, remotePath, {
        ...options,
        write: async path => {
          await runFastTransfer(sftp, direction, localPath, path, signal, progress)
          await verify(localPath, path)
        },
        cleanupOnFreshChannel: path => cleanupInterruptedUpload(client, path)
      }))
      committed?.set(remotePath, written)
    } else {
      const written = await commitDownload(localPath, {
        ...options, write: async path => {
          await runFastTransfer(sftp, direction, path, remotePath, signal, progress)
          await verify(path, remotePath)
        }
      })
      committed?.set(remotePath, written)
    }
    assertTransferActive(record.controller.signal)
    const nextCompletedBytes = completedBytes + fileSize
    this.updateTask(record, { bytesTransferred: nextCompletedBytes, totalBytes })
    return nextCompletedBytes
  }

  private async withSftp<T>(record: SftpWorkspaceRecord, operation: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    this.assertWorkspaceCurrent(record)
    const signal = record.controller.signal
    const running = this.withSftpLease(record.lease, (sftp) => sftpOperation<T>(sftp, signal, (done) => {
      void Promise.resolve().then(() => {
        if (signal.aborted) throw new Error("SFTP workspace was closed")
        return operation(sftp)
      }).then(
        (value) => done(null, value),
        (error: unknown) => done(error instanceof Error ? error : new Error("SFTP operation failed"), undefined as T)
      )
    }), signal)
    record.operations.add(running)
    try {
      return await running
    } catch (error) {
      if (signal.aborted && !(error instanceof SftpCleanupError)) throw new Error("SFTP workspace was closed")
      throw error
    } finally {
      record.operations.delete(running)
    }
  }

  private async withSftpLease<T>(lease: ConnectionLease, operation: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = this.connections.getClientForConnection(lease.connectionId)
    const sftp = await openSftp(client, signal)
    const close = trackSftpClosure(sftp)
    try {
      if (signal) assertTransferActive(signal)
      return await operation(sftp)
    } finally {
      await close()
    }
  }

  // A pending upload is not visible at its final name yet. Coordinate writers across windows.
  private async withRemoteDestination<T>(hostId: string, path: string, write: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([hostId, path])
    if (this.remoteDestinations.has(key)) throw new Error("Remote destination is busy")
    this.remoteDestinations.add(key)
    try {
      return await write()
    } finally {
      this.remoteDestinations.delete(key)
    }
  }

  private async remotePathExists(record: SftpWorkspaceRecord, path: string): Promise<boolean> {
    return Boolean(await this.withSftp(record, sftp => remoteVersion(sftp, path, record.controller.signal)))
  }

  private updateTask(record: SftpTransferRecord, patch: Partial<SftpTransferTask>): void {
    if (!record.controller || (record.controller.signal.aborted && patch.status !== "cancelled")) return
    record.task = {
      ...record.task,
      ...patch,
      ...(patch.status === "cancelled" && record.task.verifying ? { verifying: false } : {}),
      updatedAt: new Date().toISOString()
    }
    this.emit(record.owner, { kind: "transfer", task: { ...record.task } })
  }

  private handleConnectionEvent(event: ConnectionEvent): void {
    let nextState: SftpWorkspaceState | undefined
    if (event.kind === "ready") nextState = "ready"
    if (event.kind === "lost" || event.kind === "retrying" || event.kind === "failed") nextState = "disconnected"
    if (!nextState) return
    for (const record of this.workspaces.values()) {
      if (record.lease.connectionId !== event.connectionId || !sameRuntimeOwner(record.owner, event.owner)) continue
      if (record.recovery) continue
      if (event.kind === "failed") {
        record.recovery = { controller: new AbortController() }
        record.controller.abort()
        this.clearSelections(record.info.workspaceId, record.owner)
        this.onWorkspace?.(record.lease, record.info.hostId, false)
      }
      if (record.info.state === nextState) continue
      record.info = { ...record.info, state: nextState }
      this.emit(record.owner, { kind: "workspace", workspace: { ...record.info } })
    }
  }

  private emit(owner: RuntimeOwner, event: SftpRuntimeEvent): void {
    const payload: OwnedSftpRuntimeEvent = { owner, event }
    for (const listener of this.listeners) listener(payload)
  }
}

// Cancellation or channel failure can strand a part file. Never reconnect for cleanup.
function cleanupInterruptedUpload(client: Client, path: string): Promise<void> {
  return new Promise<void>(resolve => {
    let expired = false
    let channel: SFTPWrapper | undefined
    const finish = (): void => {
      if (expired) return
      expired = true
      clearTimeout(timer)
      if (channel) closeLateSftp(channel)
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    try {
      client.sftp((error, sftp) => {
        if (error) return finish()
        if (expired) return closeLateSftp(sftp)
        channel = sftp
        void sftpOperation<void>(sftp, undefined, done => sftp.unlink(path, err => done(err, undefined))).then(finish, finish)
      })
    } catch {
      finish()
    }
  })
}

function openSftp(client: Client, signal?: AbortSignal): Promise<SFTPWrapper> {
  return new Promise<SFTPWrapper>((resolve, reject) => {
    let settled = false
    let cancellationTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", cancel)
      if (cancellationTimer) clearTimeout(cancellationTimer)
      action()
    }
    const cancel = (): void => {
      if (cancellationTimer) return
      cancellationTimer = setTimeout(() => finish(() => reject(new SftpCleanupError("SFTP channel open cancellation timed out"))), 5_000)
    }
    if (signal?.aborted) {
      finish(() => reject(new Error("SFTP transfer was cancelled")))
      return
    }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      client.sftp((error, sftp) => {
        if (settled) {
          if (sftp) closeLateSftp(sftp)
          return
        }
        if (error) finish(() => reject(error))
        else finish(() => resolve(sftp))
      })
    } catch (error) {
      finish(() => reject(error))
    }
  })
}

function closeLateSftp(channel: SFTPWrapper): void {
  const ignoreError = (): void => undefined
  channel.on("error", ignoreError)
  channel.once("close", () => channel.removeListener("error", ignoreError))
  try {
    channel.destroy()
  } catch {
    try { channel.end() } catch { /* The cancellation already reported cleanup failure. */ }
  }
}

async function runFastTransfer(
  sftp: SFTPWrapper,
  direction: "upload" | "download",
  localPath: string,
  remotePath: string,
  signal: AbortSignal,
  onProgress: (bytesTransferred: number, totalBytes: number) => void
): Promise<void> {
  let finished = false
  try {
    await sftpOperation<void>(sftp, signal, (complete) => {
      const step = (total: number, _chunk: number, fileSize: number): void => {
        if (!finished && !signal.aborted) onProgress(total, fileSize)
      }
      const done = (error?: Error | null): void => {
        finished = true
        complete(error, undefined)
      }
      if (direction === "upload") sftp.fastPut(localPath, remotePath, { step }, done)
      else sftp.fastGet(remotePath, localPath, { step }, done)
    })
  } finally {
    finished = true
  }
}

function prepareDirectoryRetry(record: SftpTransferRecord, manifest: TransferManifest): void {
  // Directory ordering is server-dependent. A retry must not silently include new source files.
  const entries = [
    ...manifest.directories.map(path => JSON.stringify([path])),
    ...manifest.files.map(file => JSON.stringify([file.pathSegments, file.size, file.modified]))
  ].sort()
  const source = createHash("sha256").update(entries.join("\n")).digest("hex")
  if (!record.directoryProgress) {
    record.directoryProgress = { source, committed: new Map() }
  } else if (record.directoryProgress.source !== source || manifest.files.some(file => !Number.isFinite(file.modified))) {
    throw new Error("Source directory changed or cannot be verified. Select it again.")
  }
}

async function collectLocalDirectory(rootPath: string, signal: AbortSignal): Promise<TransferManifest> {
  const manifest: TransferManifest = { directories: [[]], files: [], totalBytes: 0 }
  const visit = async (directoryPath: string, pathSegments: string[]): Promise<void> => {
    assertTransferActive(signal)
    const entries = await readdirLocal(directoryPath, { withFileTypes: true })
    for (const entry of entries) {
      assertTransferActive(signal)
      assertSafeTransferName(entry.name)
      const sourcePath = joinLocal(directoryPath, entry.name)
      const metadata = await lstatLocal(sourcePath)
      const nextSegments = [...pathSegments, entry.name]
      if (metadata.isDirectory()) {
        manifest.directories.push(nextSegments)
        await visit(sourcePath, nextSegments)
      } else if (metadata.isFile()) {
        manifest.files.push({ pathSegments: nextSegments, size: metadata.size, modified: metadata.mtimeMs, sourcePath })
        manifest.totalBytes += metadata.size
      } else {
        throw new Error(`Unsupported entry in folder: ${entry.name}`)
      }
    }
  }
  const root = await lstatLocal(rootPath)
  if (!root.isDirectory()) throw new Error("The upload source is no longer a directory")
  await visit(rootPath, [])
  return manifest
}

async function collectRemoteDirectory(sftp: SFTPWrapper, rootPath: string, signal: AbortSignal, destination: "remote" | "local" = "local"): Promise<TransferManifest> {
  const root = await sftpOperation<import("ssh2").Stats>(sftp, signal, done => sftp.lstat(rootPath, done))
  if (!root.isDirectory()) throw new Error("The download source is no longer a directory")
  const manifest: TransferManifest = { directories: [[]], files: [], totalBytes: 0 }
  const visit = async (directoryPath: string, pathSegments: string[]): Promise<void> => {
    assertTransferActive(signal)
    const entries = await readRemoteDirectory(sftp, directoryPath, signal)
    for (const entry of entries) {
      assertTransferActive(signal)
      if (entry.filename === "." || entry.filename === "..") continue
      if (!isDownloadName(entry.filename, destination === "remote" ? "linux" : process.platform)) {
        throw new Error(`Invalid ${destination} destination name in remote folder`)
      }
      const nextSegments = [...pathSegments, entry.filename]
      const sourcePath = joinRemotePath(directoryPath, [entry.filename])
      if (entry.attrs.isDirectory()) {
        manifest.directories.push(nextSegments)
        await visit(sourcePath, nextSegments)
      } else if (entry.attrs.isFile()) {
        manifest.files.push({ pathSegments: nextSegments, size: entry.attrs.size, modified: entry.attrs.mtime, sourcePath })
        manifest.totalBytes += entry.attrs.size
      } else {
        throw new Error(`Unsupported remote entry in folder: ${entry.filename}`)
      }
    }
  }
  await visit(rootPath, [])
  return manifest
}

function readRemoteDirectory(sftp: SFTPWrapper, path: string, signal: AbortSignal): Promise<FileEntryWithStats[]> {
  return sftpOperation(sftp, signal, (done) => sftp.readdir(path, done))
}

async function ensureRemoteDirectory(sftp: SFTPWrapper, path: string, signal: AbortSignal): Promise<void> {
  const metadata = () => sftpOperation<import("ssh2").Stats>(sftp, signal, (done) => sftp.lstat(path, done))
  try {
    if (!(await metadata()).isDirectory()) throw new Error(`Remote destination is not a directory: ${path}`)
    return
  } catch (error) {
    if (!isMissingRemote(error)) throw error
  }
  try {
    await sftpOperation<void>(sftp, signal, (done) => sftp.mkdir(path, { mode: 0o755 }, (error) => done(error, undefined)))
  } catch (error) {
    if (signal.aborted || !(await metadata()).isDirectory()) throw error
  }
}

async function ensureLocalDirectory(path: string): Promise<void> {
  try {
    const stats = await lstatLocal(path)
    if (!stats.isDirectory()) throw new Error(`Local destination is not a directory: ${path}`)
    return
  } catch (error) {
    if (!isMissingLocal(error)) throw error
  }
  try {
    await mkdirLocal(path)
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") throw error
    const stats = await lstatLocal(path)
    if (!stats.isDirectory()) throw new Error(`Local destination is not a directory: ${path}`)
  }
}

function joinRemotePath(rootPath: string, pathSegments: readonly string[]): string {
  return normalizeRemotePath(posix.join(rootPath, ...pathSegments))
}

function assertSafeTransferName(name: string): void {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\u0000") || (process.platform === "win32" && name.includes("\\"))) {
    throw new Error("A folder contains an entry name that cannot be transferred safely")
  }
}

function assertTransferActive(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("SFTP transfer was cancelled")
}

async function moveRemoteEntry(sftp: SFTPWrapper, sourcePath: string | undefined, destinationPath: string, signal: AbortSignal): Promise<void> {
  if (!sourcePath) throw new Error("The remote move source is missing")
  // Queue admission and retries can happen long after the workspace's initial check.
  if (await remoteVersion(sftp, destinationPath, signal)) throw new Error("Remote destination already exists")
  return sftpOperation<void>(sftp, signal, (done) => sftp.rename(sourcePath, destinationPath, (error) => done(error, undefined)))
}

function toDirectoryEntry(parentPath: string, entry: FileEntryWithStats): SftpDirectoryEntry {
  const stats = entry.attrs
  const type = stats.isDirectory() ? "directory" : stats.isFile() ? "file" : stats.isSymbolicLink() ? "symlink" : "other"
  return {
    name: entry.filename,
    path: posix.join(parentPath, entry.filename),
    type,
    ...(Number.isFinite(stats.size) ? { size: stats.size } : {}),
    ...(Number.isFinite(stats.mtime) ? { modifiedAt: new Date(stats.mtime * 1_000).toISOString() } : {}),
    ...(Number.isFinite(stats.mode) ? { permissions: stats.mode } : {}),
    ...(Number.isFinite(stats.uid) ? { uid: stats.uid } : {}),
    ...(Number.isFinite(stats.gid) ? { gid: stats.gid } : {})
  }
}

export function normalizeRemotePath(value: string): string {
  if (Buffer.byteLength(value, "utf8") > MAX_REMOTE_PATH_BYTES || value.includes("\u0000")) throw new Error("Invalid remote path")
  // Whitespace belongs to the remote name. Trimming can redirect remove/rename to a sibling.
  const candidate = value || "/"
  if (candidate.split("/").some((segment) => segment === "..")) throw new Error("Remote path traversal is not allowed")
  return posix.resolve("/", candidate)
}

function normalizeLocalPath(value: string): string {
  if (Buffer.byteLength(value, "utf8") > MAX_LOCAL_PATH_BYTES || value.includes("\u0000") || value.trim().length === 0) {
    throw new Error("Invalid local path")
  }
  return value
}

async function localPathExists(path: string): Promise<boolean> {
  try {
    await lstatLocal(path)
    return true
  } catch (error) {
    if (isMissingLocal(error)) return false
    throw error
  }
}

async function copyName(name: string, type: "file" | "directory", exists: (name: string) => Promise<boolean>): Promise<string> {
  const ext = type === "file" ? posix.extname(name) : ""
  for (let i = 1; i <= 100; i++) {
    const candidate = name.slice(0, name.length - ext.length) + " (" + i + ")" + ext
    if (!await exists(candidate)) return candidate
  }
  throw new Error("No copy name available")
}

function isMissingLocal(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT"
}

function isMissingRemote(error: unknown): boolean {
  if (isRecord(error) && error.code === 2) return true
  return error instanceof Error && /no such file|not found/i.test(error.message)
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "SFTP transfer failed"
}

function isTransferCancelled(record: SftpTransferRecord): boolean {
  return record.task.status === "cancelled"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
