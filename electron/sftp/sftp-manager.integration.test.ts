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

async function complete(manager: SftpManager, result: Awaited<ReturnType<SftpManager["copyRemote" | "retryTransfer"]>>) {
  if (result.kind !== "started") throw new Error("Expected transfer")
  const task = () => manager.listTransfers(owner).find(item => item.id === result.task.id)!
  await waitFor(() => !["queued", "running"].includes(task().status), 8000)
  expect(task().status, task().error).toBe("completed")
}

describe("SftpManager", () => {
  it("expires old selections but preserves a failed task for explicit retry after manual refresh", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/data.txt": "verified" } })
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    connectionManager.updateRetryPolicy({ autoReconnect: false, reconnectMode: "limited" })
    const directory = await mkdtemp(join(tmpdir(), "rocker-sftp-recover-"))
    temporaryDirectories.push(directory)
    const target = join(directory, "later", "out.txt")
    await manager.open("files", "fixture", owner)
    const old = await manager.selectDownload("files", "/data.txt", join(directory, "old.txt"), owner)
    const pending = await manager.selectDownload("files", "/data.txt", target, owner)
    const transfer = await manager.download(pending.selectionId, false, owner)
    if (transfer.kind !== "started") throw new Error("Expected download task")
    await waitFor(() => manager.listTransfers(owner)[0]?.status === "failed")
    fixture.dropTransports()
    await waitFor(() => connectionManager.resourceSnapshot().connections === 0)
    expect(manager.resourceSnapshot()).toMatchObject({ selections: 0, transfers: 1 })
    await manager.open("files", "fixture", owner, "refresh")
    await expect(manager.download(old.selectionId, true, owner)).rejects.toThrow("selection was not found")
    await mkdir(join(directory, "later"))
    await complete(manager, await manager.retryTransfer(transfer.task.id, owner))
    await expect(readFile(target, "utf8")).resolves.toBe("verified")
    expect(await readdir(directory)).toEqual(["later"])
  }, 15_000)

  it("relays files in both directions and only merges colliding files after confirmation", async () => {
    const a = await createSshTestServer({ sftpFiles: { "/project/sub/a": "updated", "/project/new": "new", "/build.zip": "archive" } })
    fixtures.push(a)
    const b = await createSshTestServer({ sftpFiles: { "/project/sub/a": "old", "/project/sub/keep": "keep", "/build.zip": "old", "/build_copy.zip": "old" } })
    fixtures.push(b)
    const { manager } = createManager(a.port, b.port)
    await manager.open("left", "a", owner)
    await manager.open("right", "b", owner)
    const request = { sourceWorkspaceId: "left", workspaceId: "right", sourcePath: "/project", directory: "/" }
    const conflict = await manager.copyRemote(request, owner)
    if (conflict.kind !== "conflict") throw new Error("Missing confirmation")
    expect(conflict).toMatchObject({ entryType: "directory", copyName: "project_copy" })
    expect(manager.listTransfers(owner)).toHaveLength(0)
    const confirm = { selectionId: conflict.selectionId, choice: "overwrite" } as const
    await expect(manager.copyRemote(confirm, { ...owner, rendererGeneration: 3 })).rejects.toThrow()
    await complete(manager, await manager.copyRemote(confirm, owner))
    await expect(manager.copyRemote(confirm, owner)).rejects.toThrow()
    expect((await manager.list("right", "/project/sub", owner)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "a", size: 7 }), expect.objectContaining({ name: "keep", size: 4 })
    ]))
    expect((await manager.list("right", "/project", owner)).entries.some(e => e.name === "new")).toBe(true)
    const file = await manager.copyRemote({ ...request, sourcePath: "/build.zip" }, owner)
    if (file.kind !== "conflict") throw new Error("Expected file conflict")
    expect(file.copyName).toBe("build_copy_2.zip")
    await complete(manager, await manager.copyRemote({ selectionId: file.selectionId, choice: "copy" }, owner))
    expect((await manager.list("right", "/", owner)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "build.zip", size: 3 }), expect.objectContaining({ name: "build_copy_2.zip", size: 7 })
    ]))
    await complete(manager, await manager.copyRemote({ ...request, sourceWorkspaceId: "right", workspaceId: "left", directory: "/docs" }, owner))
    expect((await manager.list("left", "/docs/project/sub", owner)).entries.some(e => e.name === "keep")).toBe(true)
    expect((await manager.list("left", "/project/sub", owner)).entries.map(e => e.name)).toEqual(["a"])
    await expect(manager.copyRemote({ ...request, workspaceId: "left" }, owner)).rejects.toThrow()
    await expect(manager.copyRemote({ ...request, sourcePath: "/../escape" }, owner)).rejects.toThrow()
  }, 45000)

  it("refuses a changed file, a claimed copy name and a type collision without replacing the target", async () => {
    const a = await createSshTestServer({ sftpFiles: { "/report": "new", "/mixed": "file", "/dir/a": "new", "/dir/b": "file" } })
    fixtures.push(a)
    const b = await createSshTestServer({ sftpFiles: {
      "/report": "old", "/newer": "changed since prompt", "/mixed/child": "keep", "/dir/a": "keep", "/dir/b/child": "keep"
    } })
    fixtures.push(b)
    const { manager } = createManager(a.port, b.port)
    await manager.open("left", "a", owner)
    await manager.open("right", "b", owner)
    const request = { sourceWorkspaceId: "left", workspaceId: "right", sourcePath: "/report", directory: "/" }
    await expect(manager.copyRemote({ ...request, sourcePath: "/mixed" }, owner)).rejects.toThrow("conflict")
    const prepare = async (sourcePath = "/report") => {
      const conflict = await manager.copyRemote({ ...request, sourcePath }, owner)
      if (conflict.kind !== "conflict") throw new Error("Missing confirmation")
      return conflict.selectionId
    }
    const rejectCopy = async (selectionId: string, choice: "overwrite" | "copy") => {
      const result = await manager.copyRemote({ selectionId, choice }, owner)
      if (result.kind !== "started") throw new Error("Expected a queued copy")
      await waitFor(() => manager.listTransfers(owner).some(t => t.id === result.task.id && t.status === "failed"), 8000)
    }
    expect(await manager.copyRemote({ selectionId: await prepare(), choice: "cancel" }, owner)).toEqual({ kind: "skipped" })
    expect(manager.resourceSnapshot().selections).toBe(0)
    const replace = await prepare()
    const sibling = await prepare()
    await manager.rename("right", "/report", "/report_copy", owner)
    await manager.rename("right", "/newer", "/report", owner)
    await rejectCopy(replace, "overwrite")
    await rejectCopy(sibling, "copy")
    await rejectCopy(await prepare("/dir"), "overwrite")
    expect((await manager.list("right", "/", owner)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "report", size: 20 }), expect.objectContaining({ name: "report_copy", size: 3 })
    ]))
    expect((await manager.list("right", "/dir", owner)).entries).toContainEqual(expect.objectContaining({ name: "a", size: 4 }))
    expect((await manager.list("right", "/dir/b", owner)).entries[0].name).toBe("child")
  }, 30000)

  it("stages a remote copy, cancels without a partial final file, and retries with independent leases", async () => {
    const a = await createSshTestServer({ sftpFiles: { "/large.bin": "z".repeat(160000) } })
    fixtures.push(a)
    const barrier = new SftpWriteBarrier()
    barriers.push(barrier)
    barrier.hold("/.rocker-*.part")
    const b = await createSshTestServer({ sftpWriteBarrier: barrier })
    fixtures.push(b)
    const { manager } = createManager(a.port, b.port)
    await manager.open("left", "a", owner)
    await manager.open("right", "b", owner)
    const result = await manager.copyRemote({ sourceWorkspaceId: "left", workspaceId: "right", sourcePath: "/large.bin", directory: "/" }, owner)
    if (result.kind !== "started") throw new Error("Missing copy")
    await withDeadline(barrier.waitUntilReached("/.rocker-*.part"), "staged write", 5000)
    const listing = async () => (await manager.list("right", "/", owner)).entries.map(e => e.name)
    expect(await listing()).toContainEqual(expect.stringMatching(/^\.rocker-[a-f0-9-]+\.part$/))
    expect(await listing()).not.toContain("large.bin")
    await manager.cancelTransfer(result.task.id, owner)
    expect(await listing()).not.toContain("large.bin")
    expect((await listing()).some(name => name.endsWith(".part"))).toBe(false)
    barrier.releaseAll()
    const retry = await manager.retryTransfer(result.task.id, owner)
    await manager.close("left", owner)
    await complete(manager, retry)
    expect(await listing()).toContain("large.bin")
    expect(manager.listTransfers(owner)[0]).toMatchObject({ direction: "copy", bytesTransferred: 160000, attempt: 2 })
  }, 15000)


  it("does not expose a partial remote file on transport loss and retries byte-for-byte", async () => {
    const payload = "中文\u0000relay\n".repeat(14000)
    const a = await createSshTestServer({ sftpFiles: { "/relay.bin": payload } })
    fixtures.push(a)
    const barrier = new SftpWriteBarrier()
    barriers.push(barrier)
    barrier.hold("/.rocker-*.part")
    const b = await createSshTestServer({ sftpWriteBarrier: barrier })
    fixtures.push(b)
    const { manager } = createManager(a.port, b.port)
    await manager.open("left", "a", owner)
    await manager.open("right", "b", owner)
    const states: string[] = []
    const unsubscribe = manager.onEvent(({ event }) => {
      if (event.kind === "workspace" && event.workspace.workspaceId === "right") states.push(event.workspace.state)
    })
    const copy = await manager.copyRemote({ sourceWorkspaceId: "left", workspaceId: "right", sourcePath: "/relay.bin", directory: "/" }, owner)
    if (copy.kind !== "started") throw new Error("Expected transfer")
    await withDeadline(barrier.waitUntilReached("/.rocker-*.part"), "staged remote write", 5000)
    b.dropTransports()
    await waitFor(() => manager.listTransfers(owner)[0]?.status === "failed", 6000, "failed transfer after disconnect")
    barrier.releaseAll()
    await waitFor(() => states.includes("disconnected") && states.at(-1) === "ready", 6000, "destination recovery")
    unsubscribe()
    expect((await manager.list("right", "/", owner)).entries.map(e => e.name)).not.toContain("relay.bin")
    expect(a.connectionCount).toBe(1)
    await complete(manager, await manager.retryTransfer(copy.task.id, owner))
    expect(manager.listTransfers(owner)[0]).toMatchObject({ attempt: 2, bytesTransferred: Buffer.byteLength(payload) })
    const directory = await mkdtemp(join(tmpdir(), "rocker-relay-check-"))
    temporaryDirectories.push(directory)
    for (const side of ["left", "right"]) {
      const target = join(directory, side)
      const selection = await manager.selectDownload(side, "/relay.bin", target, owner)
      await complete(manager, await manager.download(selection.selectionId, false, owner))
      expect((await readFile(target)).equals(Buffer.from(payload))).toBe(true)
    }
  }, 30000)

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

  it("keeps remote path whitespace distinct from separators and traversal", () => {
    expect(normalizeRemotePath("/reports /item ")).toBe("/reports /item ")
    expect(normalizeRemotePath("/reports/ \t")).toBe("/reports/ \t")
    expect(normalizeRemotePath("/reports/. ")).toBe("/reports/. ")
    expect(normalizeRemotePath("/reports/.. ")).toBe("/reports/.. ")
    expect(normalizeRemotePath("")).toBe("/")
  })

  it.skipIf(process.platform === "win32")("deletes only the listed remote name with a trailing space", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/report": "keep", "/report ": "remove" } })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("exact", "fixture", owner)
    const selected = (await manager.list("exact", "/", owner)).entries.find(entry => entry.name === "report ")
    if (!selected) throw new Error("Missing spaced fixture entry")
    await manager.remove("exact", selected.path, "file", owner)
    const remaining = (await manager.list("exact", "/", owner)).entries.filter(entry => entry.name.startsWith("report"))
    expect(remaining).toMatchObject([{ name: "report", size: 4 }])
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

  it("preserves both files when a move destination appears before retry", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/source": "keep source", "/external": "keep destination" } })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("move-conflict", "fixture", owner)
    const move = await manager.move("move-conflict", "/source", "/out/target", "file", owner)
    if (move.kind !== "started") throw new Error("Expected move task")
    await waitFor(() => manager.listTransfers(owner)[0].status === "failed")
    await manager.mkdir("move-conflict", "/out", owner)
    await manager.rename("move-conflict", "/external", "/out/target", owner)
    await manager.retryTransfer(move.task.id, owner)
    await waitFor(() => !manager.activeTransferCount())
    const directory = await mkdtemp(join(tmpdir(), "rocker-move-conflict-"))
    temporaryDirectories.push(directory)
    for (const [remote, expected] of [["/out/target", "keep destination"], ["/source", "keep source"]]) {
      const path = join(directory, remote.slice(1).replace("/", "-"))
      const selection = await manager.selectDownload("move-conflict", remote, path, owner)
      await manager.download(selection.selectionId, false, owner)
      await waitFor(() => !manager.activeTransferCount())
      expect(await readFile(path, "utf8")).toBe(expected)
    }
    expect(manager.listTransfers(owner)[0]).toMatchObject({ status: "failed", attempt: 2, error: "Remote destination already exists" })
    await manager.rename("move-conflict", "/out/target", "/external", owner)
    await manager.retryTransfer(move.task.id, owner)
    await waitFor(() => manager.listTransfers(owner)[0].status === "completed")
  }, 10000)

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
  }, 10_000) // Two independent 3s transfers plus setup and directory reads.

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

  it.each(["resume", "source-changed", "target-changed"])("checks directory checkpoints before retry: %s", async mode => {
    const barrier = new SftpWriteBarrier()
    barriers.push(barrier)
    const names = ["a.txt", "b.txt"]
    for (const name of names) barrier.hold("/project/" + name)
    const fixture = await createSshTestServer({ sftpWriteBarrier: barrier })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("checkpoint", "fixture", owner)
    const directory = await mkdtemp(join(tmpdir(), "rocker-directory-retry-"))
    temporaryDirectories.push(directory)
    const source = join(directory, "project")
    await mkdir(source)
    for (const name of names) await writeFile(join(source, name), name)
    const selected = await manager.selectUpload("checkpoint", "/", source, owner)
    const result = await manager.upload(selected.selectionId, false, owner)
    if (result.kind !== "started") throw new Error("Expected folder task")
    const first = await withDeadline(Promise.race(names.map(async name => {
      await barrier.waitUntilReached("/project/" + name)
      return name
    })), "first file", 3000)
    barrier.release("/project/" + first)
    const second = names.find(name => name !== first)
    await withDeadline(barrier.waitUntilReached("/project/" + second), "second file", 3000)
    await manager.cancelTransfer(result.task.id, owner)
    barrier.releaseAll()
    expect((await manager.list("checkpoint", "/project", owner)).entries.map(entry => entry.name)).toEqual([first])
    if (mode === "source-changed") await writeFile(join(source, "new.txt"), "new")
    if (mode === "target-changed") await manager.remove("checkpoint", "/project/" + first, "file", owner)
    await manager.retryTransfer(result.task.id, owner)
    await waitFor(() => ["completed", "failed"].includes(manager.listTransfers(owner)[0].status))
    const task = manager.listTransfers(owner)[0]
    if (mode === "resume") {
      expect(task).toMatchObject({ status: "completed", attempt: 2, bytesTransferred: 10, totalBytes: 10 })
      expect((await manager.list("checkpoint", "/project", owner)).entries.map(entry => entry.name).sort()).toEqual(names)
    } else {
      expect(task).toMatchObject({ status: "failed", error: expect.stringContaining("changed") })
    }
  }, 10000)

  it("keeps both copies, verifies SHA-256 and consumes skipped selections", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("copies", "fixture", owner)
    const dir = await mkdtemp(join(tmpdir(), "rocker-keep-both-"))
    temporaryDirectories.push(dir)
    const path = join(dir, "README.txt")
    const content = Buffer.alloc(102401, 17)
    await writeFile(path, content)
    const upload = await manager.selectUpload("copies", "/", path, owner)
    expect((await manager.upload(upload.selectionId, false, owner)).kind).toBe("overwrite-required")
    await manager.upload(upload.selectionId, "copy", owner, true)
    await waitFor(() => manager.listTransfers(owner)[0].status === "completed")
    expect(manager.listTransfers(owner)[0]).toMatchObject({ remotePath: "/README (1).txt", verify: true })
    await writeFile(path, "unchanged")
    const download = await manager.selectDownload("copies", "/README (1).txt", path, owner)
    await manager.download(download.selectionId, "copy", owner, true)
    await waitFor(() => manager.listTransfers(owner)[1].status === "completed")
    expect(await readFile(path, "utf8")).toBe("unchanged")
    expect(await readFile(join(dir, "README (1).txt"))).toEqual(content)
    const skipped = await manager.selectUpload("copies", "/", path, owner)
    expect(await manager.upload(skipped.selectionId, "skip", owner)).toEqual({ kind: "skipped" })
    expect(manager.resourceSnapshot()).toMatchObject({ selections: 0, transfers: 2 })
  }, 10_000) // Upload and download each retain their own 3s deadline.

  it("still allows keeping both when a regular file collides with a directory", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("keep", "fixture", owner)
    const dir = await mkdtemp(join(tmpdir(), "rocker-type-conflict-"))
    temporaryDirectories.push(dir)
    const source = join(dir, "docs")
    await writeFile(source, "payload")
    const upload = await manager.selectUpload("keep", "/", source, owner)
    expect((await manager.upload(upload.selectionId, false, owner)).kind).toBe("overwrite-required")
    await manager.upload(upload.selectionId, "copy", owner)
    await waitFor(() => manager.listTransfers(owner)[0].status === "completed")
    const target = join(dir, "target")
    await mkdir(target)
    const download = await manager.selectDownload("keep", "/docs (1)", target, owner)
    expect((await manager.download(download.selectionId, false, owner)).kind).toBe("overwrite-required")
    await manager.download(download.selectionId, "copy", owner)
    await waitFor(() => manager.listTransfers(owner)[1].status === "completed")
    expect(await readFile(target + " (1)", "utf8")).toBe("payload")
    expect((await stat(target)).isDirectory()).toBe(true)
  })

  it("resumes a verified directory download after an interrupted second file", async () => {
    const fixture = await createSshTestServer({ sftpFiles: { "/docs/a": "abc", "/docs/b": "123" } })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    const dir = await mkdtemp(join(tmpdir(), "rocker-download-resume-"))
    temporaryDirectories.push(dir)
    await manager.open("resume", "fixture", owner)
    const selected = await manager.selectDownload("resume", "/docs", join(dir, "docs"), owner)
    let cancellation: Promise<void> | undefined
    const dispose = manager.onEvent(({ event }) => {
      if (event.kind === "transfer" && event.task.bytesTransferred > 3 && event.task.status === "running") {
        dispose()
        cancellation = manager.cancelTransfer(event.task.id, owner)
      }
    })
    const start = await manager.download(selected.selectionId, false, owner, true)
    if (start.kind !== "started") throw new Error("Expected download")
    await waitFor(() => cancellation !== undefined)
    await cancellation
    expect(await readdir(join(dir, "docs"))).toHaveLength(1)
    await manager.retryTransfer(start.task.id, owner)
    await waitFor(() => manager.listTransfers(owner)[0].status === "completed")
    expect(await readFile(join(dir, "docs", "a"), "utf8")).toBe("abc")
    expect(await readFile(join(dir, "docs", "b"), "utf8")).toBe("123")
  })

  it.each(["upload", "download"] as const)("rejects stale %s approval when the destination changes during the prompt", async direction => {
    const fixture = await createSshTestServer({ sftpFiles: { "/item": "original", "/other": "new external content" } })
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("conflict", "fixture", owner)
    const directory = await mkdtemp(join(tmpdir(), "rocker-prompt-race-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "item")
    await writeFile(path, "local")
    const selection = direction === "upload" ? await manager.selectUpload("conflict", "/", path, owner)
      : await manager.selectDownload("conflict", "/item", path, owner)
    expect((await manager[direction](selection.selectionId, false, owner)).kind).toBe("overwrite-required")
    if (direction === "upload") {
      await manager.remove("conflict", "/item", "file", owner)
      await manager.rename("conflict", "/other", "/item", owner)
    } else await writeFile(path, "new external content")
    expect((await manager[direction](selection.selectionId, true, owner)).kind).toBe("started")
    await waitFor(() => !manager.activeTransferCount())
    expect(manager.listTransfers(owner)[0]).toMatchObject({ status: "failed", error: expect.stringContaining("Destination changed") })
    if (direction === "upload") {
      const check = await manager.selectDownload("conflict", "/item", path, owner)
      await manager.download(check.selectionId, true, owner)
      await waitFor(() => !manager.activeTransferCount())
    }
    expect(await readFile(path, "utf8")).toBe("new external content")
  })

  it("releases a full transfer queue for one window without cancelling another window's queued download", async () => {
    const barrier = new SftpWriteBarrier()
    barriers.push(barrier)
    const fixture = await createSshTestServer({ sftpWriteBarrier: barrier })
    fixtures.push(fixture)
    const { manager, connectionManager } = createManager(fixture.port)
    const other = { webContentsId: 42, rendererGeneration: 1 }
    const dir = await mkdtemp(join(tmpdir(), "rocker-window-queue-"))
    temporaryDirectories.push(dir)
    try {
      await manager.open("busy", "fixture", owner)
      await manager.open("waiting", "fixture", other)
      const initialNames = (await manager.list("waiting", "/", other)).entries.map(file => file.name).sort()
      for (const name of ["first", "second", "third", "queued"]) {
        barrier.hold("/" + name)
        const path = join(dir, name)
        await writeFile(path, "data")
        const selection = await manager.selectUpload("busy", "/", path, owner)
        await manager.upload(selection.selectionId, false, owner)
      }
      await waitFor(() => fixture.resourceSnapshot().sftpWritesWaiting === 3)
      const destination = join(dir, "result")
      const selection = await manager.selectDownload("waiting", "/README.txt", destination, other)
      await manager.download(selection.selectionId, false, other, true)
      expect(manager.listTransfers(other)[0].status).toBe("queued")
      expect(manager.activeTransfers()).toHaveLength(5)
      expect(manager.activeTransfers()).toContainEqual({ hostId: "fixture", direction: "download", status: "queued" })
      await withDeadline(manager.releaseWebContents(owner.webContentsId), "release busy window", 3000)
      await waitFor(() => manager.listTransfers(other)[0].status === "completed")
      expect(manager.activeTransfers()).toEqual([])
      expect(await readFile(destination, "utf8")).toBe("Rocker SFTP fixture\n")
      expect(manager.listTransfers(owner)).toEqual([])
      expect(connectionManager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
      expect((await manager.list("waiting", "/", other)).entries.map(file => file.name).sort()).toEqual(initialNames)
    } finally {
      barrier.releaseAll()
      await manager.releaseOwner(other)
      await connectionManager.releaseOwner(other)
    }
  }, 10000)

  it("does not reuse overwrite approval for a file created before retry", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const { manager } = createManager(fixture.port)
    await manager.open("retry-conflict", "fixture", owner)
    const directory = await mkdtemp(join(tmpdir(), "rocker-retry-conflict-"))
    temporaryDirectories.push(directory)
    const target = join(directory, "new", "file.txt")
    const selected = await manager.selectDownload("retry-conflict", "/README.txt", target, owner)
    const started = await manager.download(selected.selectionId, true, owner)
    if (started.kind !== "started") throw new Error("Expected transfer")
    await waitFor(() => manager.listTransfers(owner)[0].status === "failed")
    await mkdir(join(directory, "new"))
    await writeFile(target, "external changes")
    await manager.retryTransfer(started.task.id, owner)
    await waitFor(() => manager.listTransfers(owner)[0].status === "failed")
    expect(manager.listTransfers(owner)[0]).toMatchObject({ attempt: 2, error: expect.stringContaining("Destination changed") })
    expect(await readFile(target, "utf8")).toBe("external changes")
    await manager.dismissTransfer(started.task.id, 2, owner)
    expect(manager.listTransfers(owner)).toEqual([])
    expect(await readFile(target, "utf8")).toBe("external changes")
    expect((await manager.list("retry-conflict", "/", owner)).entries.some(entry => entry.name === "README.txt")).toBe(true)
  })

  it("runs concurrent Host transfers and cancellation only stops the selected task", async () => {
    const barrier = new SftpWriteBarrier()
    barriers.push(barrier)
    barrier.hold("/first.bin")
    barrier.hold("/second.bin")
    const fixture = await createSshTestServer({ sftpWriteBarrier: barrier, sftpFiles: { "/first.bin": "old data", "/spare": "another file" } })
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

    const other = { webContentsId: 42, rendererGeneration: 1 }
    try {
      await manager.open("other-window", "fixture", other)
      await expect(manager.rename("other-window", "/spare", "/second.bin", other)).rejects.toThrow("destination is busy")
      await manager.rename("other-window", "/spare", "/other", other)
    } finally {
      await manager.releaseOwner(other)
      await connectionManager.releaseOwner(other)
    }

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
    const remote = (await manager.list(workspace.workspaceId, "/", owner)).entries
    expect(remote.map(entry => entry.name)).toContain("second.bin")
    expect(remote.filter(entry => entry.name.endsWith(".part"))).toEqual([])
    const original = join(localDirectory, "original.bin")
    const check = await manager.selectDownload(workspace.workspaceId, "/first.bin", original, owner)
    const originalDownload = await manager.download(check.selectionId, false, owner)
    if (originalDownload.kind !== "started") throw new Error("Expected original file check")
    await waitFor(() => manager.listTransfers(owner).some(task => task.id === originalDownload.task.id && task.status === "completed"))
    expect(await readFile(original, "utf8")).toBe("old data")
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

function createManager(port: number, secondPort = port): { manager: SftpManager; connectionManager: SshConnectionManager } {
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
    resolve: async request => ({ ...resolved, port: request.hostId === 'b' ? secondPort : port }),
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
