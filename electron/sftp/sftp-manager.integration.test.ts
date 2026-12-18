import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { normalizeRemotePath, SftpManager } from "./sftp-manager"
import { SshConnectionManager, type ResolvedConnectionRequest } from "../ssh/connection-manager"
import { createSshTestServer, SftpWriteBarrier, TEST_PASSWORD, TEST_USERNAME } from "../ssh/test-fixtures/ssh-server"
import type { RuntimeOwner } from "../runtime/owner"
import type { ClientChannel } from "ssh2"

const owner: RuntimeOwner = { webContentsId: 41, rendererGeneration: 1 }
const managers: SftpManager[] = []
const connections: SshConnectionManager[] = []
const barriers: SftpWriteBarrier[] = []
const fixtures: Array<{ close(): Promise<void>; resourceSnapshot(): { clients: number; sessions: number; shells: number; forwards: number } }> = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  for (const barrier of barriers.splice(0)) barrier.releaseAll()
  const errors: unknown[] = []
  const cleanup = async (operation: Promise<unknown>, phase: string): Promise<void> => {
    try { await withDeadline(operation, phase, 2_000) } catch (error) { errors.push(error) }
  }
  await cleanup(Promise.all(managers.splice(0).map((manager) => manager.releaseOwner(owner))), "manager cleanup")
  await cleanup(Promise.all(connections.splice(0).map((connection) => connection.releaseOwner(owner))), "connection cleanup")
  const closing = fixtures.splice(0)
  await cleanup(Promise.all(closing.map((fixture) => fixture.close())), "fixture cleanup")
  await cleanup(Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))), "temporary directory cleanup")
  if (errors.length) throw new AggregateError(errors, `SFTP cleanup failed: ${JSON.stringify(closing.map((fixture) => fixture.resourceSnapshot()))}`)
  for (const fixture of closing) expect(fixture.resourceSnapshot()).toMatchObject({ clients: 0, sessions: 0, shells: 0, forwards: 0, sftpChannels: 0, sftpHandles: 0, sftpWritesWaiting: 0 })
})

describe("SftpManager", () => {
  it("starts only one transfer when the same download selection is submitted concurrently", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("concurrent-download", "fixture", owner)
    const directory = await mkdtemp(join(tmpdir(), "rocker-sftp-concurrent-download-"))
    temporaryDirectories.push(directory)
    const destination = join(directory, "README.txt")
    const selection = await manager.selectDownload("concurrent-download", "/README.txt", destination, owner)
    const results = await Promise.allSettled([
      manager.download(selection.selectionId, false, owner),
      manager.download(selection.selectionId, false, owner)
    ])
    const successes = results.filter((result) => result.status === "fulfilled")
    const failures = results.filter((result) => result.status === "rejected")
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ reason: { message: "SFTP selection was not found" } })
    expect(successes[0]).toMatchObject({ value: { kind: "started" } })
    await waitFor(() => manager.listTransfers(owner).some((task) => task.status === "completed"), 5_000, "download completion")
    expect(manager.listTransfers(owner)).toHaveLength(1)
    expect(await readFile(destination, "utf8")).toBe("Rocker SFTP fixture\n")
  })

  it("removes settled transfer records only for the released window", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const other: RuntimeOwner = { webContentsId: 42, rendererGeneration: 1 }
    const directory = await mkdtemp(join(tmpdir(), "rocker-sftp-owner-"))
    temporaryDirectories.push(directory)
    const firstPath = join(directory, "first.txt")
    const secondPath = join(directory, "second.txt")
    await Promise.all([writeFile(firstPath, "first"), writeFile(secondPath, "second")])
    try {
      await manager.open("first-workspace", "fixture", owner)
      await manager.open("second-workspace", "fixture", other)
      const firstSelection = await manager.selectUpload("first-workspace", "/", firstPath, owner)
      const secondSelection = await manager.selectUpload("second-workspace", "/", secondPath, other)
      const first = await manager.upload(firstSelection.selectionId, false, owner)
      const second = await manager.upload(secondSelection.selectionId, false, other)
      if (first.kind !== "started" || second.kind !== "started") throw new Error("Expected upload tasks")
      await waitFor(() => manager.listTransfers(owner).some((task) => task.id === first.task.id && task.status === "completed") &&
        manager.listTransfers(other).some((task) => task.id === second.task.id && task.status === "completed"), 5_000, "both uploads")

      await manager.releaseOwner(owner)
      expect(manager.listTransfers(owner)).toEqual([])
      expect(manager.listTransfers(other)).toEqual([expect.objectContaining({ id: second.task.id, status: "completed" })])
      expect(manager.resourceSnapshot()).toMatchObject({ workspaces: 1, transfers: 1, activeTransfers: 0 })
      expect(connectionManager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    } finally {
      await manager.releaseOwner(other)
      await connectionManager.releaseOwner(other)
    }
  })

  it("cancels an opening workspace without interrupting another lease on the shared SSH connection", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    fixture.holdAuthentication()
    const { manager, connectionManager } = createManager(fixture.port)
    const terminal = connectionManager.acquire({ hostId: "fixture", owner, kind: "terminal" })
    void terminal.catch(() => undefined)
    const workspaceId = "00000000-0000-4000-8000-000000000105"
    const opening = manager.open(workspaceId, "fixture", owner)
    const rejected = expect(opening).rejects.toThrow()

    await waitFor(() => connectionManager.resourceSnapshot().leases === 2, 2_000, "shared SSH leases")
    await withDeadline(manager.close(workspaceId, owner), "cancel SFTP workspace opening", 2_000)
    await rejected
    expect(connectionManager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    fixture.releaseAuthentication()
    const terminalLease = await withDeadline(terminal, "shared terminal connection", 2_000)
    expect(connectionManager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    await connectionManager.release(terminalLease.id)
  })

  it("resolves the server's home directory for a new workspace without changing explicit paths", async () => {
    const fixture = await createSshTestServer({ sftpHome: "/home/rocker-test", sftpFiles: { "/home/rocker-test/hello.txt": "hello" } })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000104", "fixture", owner)

    const home = await manager.list(workspace.workspaceId, ".", owner)
    expect(home.path).toBe("/home/rocker-test")
    expect(home.entries).toEqual(expect.arrayContaining([expect.objectContaining({ name: "hello.txt", path: "/home/rocker-test/hello.txt" })]))
    expect((await manager.list(workspace.workspaceId, "/", owner)).path).toBe("/")
  })

  it("shares the verified SSH transport and performs real directory operations", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/docs/guide.txt": "guide" } })
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const terminalLease = await connectionManager.acquire({ hostId: "fixture", owner, kind: "terminal" })
    const workspace = await manager.open("00000000-0000-4000-8000-000000000101", "fixture", owner)

    expect(workspace.connectionId).toBe(terminalLease.connectionId)
    expect(connectionManager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 2 })

    const root = await manager.list(workspace.workspaceId, "/", owner)
    expect(root.entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(["README.txt", "docs"]))
    await manager.mkdir(workspace.workspaceId, "/created", owner)
    expect((await manager.list(workspace.workspaceId, "/", owner)).entries.map((entry) => entry.name)).toContain("created")
    await manager.rename(workspace.workspaceId, "/docs/guide.txt", "/docs/renamed.txt", owner)
    expect((await manager.list(workspace.workspaceId, "/docs", owner)).entries.map((entry) => entry.name)).toContain("renamed.txt")
    await manager.remove(workspace.workspaceId, "/created", "directory", owner)
    expect((await manager.list(workspace.workspaceId, "/", owner)).entries.map((entry) => entry.name)).not.toContain("created")

    await connectionManager.release(terminalLease.id)
  })

  it("rejects remote traversal instead of silently resolving it", () => {
    expect(() => normalizeRemotePath("/../etc/passwd")).toThrow("Remote path traversal is not allowed")
    expect(() => normalizeRemotePath("docs/../../etc")).toThrow("Remote path traversal is not allowed")
  })

  it("runs file and folder moves as non-blocking transfer tasks", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/docs/guide.txt": "guide" } })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000105", "fixture", owner)

    const fileMove = await manager.move(workspace.workspaceId, "/docs/guide.txt", "/docs/moved.txt", "file", owner)
    expect(fileMove).toMatchObject({ kind: "started", task: { direction: "move", sourcePath: "/docs/guide.txt", remotePath: "/docs/moved.txt", entryType: "file" } })
    if (fileMove.kind !== "started") throw new Error("Expected file move task")
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === fileMove.task.id && task.status === "completed"))

    const folderMove = await manager.move(workspace.workspaceId, "/docs", "/archive", "directory", owner)
    expect(folderMove).toMatchObject({ kind: "started", task: { direction: "move", sourcePath: "/docs", remotePath: "/archive", entryType: "directory" } })
    if (folderMove.kind !== "started") throw new Error("Expected folder move task")
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === folderMove.task.id && task.status === "completed"))

    const archive = await manager.list(workspace.workspaceId, "/archive", owner)
    expect(archive.entries.map((entry) => entry.name)).toContain("moved.txt")
  })

  it("uploads and downloads real files with overwrite confirmation", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000102", "fixture", owner)
    const localDirectory = await mkdtemp(join(tmpdir(), "rocker-sftp-test-"))
    temporaryDirectories.push(localDirectory)
    const sourcePath = join(localDirectory, "payload.txt")
    await writeFile(sourcePath, "payload from Rocker\n", "utf8")

    const uploadSelection = await manager.selectUpload(workspace.workspaceId, "/", sourcePath, owner)
    const upload = await manager.upload(uploadSelection.selectionId, false, owner)
    expect(upload.kind).toBe("started")
    expect(upload).toMatchObject({ kind: "started", task: { sourcePath, entryType: "file" } })
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === (upload.kind === "started" ? upload.task.id : "") && task.status === "completed"))

    const duplicateSelection = await manager.selectUpload(workspace.workspaceId, "/", sourcePath, owner)
    await expect(manager.upload(duplicateSelection.selectionId, false, owner)).resolves.toMatchObject({ kind: "overwrite-required", path: "/payload.txt" })
    expect(await manager.upload(duplicateSelection.selectionId, true, owner)).toMatchObject({ kind: "started" })

    const targetPath = join(localDirectory, "downloaded.txt")
    const downloadSelection = await manager.selectDownload(workspace.workspaceId, "/payload.txt", targetPath, owner)
    const download = await manager.download(downloadSelection.selectionId, false, owner)
    expect(download.kind).toBe("started")
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === (download.kind === "started" ? download.task.id : "") && task.status === "completed"))
    await expect(readFile(targetPath, "utf8")).resolves.toBe("payload from Rocker\n")
  })

  it("uploads and downloads folder trees, including nested and empty folders", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000109", "fixture", owner)
    const localRoot = await mkdtemp(join(tmpdir(), "rocker-sftp-folder-test-"))
    temporaryDirectories.push(localRoot)
    const sourceFolder = join(localRoot, "project")
    await mkdir(join(sourceFolder, "nested"), { recursive: true })
    await mkdir(join(sourceFolder, "empty"))
    await writeFile(join(sourceFolder, "readme.txt"), "project root", "utf8")
    await writeFile(join(sourceFolder, "nested", "build.txt"), "nested output", "utf8")

    const uploadSelection = await manager.selectUpload(workspace.workspaceId, "/", sourceFolder, owner)
    expect(uploadSelection).toMatchObject({ name: "project", entryType: "directory", remotePath: "/project" })
    const upload = await manager.upload(uploadSelection.selectionId, false, owner)
    if (upload.kind !== "started") throw new Error("Expected folder upload task")
    expect(upload.task).toMatchObject({ entryType: "directory", sourcePath: sourceFolder, direction: "upload" })
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === upload.task.id && task.status === "completed"))

    const remoteRoot = await manager.list(workspace.workspaceId, "/project", owner)
    expect(remoteRoot.entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(["empty", "nested", "readme.txt"]))
    expect((await manager.list(workspace.workspaceId, "/project/nested", owner)).entries.map((entry) => entry.name)).toContain("build.txt")

    const downloadParent = join(localRoot, "downloads")
    await mkdir(downloadParent)
    const downloadPath = join(downloadParent, "project-copy")
    const downloadSelection = await manager.selectDownload(workspace.workspaceId, "/project", downloadPath, owner)
    expect(downloadSelection).toMatchObject({ name: "project", entryType: "directory", remotePath: "/project" })
    const download = await manager.download(downloadSelection.selectionId, false, owner)
    if (download.kind !== "started") throw new Error("Expected folder download task")
    expect(download.task).toMatchObject({ entryType: "directory", localPath: downloadPath, direction: "download" })
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === download.task.id && task.status === "completed"))

    await expect(readFile(join(downloadPath, "readme.txt"), "utf8")).resolves.toBe("project root")
    await expect(readFile(join(downloadPath, "nested", "build.txt"), "utf8")).resolves.toBe("nested output")
    expect((await readdir(downloadPath)).sort()).toEqual(["empty", "nested", "readme.txt"])
    expect((await stat(join(downloadPath, "empty"))).isDirectory()).toBe(true)
  }, 10_000) // Two independent 3s transfer deadlines, plus SSH setup and directory reads.

  it("retries a failed download and releases its lease after completion", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/retry.txt": "retry succeeds" } })
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000106", "fixture", owner)
    const localDirectory = await mkdtemp(join(tmpdir(), "rocker-sftp-retry-"))
    temporaryDirectories.push(localDirectory)
    const missingDirectory = join(localDirectory, "created-before-retry")
    const targetPath = join(missingDirectory, "retry.txt")
    const selection = await manager.selectDownload(workspace.workspaceId, "/retry.txt", targetPath, owner)
    const started = await manager.download(selection.selectionId, true, owner)
    if (started.kind !== "started") throw new Error("Expected download task")

    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === started.task.id && task.status === "failed"))
    expect(manager.listTransfers(owner)).toEqual(expect.arrayContaining([expect.objectContaining({ id: started.task.id, error: expect.any(String), localPath: targetPath })]))
    expect(connectionManager.resourceSnapshot().leases).toBe(1)

    await mkdir(missingDirectory)
    await expect(manager.retryTransfer(started.task.id, owner)).resolves.toMatchObject({ kind: "started", task: { attempt: 2 } })
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === started.task.id && task.status === "completed"))
    await expect(readFile(targetPath, "utf8")).resolves.toBe("retry succeeds")
    expect(connectionManager.resourceSnapshot().leases).toBe(1)
    expect(manager.resourceSnapshot().activeTransfers).toBe(0)
  })

  it("runs concurrent Host transfers and cancellation only stops the selected task", async () => {
    const barrier = new SftpWriteBarrier()
    barriers.push(barrier)
    barrier.hold("/first.bin")
    barrier.hold("/second.bin")
    const fixture = await createSshTestServer({ sftpWriteBarrier: barrier })
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000107", "fixture", owner)
    const terminalLease = await connectionManager.acquire({ hostId: "fixture", owner, kind: "terminal" })
    const shell = await new Promise<ClientChannel>((resolve, reject) => {
      connectionManager.getClientForConnection(terminalLease.connectionId).shell((error, channel) => error ? reject(error) : resolve(channel))
    })
    let terminalOutput = ""
    shell.on("data", (chunk: Buffer) => { terminalOutput += chunk.toString() })
    const baselineLeases = connectionManager.resourceSnapshot().leases
    const localDirectory = await mkdtemp(join(tmpdir(), "rocker-sftp-concurrent-"))
    temporaryDirectories.push(localDirectory)
    const firstPath = join(localDirectory, "first.bin")
    const secondPath = join(localDirectory, "second.bin")
    const payload = Buffer.alloc(96 * 1024, 7)
    await Promise.all([writeFile(firstPath, payload), writeFile(secondPath, payload)])

    const firstSelection = await manager.selectUpload(workspace.workspaceId, "/", firstPath, owner)
    const first = await manager.upload(firstSelection.selectionId, true, owner)
    const secondSelection = await manager.selectUpload(workspace.workspaceId, "/", secondPath, owner)
    const second = await manager.upload(secondSelection.selectionId, true, owner)
    if (first.kind !== "started" || second.kind !== "started") throw new Error("Expected concurrent upload tasks")

    await Promise.all([
      withDeadline(barrier.waitUntilReached("/first.bin"), "first upload WRITE", 3_000),
      withDeadline(barrier.waitUntilReached("/second.bin"), "second upload WRITE", 3_000)
    ])
    expect(manager.resourceSnapshot().activeTransfers).toBe(2)
    expect(connectionManager.resourceSnapshot().leases).toBe(baselineLeases + 2)
    const heldResources = fixture.resourceSnapshot()
    expect(heldResources).toMatchObject({ sftpChannels: 2, sftpHandles: 2 })
    expect(heldResources.sftpWritesWaiting).toBeGreaterThanOrEqual(2)

    const cancellation = manager.cancelTransfer(first.task.id, owner)
    let cancellationError: unknown
    try {
      await withDeadline(cancellation, "cancel first upload before releasing its server response", 2_000)
    } catch (error) {
      cancellationError = new Error(`${error instanceof Error ? error.message : String(error)}; fixture=${JSON.stringify(fixture.resourceSnapshot())}; manager=${JSON.stringify(manager.resourceSnapshot())}; leases=${connectionManager.resourceSnapshot().leases}`)
    }
    expect(barrier.isWaiting("/first.bin")).toBe(true)
    if (cancellationError) {
      barrier.releaseAll()
      throw cancellationError
    }

    expect(manager.listTransfers(owner)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.task.id, status: "cancelled" }),
      expect.objectContaining({ id: second.task.id, status: "running" })
    ]))
    expect(connectionManager.resourceSnapshot().leases).toBe(baselineLeases + 1)
    barrier.release("/second.bin")
    await waitFor(() => {
      const tasks = manager.listTransfers(owner)
      return tasks.some((task) => task.id === first.task.id && task.status === "cancelled")
        && tasks.some((task) => task.id === second.task.id && task.status === "completed")
    }, 5_000, "second upload completion")
    barrier.releaseAll()
    await waitFor(() => {
      const snapshot = fixture.resourceSnapshot()
      return snapshot.sftpChannels === 0 && snapshot.sftpHandles === 0 && snapshot.sftpWritesWaiting === 0
    }, 3_000, "SFTP channel and handle cleanup")

    expect(manager.listTransfers(owner)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.task.id, status: "cancelled" }),
      expect.objectContaining({ id: second.task.id, status: "completed" })
    ]))
    expect(manager.resourceSnapshot().activeTransfers).toBe(0)
    expect(connectionManager.resourceSnapshot().leases).toBe(baselineLeases)
    expect((await manager.list(workspace.workspaceId, "/", owner)).entries.map((entry) => entry.name)).toContain("second.bin")
    shell.write("still-alive\n")
    await waitFor(() => terminalOutput.includes("echo: still-alive"), 2_000, "PTY remains usable after cancellation")
    const destination = join(localDirectory, "verified.bin")
    const selection = await manager.selectDownload(workspace.workspaceId, "/second.bin", destination, owner)
    const download = await manager.download(selection.selectionId, true, owner)
    if (download.kind !== "started") throw new Error("Expected verification download")
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === download.task.id && task.status === "completed"))
    expect(await readFile(destination)).toEqual(payload)
    shell.end()
    await connectionManager.release(terminalLease.id)
  }, 20_000)

  it("keeps a live terminal PTY usable after an SFTP request fails on its shared transport", async () => {
    const fixture = await createSshTestServer({ welcome: "pty-ready\n" })
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const terminalLease = await connectionManager.acquire({ hostId: "fixture", owner, kind: "terminal" })
    const shell = await new Promise<ClientChannel>((resolve, reject) => {
      connectionManager.getClientForConnection(terminalLease.connectionId).shell((error, channel) => {
        if (error) reject(error)
        else if (channel) resolve(channel)
        else reject(new Error("SSH shell channel was not created"))
      })
    })
    let output = ""
    shell.on("data", (chunk: Buffer | string) => { output += chunk.toString() })
    const workspace = await manager.open("00000000-0000-4000-8000-000000000108", "fixture", owner)
    expect(workspace.connectionId).toBe(terminalLease.connectionId)

    shell.write("before-sftp\n")
    await waitFor(() => output.includes("echo: before-sftp"))
    await expect(manager.list(workspace.workspaceId, "/missing-directory", owner)).rejects.toThrow()
    shell.write("after-sftp\n")
    await waitFor(() => output.includes("echo: after-sftp"))

    expect(connectionManager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 2 })
    expect(fixture.resourceSnapshot().shells).toBe(1)
    shell.end()
  })

  it("keeps a transfer alive when its visible SFTP workspace closes", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const workspace = await manager.open("00000000-0000-4000-8000-000000000103", "fixture", owner)
    const localDirectory = await mkdtemp(join(tmpdir(), "rocker-sftp-test-"))
    temporaryDirectories.push(localDirectory)
    const sourcePath = join(localDirectory, "background.txt")
    await writeFile(sourcePath, "transfer remains owned by the main process\n", "utf8")
    const selection = await manager.selectUpload(workspace.workspaceId, "/", sourcePath, owner)
    const started = await manager.upload(selection.selectionId, true, owner)
    if (started.kind !== "started") throw new Error("Expected upload task")

    await manager.close(workspace.workspaceId, owner)
    await waitFor(() => manager.listTransfers(owner).some((task) => task.id === started.task.id && task.status === "completed"))
    expect(connectionManager.resourceSnapshot().leases).toBe(0)
  })
})

function createManager(port: number): { manager: SftpManager; connectionManager: SshConnectionManager } {
  const resolved: ResolvedConnectionRequest = {
    host: "127.0.0.1",
    port,
    username: TEST_USERNAME,
    authMethod: "password",
    password: TEST_PASSWORD,
    readyTimeoutMs: 2_000,
    securityContextKey: "sftp-integration"
  }
  const trusted = new Set<string>()
  const connectionManager = new SshConnectionManager({
    resolve: async () => resolved,
    inspectHostKey: async (_request, fingerprint) => trusted.has(fingerprint) ? { status: "match", fingerprint } : { status: "unknown", fingerprint },
    promptForHostKey: async () => true,
    trustHostKey: async (_host, _port, fingerprint) => { trusted.add(fingerprint) }
  })
  const manager = new SftpManager(connectionManager)
  managers.push(manager)
  connections.push(connectionManager)
  return { manager, connectionManager }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, phase = "SFTP transfer"): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${phase}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function withDeadline<T>(promise: Promise<T>, phase: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${phase}`)), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
