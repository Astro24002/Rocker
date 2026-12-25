import { EventEmitter } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Client, SFTPWrapper } from "ssh2"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SftpManager, type SftpConnectionAccess } from "./sftp-manager"
import type { ConnectionAcquireRequest, ConnectionLease } from "../ssh/connection-manager"

const owner = { webContentsId: 1, rendererGeneration: 1 }
const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true }))) })

describe("SFTP cancellation ownership", () => {
  it("keeps retry data but not settled attempts after a burst of cancellations and failures", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-sftp-retention-"))
    directories.push(directory)
    const source = join(directory, "upload.txt")
    await writeFile(source, "payload")
    let opening = true
    let stalled = true
    const release = vi.fn(async () => undefined)
    const manager = new SftpManager({
      acquire: async ({ signal }) => {
        if (opening) return { id: "browser", owner, connectionId: "transport", kind: "sftp" }
        if (stalled) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))
        throw new Error("transfer unavailable")
      },
      release, onEvent: () => () => undefined, getClientForConnection: vi.fn()
    })
    await manager.open("workspace", "host-a", owner)
    opening = false
    const batch = async () => {
      const ids: string[] = []
      for (let i = 0; i < 500; i++) {
        const selection = await manager.selectUpload("workspace", "/", source, owner)
        const result = await manager.upload(selection.selectionId, true, owner)
        if (result.kind !== "started") throw new Error("Expected upload task")
        ids.push(result.task.id)
      }
      return ids
    }
    try {
      const cancelled = await batch()
      expect(manager.resourceSnapshot()).toMatchObject({ transfers: 500, activeTransfers: 3 })
      for (const id of [cancelled[0], cancelled[499]]) {
        await expect(manager.dismissTransfer(id, 1, owner)).rejects.toThrow("active")
      }
      await Promise.all(cancelled.map(id => manager.cancelTransfer(id, owner)))
      stalled = false
      const failed = await batch()
      await vi.waitFor(() => expect(manager.activeTransferCount()).toBe(0))
      const tasks = manager.listTransfers(owner, "workspace")
      expect(tasks.filter(task => task.status === "cancelled")).toHaveLength(500)
      expect(tasks.filter(task => task.status === "failed")).toHaveLength(500)
      for (const id of [cancelled[0], failed[0]]) {
        await expect(manager.retryTransfer(id, owner)).resolves.toMatchObject({ kind: "started", task: { id, attempt: 2 } })
      }
      await manager.close("workspace", owner)
      expect(release).toHaveBeenCalledExactlyOnceWith("browser")
      expect(manager.resourceSnapshot()).toMatchObject({ workspaces: 0, selections: 0, transfers: 1000, activeTransfers: 0 })
      const records = [...manager["transfers"].values()]
      expect({
        controllers: records.filter(r => r.controller).length,
        promises: records.filter(r => r.runPromise).length,
        leases: records.filter(r => r.lease).length,
        channels: records.filter(r => r.channel).length
      }).toEqual({ controllers: 0, promises: 0, leases: 0, channels: 0 })
      await expect(manager.dismissTransfer(failed[0], 1, owner)).rejects.toThrow("attempt")
      await expect(manager.dismissTransfer(failed[0], 2, { ...owner, webContentsId: 2 })).rejects.toThrow("owned")
      await expect(manager.dismissTransfer(failed[0], 2, { ...owner, rendererGeneration: 2 })).rejects.toThrow("owned")
      await Promise.all(manager.listTransfers(owner).slice(1).map(task => manager.dismissTransfer(task.id, task.attempt, owner)))
      expect(manager.listTransfers(owner)).toMatchObject([{ id: cancelled[0], attempt: 2 }])
      await expect(manager.retryTransfer(failed[0], owner)).rejects.toThrow("not found")
      await expect(manager.retryTransfer(cancelled[0], owner)).resolves.toMatchObject({ task: { attempt: 3 } })
    } finally {
      await manager.releaseOwner(owner)
      expect(manager.resourceSnapshot().transfers).toBe(0)
    }
  })

  it("waits for cancellation cleanup and never dismisses a newer retry", async () => {
    const harness = await setup()
    const { manager, taskId } = harness
    await vi.waitFor(() => expect(harness.openChannel).toBeTypeOf("function"))
    vi.mocked(harness.connections.acquire).mockRejectedValueOnce(new Error("transfer unavailable"))
    const cancel = manager.cancelTransfer(taskId, owner)
    const retry = manager.retryTransfer(taskId, owner)
    const stale = expect(manager.dismissTransfer(taskId, 1, owner)).rejects.toThrow("attempt")
    expect(manager.listTransfers(owner)).toMatchObject([{ status: "cancelled" }])
    harness.openChannel!()
    await vi.waitFor(() => expect(harness.channel.end).toHaveBeenCalled())
    harness.channel.emit("close")
    await Promise.all([cancel, retry, stale])
    await vi.waitFor(() => expect(manager.listTransfers(owner)).toMatchObject([{ attempt: 2, status: "failed" }]))
    await manager.releaseOwner(owner)
  })

  it("expires completed transfers after one minute without closing the workspace", async () => {
    const manager = new SftpManager({
      acquire: async request => ({ id: "lease", connectionId: "transport", owner: request.owner, kind: "sftp" }),
      release: async () => undefined,
      onEvent: () => () => undefined,
      getClientForConnection: () => ({
        sftp: (done: (err: null, value: SFTPWrapper) => void) => {
          const channel = Object.assign(new EventEmitter(), {
            lstat: (_path: string, cb: (err: Error) => void) => cb(Object.assign(new Error("missing"), { code: 2 })),
            rename: (_source: string, _dest: string, cb: () => void) => cb(),
            end: () => channel.emit("close")
          })
          done(null, channel as unknown as SFTPWrapper)
        }
      }) as unknown as Client
    })
    vi.useFakeTimers()
    try {
      await manager.open("workspace", "host-a", owner)
      await manager.move("workspace", "/a", "/b", "file", owner)
      await vi.advanceTimersByTimeAsync(59999)
      expect(manager.listTransfers(owner)).toMatchObject([{ status: "completed" }])
      await vi.advanceTimersByTimeAsync(1)
      expect(manager.resourceSnapshot()).toMatchObject({ transfers: 0, workspaces: 1 })
    } finally {
      await manager.releaseOwner(owner)
      vi.useRealTimers()
    }
  })

  it.each(["close", "releaseOwner"] as const)("cancels a stalled directory request on %s without releasing another workspace", async (action) => {
    const other = { webContentsId: 2, rendererGeneration: 1 }
    const channel = Object.assign(new EventEmitter(), {
      readdir: vi.fn(),
      destroy: vi.fn(),
      end: vi.fn()
    })
    let sequence = 0
    const connections: SftpConnectionAccess = {
      acquire: vi.fn(async (request: ConnectionAcquireRequest) => ({ id: `lease-${++sequence}`, connectionId: "connection", owner: request.owner, kind: "sftp" as const })),
      release: vi.fn(async () => undefined),
      getClientForConnection: () => ({ sftp: (done: (error: null, value: SFTPWrapper) => void) => done(null, channel as unknown as SFTPWrapper) }) as unknown as Client,
      onEvent: () => () => undefined
    }
    const manager = new SftpManager(connections)
    await manager.open("workspace", "host-a", owner)
    await manager.open("other", "host-a", other)
    const listing = manager.list("workspace", "/", owner)
    const result = listing.then(() => undefined, (error: unknown) => error)
    await vi.waitFor(() => expect(channel.readdir).toHaveBeenCalledOnce())

    const closing = action === "close" ? manager.close("workspace", owner) : manager.releaseOwner(owner)
    expect(channel.destroy).toHaveBeenCalledOnce()
    expect(connections.release).not.toHaveBeenCalledWith("lease-1")
    channel.emit("close")
    await closing
    expect(await result).toMatchObject({ message: "SFTP workspace was closed" })
    expect(connections.release).toHaveBeenCalledWith("lease-1")
    expect(connections.release).not.toHaveBeenCalledWith("lease-2")
    expect(manager.resourceSnapshot().workspaces).toBe(1)
    await manager.releaseOwner(other)
  })

  it("reports a stalled directory channel open while releasing the workspace lease", async () => {
    const channel = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn(), readdir: vi.fn() })
    let finish!: () => void
    const connections: SftpConnectionAccess = {
      acquire: vi.fn(async (request: ConnectionAcquireRequest) => ({ id: "lease", connectionId: "connection", owner: request.owner, kind: "sftp" as const })),
      release: vi.fn(async () => undefined),
      getClientForConnection: () => ({ sftp: (done: (error: null, value: SFTPWrapper) => void) => { finish = () => done(null, channel as unknown as SFTPWrapper) } }) as unknown as Client,
      onEvent: () => () => undefined
    }
    const manager = new SftpManager(connections)
    await manager.open("workspace", "host-a", owner)
    const listing = manager.list("workspace", "/", owner)
    const listResult = listing.then(() => undefined, (error: unknown) => error)
    vi.useFakeTimers()
    try {
      const closing = manager.close("workspace", owner)
      const closeResult = closing.then(() => undefined, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await listResult).toMatchObject({ message: "SFTP channel open cancellation timed out" })
      expect(await closeResult).toMatchObject({ message: "SFTP workspace cleanup failed" })
      expect(connections.release).toHaveBeenCalledWith("lease")
      finish()
      expect(channel.destroy).toHaveBeenCalledOnce()
      expect(channel.readdir).not.toHaveBeenCalled()
      channel.emit("close")
      expect(channel.eventNames()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports a directory channel that never acknowledges closure and still releases its lease", async () => {
    const channel = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn(), readdir: vi.fn() })
    const connections: SftpConnectionAccess = {
      acquire: vi.fn(async (request: ConnectionAcquireRequest) => ({ id: "lease", connectionId: "connection", owner: request.owner, kind: "sftp" as const })),
      release: vi.fn(async () => undefined),
      getClientForConnection: () => ({ sftp: (done: (error: null, value: SFTPWrapper) => void) => done(null, channel as unknown as SFTPWrapper) }) as unknown as Client,
      onEvent: () => () => undefined
    }
    const manager = new SftpManager(connections)
    await manager.open("workspace", "host-a", owner)
    const listing = manager.list("workspace", "/", owner)
    const listResult = listing.then(() => undefined, (error: unknown) => error)
    await vi.waitFor(() => expect(channel.readdir).toHaveBeenCalledOnce())
    vi.useFakeTimers()
    try {
      const closing = manager.close("workspace", owner)
      const closeResult = closing.then(() => undefined, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await listResult).toMatchObject({ message: "SFTP channel cleanup timed out" })
      expect(await closeResult).toMatchObject({ message: "SFTP workspace cleanup failed" })
      expect(connections.release).toHaveBeenCalledWith("lease")
      channel.emit("close")
      expect(channel.eventNames()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["move", "rename", "download", "upload", "list"] as const)("rejects a stale %s request after its workspace closes and reopens", async (operation) => {
    let finish!: () => void
    const channel = Object.assign(new EventEmitter(), {
      stat: vi.fn((_path: string, done: (error: Error) => void) => { finish = () => done(Object.assign(new Error("not found"), { code: 2 })) }),
      lstat: vi.fn((_path: string, done: (error: null, stats: { isFile(): boolean; isDirectory(): boolean }) => void) => {
        finish = () => done(null, { isFile: () => true, isDirectory: () => false })
      }),
      readdir: vi.fn((_path: string, done: (error: null, entries: []) => void) => { finish = () => done(null, []) }),
      rename: vi.fn((_from: string, _to: string, done: (error: null) => void) => done(null)),
      end: vi.fn(() => queueMicrotask(() => channel.emit("close"))),
      destroy: vi.fn(() => queueMicrotask(() => channel.emit("close")))
    })
    let sequence = 0
    const connections: SftpConnectionAccess = {
      acquire: vi.fn(async (request: ConnectionAcquireRequest) => ({ id: `lease-${++sequence}`, connectionId: "connection", owner: request.owner, kind: "sftp" as const })),
      release: vi.fn(async () => undefined),
      getClientForConnection: () => ({ sftp: (done: (error: null, value: SFTPWrapper) => void) => done(null, channel as unknown as SFTPWrapper) }) as unknown as Client,
      onEvent: () => () => undefined
    }
    const manager = new SftpManager(connections)
    await manager.open("workspace", "host-a", owner)
    let uploadSelectionId = ""
    if (operation === "upload") {
      const directory = await mkdtemp(join(tmpdir(), "rocker-stale-upload-"))
      directories.push(directory)
      const path = join(directory, "source.txt")
      await writeFile(path, "payload")
      uploadSelectionId = (await manager.selectUpload("workspace", "/", path, owner)).selectionId
    }
    const request = operation === "move"
      ? manager.move("workspace", "/source", "/destination", "file", owner)
      : operation === "rename"
        ? manager.rename("workspace", "/source", "/destination", owner)
        : operation === "download"
          ? manager.selectDownload("workspace", "/source", join(tmpdir(), "target"), owner)
          : operation === "upload"
            ? manager.upload(uploadSelectionId, false, owner)
            : manager.list("workspace", "/", owner)
    const result = request.then(() => undefined, (error: unknown) => error)
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
    await manager.close("workspace", owner)
    await manager.open("workspace", "host-a", owner)
    finish()
    expect(await result).toMatchObject({ message: "SFTP workspace was closed" })
    expect(channel.rename).not.toHaveBeenCalled()
    expect(manager.resourceSnapshot()).toMatchObject({ workspaces: 1, selections: 0, transfers: 0 })
    await manager.releaseOwner(owner)
  })

  it("cancels a pending workspace connection when its owner is released", async () => {
    const connections: SftpConnectionAccess = {
      acquire: vi.fn((request: ConnectionAcquireRequest) => new Promise<ConnectionLease>((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
      })),
      release: vi.fn(async () => undefined),
      getClientForConnection: vi.fn(),
      onEvent: () => () => undefined
    }
    const manager = new SftpManager(connections)
    const opening = manager.open("pending", "host-a", owner)
    const rejected = expect(opening).rejects.toThrow("cancelled")
    await manager.releaseOwner(owner)
    await rejected
    expect(vi.mocked(connections.acquire).mock.calls[0][0].signal?.aborted).toBe(true)
    expect(manager.resourceSnapshot().workspaces).toBe(0)
    vi.mocked(connections.acquire).mockResolvedValueOnce({ id: "new-lease", connectionId: "new-connection", owner, kind: "sftp" })
    await expect(manager.open("pending", "host-a", owner)).resolves.toMatchObject({ connectionId: "new-connection" })
    await manager.releaseOwner(owner)
    expect(connections.release).toHaveBeenCalledWith("new-lease")
  })

  it("releases a workspace lease arriving after close without affecting another owner", async () => {
    const other = { webContentsId: 2, rendererGeneration: 1 }
    let finish!: (lease: Awaited<ReturnType<SftpConnectionAccess["acquire"]>>) => void
    const connections: SftpConnectionAccess = {
      acquire: vi.fn((request: ConnectionAcquireRequest) => request.owner.webContentsId === owner.webContentsId
        ? new Promise<ConnectionLease>((resolve) => { finish = resolve })
        : Promise.resolve({ id: "other-lease", connectionId: "other-connection", owner: other, kind: "sftp" as const })),
      release: vi.fn(async () => undefined),
      getClientForConnection: vi.fn(),
      onEvent: () => () => undefined
    }
    const manager = new SftpManager(connections)
    await manager.open("other", "host-a", other)
    const opening = manager.open("pending", "host-a", owner)
    const rejected = expect(opening).rejects.toThrow("closed")
    const closing = manager.close("pending", owner)
    expect(vi.mocked(connections.acquire).mock.calls[1][0].signal?.aborted).toBe(true)
    finish({ id: "late-lease", connectionId: "connection", owner, kind: "sftp" })
    await Promise.all([closing, rejected])
    expect(connections.release).toHaveBeenCalledWith("late-lease")
    expect(connections.release).not.toHaveBeenCalledWith("other-lease")
    expect(manager.resourceSnapshot().workspaces).toBe(1)
    await manager.releaseOwner(other)
  })

  it("closes a channel returned after cancellation before releasing its transfer lease", async () => {
    const harness = await setup()
    await vi.waitFor(() => expect(harness.openChannel).toBeTypeOf("function"))
    let cancelled = false
    const cancelling = harness.manager.cancelTransfer(harness.taskId, owner).then(() => { cancelled = true })
    await Promise.resolve()
    expect(cancelled).toBe(false)
    harness.openChannel!()
    await vi.waitFor(() => expect(harness.channel.end).toHaveBeenCalled())
    expect(harness.channel.fastPut).not.toHaveBeenCalled()
    expect(harness.connections.release).not.toHaveBeenCalledWith("lease-2")
    harness.channel.emit("close")
    await cancelling
    expect(harness.connections.release).toHaveBeenCalledWith("lease-2")
    expect(harness.connections.release).not.toHaveBeenCalledWith("lease-1")
    await harness.manager.releaseOwner(owner)
    expect(harness.manager.resourceSnapshot().transfers).toBe(0)
  })

  it("reports an unresponsive channel open and destroys a channel arriving after the deadline", async () => {
    const harness = await setup()
    await vi.waitFor(() => expect(harness.openChannel).toBeTypeOf("function"))
    vi.useFakeTimers()
    try {
      const cancelling = harness.manager.cancelTransfer(harness.taskId, owner)
      const result = cancelling.then(() => undefined, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(harness.connections.release).not.toHaveBeenCalledWith("lease-2")
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toMatchObject({ message: "SFTP channel open cancellation timed out" })
      expect(harness.connections.release).toHaveBeenCalledWith("lease-2")
      expect(harness.connections.release).not.toHaveBeenCalledWith("lease-1")
      harness.openChannel!()
      expect(harness.channel.destroy).toHaveBeenCalledOnce()
      expect(harness.channel.fastPut).not.toHaveBeenCalled()
      expect(() => harness.channel.emit("error", new Error("late error"))).not.toThrow()
      harness.channel.emit("close")
      expect(harness.channel.eventNames()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports a stalled channel open while still releasing its owner's workspace", async () => {
    const harness = await setup()
    await vi.waitFor(() => expect(harness.openChannel).toBeTypeOf("function"))
    vi.useFakeTimers()
    try {
      const releasing = harness.manager.releaseOwner(owner)
      const result = releasing.then(() => undefined, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await result).toMatchObject({ message: "SFTP resource cleanup failed" })
      expect(harness.connections.release).toHaveBeenCalledWith("lease-2")
      expect(harness.connections.release).toHaveBeenCalledWith("lease-1")
      expect(harness.manager.resourceSnapshot()).toMatchObject({ workspaces: 0, transfers: 0, activeTransfers: 0 })
      harness.openChannel!()
      expect(harness.channel.destroy).toHaveBeenCalledOnce()
      harness.channel.emit("close")
      expect(harness.channel.eventNames()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("settles a transfer whose callback never returns and suppresses late progress", async () => {
    const harness = await setup()
    await vi.waitFor(() => expect(harness.openChannel).toBeTypeOf("function"))
    harness.openChannel!()
    await vi.waitFor(() => expect(harness.channel.fastPut).toHaveBeenCalledOnce())
    const cancelling = harness.manager.cancelTransfer(harness.taskId, owner)
    expect(harness.channel.destroy).toHaveBeenCalled()
    harness.channel.emit("close")
    await cancelling
    const before = harness.manager.listTransfers(owner)
    harness.progress?.(1, 1, 1)
    harness.complete?.(null)
    expect(harness.manager.listTransfers(owner)).toEqual(before)
    expect(before[0].status).toBe("cancelled")
    expect(harness.connections.release).toHaveBeenCalledWith("lease-2")
    expect(harness.connections.release).not.toHaveBeenCalledWith("lease-1")
    await harness.manager.releaseOwner(owner)
  })

  it("releases remaining workspaces when a transfer channel fails to close", async () => {
    const harness = await setup()
    const other = { webContentsId: 2, rendererGeneration: 1 }
    await harness.manager.open("sibling", "host-a", owner)
    await harness.manager.open("other", "host-a", other)
    await vi.waitFor(() => expect(harness.openChannel).toBeTypeOf("function"))
    harness.openChannel!()
    await vi.waitFor(() => expect(harness.channel.fastPut).toHaveBeenCalledOnce())

    vi.useFakeTimers()
    try {
      const release = harness.manager.releaseOwner(owner)
      const failure = expect(release).rejects.toThrow("SFTP resource cleanup failed")
      await vi.advanceTimersByTimeAsync(5_000)
      await failure
      expect(harness.connections.release).toHaveBeenCalledWith("lease-2")
      expect(harness.connections.release).toHaveBeenCalledWith("lease-1")
      expect(harness.connections.release).toHaveBeenCalledWith("lease-3")
      expect(harness.connections.release).not.toHaveBeenCalledWith("lease-4")
      expect(harness.manager.resourceSnapshot().workspaces).toBe(1)
      expect(harness.manager.resourceSnapshot().transfers).toBe(0)
    } finally {
      harness.channel.emit("close")
      vi.useRealTimers()
      await harness.manager.releaseOwner(other)
    }
  })
})

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "rocker-sftp-cancel-"))
  directories.push(directory)
  const path = join(directory, "source.txt")
  await writeFile(path, "x")
  let nextLease = 0
  const harness: {
    openChannel?: () => void
    progress?: (total: number, chunk: number, size: number) => void
    complete?: (error: Error | null) => void
  } = {}
  const channel = Object.assign(new EventEmitter(), {
    end: vi.fn(), destroy: vi.fn(),
    lstat: (_path: string, done: (error: Error) => void) => done(Object.assign(new Error("missing"), { code: 2 })),
    open: (_path: string, _flags: string, _mode: number, done: (error: null, handle: Buffer) => void) => done(null, Buffer.from("handle")),
    close: (_handle: Buffer, done: () => void) => done(),
    fastPut: vi.fn((_local: string, _remote: string, options: { step: (total: number, chunk: number, size: number) => void }, done: (error: Error | null) => void) => {
      harness.progress = options.step
      harness.complete = done
    })
  })
  const client = { sftp: (done: (error: Error | null, channel: SFTPWrapper) => void) => {
    if (harness.openChannel) {
      const cleanup = Object.assign(new EventEmitter(), {
        unlink: (_path: string, complete: () => void) => complete(),
        destroy: () => cleanup.emit("close")
      })
      return done(null, cleanup as unknown as SFTPWrapper)
    }
    harness.openChannel = () => done(null, channel as unknown as SFTPWrapper)
  } } as unknown as Client
  const connections: SftpConnectionAccess = {
    acquire: vi.fn(async (request: ConnectionAcquireRequest) => ({ id: `lease-${++nextLease}`, hostId: "host-a", connectionId: "transport", owner: request.owner, kind: "sftp" as const })),
    release: vi.fn(async () => undefined),
    getClientForConnection: () => client,
    onEvent: () => () => undefined
  }
  const manager = new SftpManager(connections)
  await manager.open("workspace", "host-a", owner)
  const selection = await manager.selectUpload("workspace", "/", path, owner)
  const started = await manager.upload(selection.selectionId, true, owner)
  if (started.kind !== "started") throw new Error("Expected upload task")
  return Object.assign(harness, { channel, connections, manager, taskId: started.task.id })
}
