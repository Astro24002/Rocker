import { lstat, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { app, BrowserWindow, dialog } from "electron"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { cancelledFailure } from "../ssh/connection-failure"
import type { SftpDirectory } from "../sftp/types"
import { isDownloadName } from "../sftp/download-name"
import { windowsLocations } from "../sftp/windows-locations"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { assertCurrentOwner, assertOwnedSession, currentOwnerForWebContents, assertId, isPlainRecord, requireHost, workspaceFailure } from "./guards"

export function registerSftpHandlers(dependencies: IpcDependencies, handle: RegisterRequest): () => void {
  // Before host validation finishes, SftpManager has no pending lease to cancel.
  const lookups = new Set<{ owner: RuntimeOwner; workspaceId: string; cancel(): void }>()
  handle(ipcChannels.sftpListLocal, async (event, path: unknown, view: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    if (view !== undefined) {
      if (view !== "computer" || path !== undefined || process.platform !== "win32") throw new Error("Invalid local view")
      const listing = await windowsLocations(key => app.getPath(key))
      assertCurrentOwner(dependencies, owner)
      return listing
    }
    if (path !== undefined && typeof path !== "string") throw new Error("Invalid local path")
    return listLocalDirectory(path)
  })
  handle(ipcChannels.sftpOpen, async (event, workspaceId: unknown, hostId: unknown, terminal: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    assertId(hostId, "host")
    let cancel!: () => void
    const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(cancelledFailure()) })
    const lookup = { owner, workspaceId, cancel }
    lookups.add(lookup)
    try {
      await Promise.race([requireHost(dependencies, hostId), cancelled])
      if (!lookups.has(lookup)) throw cancelledFailure()
    } finally {
      lookups.delete(lookup)
    }
    assertCurrentOwner(dependencies, owner)
    const open = async () => {
      try {
        return terminal === "refresh"
          ? await dependencies.sftp.open(workspaceId, hostId, owner, "refresh")
          : await dependencies.sftp.open(workspaceId, hostId, owner)
      } catch (error) {
        throw workspaceFailure(dependencies, "sftp-open", error)
      }
    }
    if (terminal === undefined || terminal === "refresh") return open()
    if (!isPlainRecord(terminal)) throw new Error("Invalid SFTP terminal")
    const { sessionId, channelGeneration } = terminal
    assertOwnedSession(dependencies, owner, sessionId)
    if (dependencies.sessions.hostIdForSession(sessionId) !== hostId ||
      typeof channelGeneration !== "number" || !Number.isSafeInteger(channelGeneration) || channelGeneration < 1) {
      throw new Error("Invalid SFTP terminal")
    }
    const [info, initialDirectory] = await Promise.all([
      open(),
      dependencies.sessions.terminalDirectory(sessionId, channelGeneration)
    ])
    assertCurrentOwner(dependencies, owner)
    return { ...info, initialDirectory }
  })
  handle(ipcChannels.sftpClose, async (event, workspaceId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    for (const lookup of lookups) {
      if (lookup.workspaceId !== workspaceId || !sameRuntimeOwner(lookup.owner, owner)) continue
      lookups.delete(lookup)
      lookup.cancel()
    }
    await dependencies.sftp.close(workspaceId, owner)
  })
  handle(ipcChannels.sftpList, async (event, workspaceId: unknown, path: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof path !== "string") throw new Error("Invalid remote path")
    return dependencies.sftp.list(workspaceId, path, owner)
  })
  handle(ipcChannels.sftpMkdir, async (event, workspaceId: unknown, path: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof path !== "string") throw new Error("Invalid remote path")
    await dependencies.sftp.mkdir(workspaceId, path, owner)
  })
  handle(ipcChannels.sftpRename, async (event, workspaceId: unknown, path: unknown, nextPath: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof path !== "string" || typeof nextPath !== "string") throw new Error("Invalid SFTP rename request")
    await dependencies.sftp.rename(workspaceId, path, nextPath, owner)
  })
  handle(ipcChannels.sftpCopyRemote, async (event, request: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    if (!isPlainRecord(request)) throw new Error("Invalid SFTP copy request")
    if ("selectionId" in request) {
      const { selectionId, choice } = request
      assertId(selectionId, "SFTP selection")
      if (choice !== "copy" && choice !== "overwrite" && choice !== "cancel") throw new Error("Invalid SFTP copy choice")
      return dependencies.sftp.copyRemote({ selectionId, choice }, owner)
    }
    const { sourceWorkspaceId, workspaceId, sourcePath, directory } = request
    assertId(sourceWorkspaceId, "SFTP source workspace")
    assertId(workspaceId, "SFTP workspace")
    if (typeof sourcePath !== "string" || typeof directory !== "string") throw new Error("Invalid SFTP copy path")
    return dependencies.sftp.copyRemote({ sourceWorkspaceId, workspaceId, sourcePath, directory }, owner)
  })
  handle(ipcChannels.sftpMove, async (event, workspaceId: unknown, path: unknown, nextPath: unknown, kind: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof path !== "string" || typeof nextPath !== "string" || (kind !== "file" && kind !== "directory")) {
      throw new Error("Invalid SFTP move request")
    }
    return dependencies.sftp.move(workspaceId, path, nextPath, kind, owner)
  })
  handle(ipcChannels.sftpRemove, async (event, workspaceId: unknown, path: unknown, kind: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof path !== "string" || (kind !== "file" && kind !== "directory")) throw new Error("Invalid SFTP removal request")
    await dependencies.sftp.remove(workspaceId, path, kind, owner)
  })
  handle(ipcChannels.sftpChooseUpload, async (event, workspaceId: unknown, remoteDirectory: unknown, localPath: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof remoteDirectory !== "string") throw new Error("Invalid remote path")
    if (localPath !== undefined && typeof localPath !== "string") throw new Error("Invalid local path")
    if (typeof localPath === "string") {
      assertCurrentOwner(dependencies, owner)
      return dependencies.sftp.selectUpload(workspaceId, remoteDirectory, localPath, owner)
    }
    const target = BrowserWindow.fromWebContents(event.sender)
    const result = target
      ? await dialog.showOpenDialog(target, { title: "Upload file or folder", properties: ["openFile", "openDirectory"] })
      : await dialog.showOpenDialog({ title: "Upload file or folder", properties: ["openFile", "openDirectory"] })
    if (result.canceled || !result.filePaths[0]) return undefined
    assertCurrentOwner(dependencies, owner)
    return dependencies.sftp.selectUpload(workspaceId, remoteDirectory, result.filePaths[0], owner)
  })
  handle(ipcChannels.sftpChooseDownload, async (event, workspaceId: unknown, remotePath: unknown, suggestedName: unknown, localDirectory: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "SFTP workspace")
    if (typeof remotePath !== "string" || typeof suggestedName !== "string") throw new Error("Invalid SFTP download request")
    if (localDirectory !== undefined) {
      if (typeof localDirectory !== "string" || localDirectory.trim().length === 0) throw new Error("Invalid local destination directory")
      if (!isDownloadName(suggestedName) || suggestedName.includes("\\")) {
        throw new Error("Invalid local destination name")
      }
      const destinationPath = join(resolve(localDirectory), suggestedName)
      assertCurrentOwner(dependencies, owner)
      return dependencies.sftp.selectDownload(workspaceId, remotePath, destinationPath, owner)
    }
    const target = BrowserWindow.fromWebContents(event.sender)
    const result = target
      ? await dialog.showSaveDialog(target, { title: "Download file", defaultPath: suggestedName })
      : await dialog.showSaveDialog({ title: "Download file", defaultPath: suggestedName })
    if (result.canceled || !result.filePath) return undefined
    assertCurrentOwner(dependencies, owner)
    return dependencies.sftp.selectDownload(workspaceId, remotePath, result.filePath, owner)
  })
  for (const direction of ["upload", "download"] as const) {
    handle(direction === "upload" ? ipcChannels.sftpUpload : ipcChannels.sftpDownload, async (event, selectionId: unknown, overwrite: unknown, verify: unknown) => {
      const owner = currentOwnerForWebContents(dependencies, event.sender.id)
      assertId(selectionId, "SFTP selection")
      if (overwrite !== undefined && typeof overwrite !== "boolean" && overwrite !== "copy" && overwrite !== "skip") throw new Error("Invalid overwrite setting")
      if (verify !== undefined && typeof verify !== "boolean") throw new Error("Invalid verification setting")
      return dependencies.sftp[direction](selectionId, overwrite ?? false, owner, verify === true)
    })
  }
  handle(ipcChannels.sftpListTransfers, async (event, workspaceId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    if (workspaceId !== undefined) assertId(workspaceId, "SFTP workspace")
    return dependencies.sftp.listTransfers(owner, typeof workspaceId === "string" ? workspaceId : undefined)
  })
  handle(ipcChannels.sftpCancelTransfer, async (event, taskId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(taskId, "SFTP transfer")
    await dependencies.sftp.cancelTransfer(taskId, owner)
  })
  handle(ipcChannels.sftpDismissTransfer, async (event, taskId: unknown, attempt: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(taskId, "SFTP transfer")
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error("Invalid SFTP transfer attempt")
    await dependencies.sftp.dismissTransfer(taskId, attempt, owner)
  })
  handle(ipcChannels.sftpRetryTransfer, async (event, taskId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(taskId, "SFTP transfer")
    return dependencies.sftp.retryTransfer(taskId, owner)
  })
  return () => {
    for (const lookup of lookups) lookup.cancel()
    lookups.clear()
  }
}

async function listLocalDirectory(requestedPath: string | undefined): Promise<SftpDirectory> {
  const directoryPath = resolve(requestedPath || app.getPath("desktop"))
  const directory = await lstat(directoryPath)
  if (!directory.isDirectory()) throw new Error("Local path is not a directory")
  const entries = await readdir(directoryPath, { withFileTypes: true })
  const rows = await Promise.all(entries.map(async (entry) => {
    const path = join(directoryPath, entry.name)
    // Protected entries in a drive root can be visible but deny metadata access.
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (["EACCES", "EPERM", "ENOENT"].includes(error.code ?? "")) return undefined
      throw error
    })
    return {
      name: entry.name,
      path,
      type: entry.isDirectory() ? "directory" as const : entry.isFile() ? "file" as const : entry.isSymbolicLink() ? "symlink" as const : "other" as const,
      size: entry.isDirectory() ? undefined : metadata?.size,
      modifiedAt: metadata?.mtime.toISOString()
    }
  }))
  rows.sort((left, right) => {
    const leftDirectory = left.type === "directory"
    const rightDirectory = right.type === "directory"
    if (leftDirectory !== rightDirectory) return leftDirectory ? -1 : 1
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true })
  })
  return { path: directoryPath, entries: rows }
}
