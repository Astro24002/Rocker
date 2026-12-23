import { EventEmitter, once } from "node:events"
import { connect, createServer, type Socket } from "node:net"
import { PassThrough } from "node:stream"
import type { Client, ClientChannel, ConnectConfig, HostFingerprintVerifier } from "ssh2"
import { describe, expect, it, vi } from "vitest"
import {
  SshConnectionManager,
  ConnectionFailureError,
  type ConnectionAcquireRequest,
  type ConnectionCommandExecutor,
  type ConnectionEvent,
  type ConnectionLease
} from "../ssh/connection-manager"
import {
  ForwardingManager,
  type ForwardingEvent,
  type ForwardingConnectionAccess,
  type LocalListener,
  type LocalListenerFactory
} from "./forwarding-manager"
import type { ForwardingSpec } from "./types"
import type { ForwardingInfo } from "./types"
import type { ForwardingProfile } from "../storage/types"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"

const connectionId = "connection-a"
const owner: RuntimeOwner = { webContentsId: 7, rendererGeneration: 1 }
const otherOwner: RuntimeOwner = { webContentsId: 8, rendererGeneration: 1 }
const loopbackSpec: ForwardingSpec = {
  localAddress: "127.0.0.1",
  localPort: 43123,
  remoteAddress: "127.0.0.1",
  remotePort: 3000
}

const profile: ForwardingProfile = {
  id: "profile-dashboard",
  hostId: "host-a",
  name: "Dashboard",
  localAddress: "127.0.0.1",
  localPort: 43125,
  remoteAddress: "127.0.0.1",
  remotePort: 3000,
  autoStart: false,
  createdAt: "2026-09-15T00:00:00.000Z",
  updatedAt: "2026-09-15T00:00:00.000Z"
}

describe("ForwardingManager", () => {
  it("retires 1,000 temporary forwards without enumerating or stopping their history", async () => {
    const connections = new FakeConnections()
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const sibling = await forwards.start("connection-b", loopbackSpec, otherOwner)
    const stop = vi.spyOn(forwards, "stop")
    const ids: string[] = []
    for (let i = 0; i < 1_000; i += 1) {
      const forward = await forwards.start(connectionId, loopbackSpec, owner)
      ids.push(forward.id)
      await forwards.stop(forward.id)
    }
    expect(forwards.list()).toEqual([sibling])
    expect(forwards.listForOwner(owner)).toEqual([])
    expect(forwards.get(ids[0])).toBeUndefined()
    expect(forwards.get(ids[999])?.status).toBe("stopped")
    expect(forwards.resultCounts()).toEqual({ saved: 0, temporary: 64 })
    stop.mockClear()
    await forwards.releaseOwner(owner)
    expect(stop).not.toHaveBeenCalled()
    expect(connections.activeLeaseCount()).toBe(1)
    await forwards.stop(sibling.id)
    expect(forwards.resourceSnapshot()).toEqual({ forwards: 0, listeners: 0, activationTasks: 0 })
  })

  it("keeps one detached saved profile result across restarts and forgets it on removal", async () => {
    const connections = new FakeConnections()
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const first = await forwards.createProfileRuntime(profile, connectionId, owner)
    await forwards.stop(first.id)
    const stop = vi.spyOn(forwards, "stop")
    await forwards.releaseOwner(owner)
    expect(stop).not.toHaveBeenCalled()
    const restarted = await forwards.createProfileRuntime({ ...profile, remotePort: 5000 }, "connection-b", otherOwner)
    expect(restarted).toMatchObject({ id: first.id, remotePort: 5000, status: "forwarding" })
    expect(forwards.list()).toEqual([restarted])
    await forwards.stop(restarted.id)
    expect(forwards.list()).toEqual([{ ...restarted, status: "stopped" }])
    expect(forwards.resultCounts()).toEqual({ saved: 1, temporary: 0 })
    expect(connections.activeLeaseCount()).toBe(0)
    forwards.forgetProfileResult(profile.id)
    expect(forwards.get(first.id)).toBeUndefined()
    expect(forwards.list()).toEqual([])
  })

  it("bounds failed temporary starts after cleanup without hiding a recent error", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory({ listenError: Object.assign(new Error("in use"), { code: "EADDRINUSE" }) })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    for (let i = 0; i < 100; i += 1) {
      await expect(forwards.start(connectionId, loopbackSpec, owner)).rejects.toThrow("LOCAL_PORT_IN_USE")
    }
    expect(forwards.list().length).toBeLessThanOrEqual(64)
    expect(forwards.list().at(-1)).toMatchObject({ status: "error", error: "LOCAL_PORT_IN_USE" })
    expect(connections.activeLeaseCount()).toBe(0)
    expect(forwards.resourceSnapshot().forwards).toBe(0)
    await forwards.releaseOwner(owner)
    expect(forwards.list()).toEqual([])
  })

  it("does not let direct requests claim a saved profile or retain arbitrary fields", async () => {
    const connections = new FakeConnections()
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const extra = { ...loopbackSpec, profileId: profile.id, hostId: profile.hostId, metadata: "extra" }
    const direct = await forwards.start(connectionId, extra, owner)
    expect(direct).not.toHaveProperty("profileId")
    expect(direct).not.toHaveProperty("metadata")
    await forwards.stopProfile(profile.id)
    expect(forwards.get(direct.id)?.status).toBe("forwarding")
    await forwards.stop(direct.id)
    expect(forwards.list()).toEqual([])
  })

  it("keeps a failed cleanup live while newer direct results are evicted", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const failed = await forwards.start(connectionId, loopbackSpec, owner)
    listeners.created[0].failNextClose(new Error("close failed"))
    await expect(forwards.stop(failed.id)).rejects.toThrow("LOCAL_LISTENER_CLOSE_FAILED")
    for (let i = 0; i < 80; i += 1) {
      const forward = await forwards.start("other", loopbackSpec, otherOwner)
      await forwards.stop(forward.id)
    }
    expect(forwards.ownerForForwarding(failed.id)).toEqual(owner)
    expect(forwards.resourceSnapshot()).toMatchObject({ forwards: 1, listeners: 1 })
    await forwards.stop(failed.id)
    expect(connections.activeLeaseCount()).toBe(0)
    expect(forwards.resourceSnapshot().forwards).toBe(0)
  })

  it.each(["owner", "webContents"] as const)("cancels a pending profile start on %s release", async (scope) => {
    const connections = new FakeConnections()
    let signal: AbortSignal | undefined
    connections.acquire = vi.fn((request) => new Promise<ConnectionLease>((_resolve, reject) => {
      signal = request.signal
      request.signal?.addEventListener("abort", () => reject(new ConnectionFailureError("cancelled", "cancelled")), { once: true })
    }))
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const starting = forwards.startProfile(profile, owner)
    const result = starting.then(() => undefined, (error: unknown) => error)
    const releasing = scope === "owner" ? forwards.releaseOwner(owner) : forwards.releaseWebContents(owner.webContentsId)
    expect(signal?.aborted).toBe(true)
    await releasing
    expect(await result).toBeInstanceOf(Error)
    expect(listeners.created).toHaveLength(0)
    expect(forwards.resourceSnapshot()).toMatchObject({ forwards: 0, listeners: 0 })
  })

  it("releases a profile lease arriving after its window closes", async () => {
    const connections = new FakeConnections()
    let finish!: (lease: ConnectionLease) => void
    let signal: AbortSignal | undefined
    connections.acquire = vi.fn((request) => {
      signal = request.signal
      return new Promise<ConnectionLease>((resolve) => { finish = resolve })
    })
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const starting = forwards.startProfile(profile, owner)
    const result = starting.then(() => undefined, (error: unknown) => error)
    const releasing = forwards.releaseOwner(owner)
    expect(signal?.aborted).toBe(true)
    const lease: ConnectionLease = { id: "late-profile", connectionId, owner, kind: "forward" }
    connections.addLease(lease)
    finish(lease)
    await releasing
    expect(await result).toMatchObject({ message: "Port forwarding start was cancelled" })
    expect(connections.activeLeaseCount()).toBe(0)
    expect(listeners.created).toHaveLength(0)
  })

  it("cancels a pending start when its saved profile is removed", async () => {
    const connections = new FakeConnections()
    let finish!: (lease: ConnectionLease) => void
    let signal: AbortSignal | undefined
    connections.acquire = vi.fn((request) => {
      signal = request.signal
      return new Promise<ConnectionLease>((resolve) => { finish = resolve })
    })
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const starting = forwards.startProfile(profile, owner)
    const result = starting.then(() => undefined, (error: unknown) => error)
    const stopping = forwards.stopProfile(profile.id)
    expect(signal?.aborted).toBe(true)
    const lease: ConnectionLease = { id: "late-profile", connectionId, owner, kind: "forward" }
    connections.addLease(lease)
    finish(lease)
    await stopping
    expect(await result).toMatchObject({ message: "Port forwarding start was cancelled" })
    expect(connections.activeLeaseCount()).toBe(0)
    expect(listeners.created).toHaveLength(0)
  })

  it("settles profile removal after a pending listener closes without waiting for its listen callback", async () => {
    const connections = new FakeConnections()
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: "profile-lease", connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    const listeners = createListenerFactory({ deferListen: true })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const starting = forwards.startProfile(profile, owner)
    const startResult = starting.then(() => undefined, (error: unknown) => error)
    await waitFor(() => listeners.created.length === 1)
    const stopping = forwards.stopProfile(profile.id)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        stopping,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("profile stop timed out")), 1_000) })
      ])
      expect(await startResult).toMatchObject({ message: "Port forwarding start was cancelled" })
      expect(listeners.created[0].closed).toBe(true)
      expect(connections.activeLeaseCount()).toBe(0)
      listeners.created[0].finishListen()
      await flush()
      expect(forwards.list()[0].status).toBe("stopped")
      expect(forwards.resourceSnapshot()).toMatchObject({ listeners: 0, forwards: 0 })
    } finally {
      if (timer) clearTimeout(timer)
      listeners.created[0].finishListen()
      await stopping.catch(() => undefined)
    }
  }, 10_000)

  it("reports listener close failure and permits a later stop retry", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    listeners.created[0].failNextClose(new Error("native close failed"))

    await expect(forwards.stop(forward.id)).rejects.toThrow("LOCAL_LISTENER_CLOSE_FAILED")
    expect(forwards.get(forward.id)).toMatchObject({ status: "error", error: "LOCAL_LISTENER_CLOSE_FAILED" })
    expect(connections.activeLeaseCount()).toBe(1)
    await forwards.stop(forward.id)
    expect(forwards.get(forward.id)?.status).toBe("stopped")
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("keeps a failed lease release retryable without reporting the forward stopped", async () => {
    const connections = new FakeConnections()
    vi.spyOn(connections, "release").mockRejectedValueOnce(new Error("release failed"))
    const events: ForwardingEvent[] = []
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create, onEvent: (event) => events.push(event) })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)

    await expect(forwards.stop(forward.id)).rejects.toThrow("FORWARDING_LEASE_RELEASE_FAILED")
    expect(forwards.get(forward.id)).toMatchObject({ status: "error", error: "FORWARDING_LEASE_RELEASE_FAILED" })
    expect(events.some((event) => event.kind === "stopped")).toBe(false)
    expect(connections.activeLeaseCount()).toBe(1)
    expect(forwards.resourceSnapshot().forwards).toBe(1)

    await forwards.stop(forward.id)
    expect(forwards.get(forward.id)?.status).toBe("stopped")
    expect(events.filter((event) => event.kind === "stopped")).toHaveLength(1)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("waits for the shared lease release before concurrent stops report completion", async () => {
    const connections = new FakeConnections()
    const originalRelease = connections.release.bind(connections)
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const release = vi.spyOn(connections, "release").mockImplementation(async (id) => {
      await gate
      await originalRelease(id)
    })
    const events: ForwardingEvent[] = []
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create, onEvent: (event) => events.push(event) })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    const first = forwards.stop(forward.id)
    const second = forwards.stop(forward.id)
    try {
      await waitFor(() => release.mock.calls.length === 1)
      expect(forwards.get(forward.id)?.status).toBe("stopping")
      expect(events.some((event) => event.kind === "stopped")).toBe(false)
    } finally {
      finish()
      await Promise.all([first, second])
    }
    expect(release).toHaveBeenCalledOnce()
    expect(forwards.get(forward.id)?.status).toBe("stopped")
  })

  it("cleans a failed profile lease before restarting and prevents another window adopting it", async () => {
    const connections = new FakeConnections()
    let leaseNumber = 0
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: `profile-${++leaseNumber}`, connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const forward = await forwards.startProfile(profile, owner)
    vi.spyOn(connections, "release").mockRejectedValueOnce(new Error("release failed"))
    await expect(forwards.stop(forward.id)).rejects.toThrow("FORWARDING_LEASE_RELEASE_FAILED")
    await expect(forwards.startProfile(profile, otherOwner)).rejects.toThrow("owned by another window")
    expect(connections.acquire).toHaveBeenCalledTimes(1)

    const restarted = await forwards.startProfile(profile, owner)
    expect(restarted).toMatchObject({ id: forward.id, status: "forwarding" })
    expect(connections.acquire).toHaveBeenCalledTimes(2)
    expect(connections.activeLeaseCount()).toBe(1)
    await forwards.stop(restarted.id)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("retains a failed lease when cleanup after connection failure also fails", async () => {
    const connections = new FakeConnections()
    vi.spyOn(connections, "release").mockRejectedValueOnce(new Error("release failed"))
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    connections.emit({ kind: "failed", connectionId, owner, reason: "network" })
    await waitFor(() => forwards.get(forward.id)?.error === "FORWARDING_LEASE_RELEASE_FAILED")
    expect(connections.activeLeaseCount()).toBe(1)
    await forwards.stop(forward.id)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("shares lease cleanup between connection failure and a concurrent stop", async () => {
    const connections = new FakeConnections()
    const originalRelease = connections.release.bind(connections)
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const release = vi.spyOn(connections, "release").mockImplementation(async (id) => {
      await gate
      await originalRelease(id)
    })
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    connections.emit({ kind: "failed", connectionId, owner, reason: "network" })
    await waitFor(() => release.mock.calls.length === 1)
    const stopping = forwards.stop(forward.id)
    try {
      await flush()
      expect(release).toHaveBeenCalledOnce()
      expect(forwards.get(forward.id)?.status).toBe("stopping")
    } finally {
      finish()
      await stopping
    }
    expect(connections.activeLeaseCount()).toBe(0)
    expect(forwards.get(forward.id)?.status).toBe("stopped")
  })

  it("reports a failed pending listener close and permits retry after the late callback", async () => {
    const connections = new FakeConnections()
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: "profile-lease", connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    const listeners = createListenerFactory({ deferListen: true })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const starting = forwards.startProfile(profile, owner)
    const startResult = starting.then(() => undefined, (error: unknown) => error)
    await waitFor(() => listeners.created.length === 1)
    listeners.created[0].failNextClose(new Error("native close failed"))
    await expect(forwards.stopProfile(profile.id)).rejects.toThrow("Port forwarding cleanup failed")
    expect(await startResult).toBeInstanceOf(Error)
    expect(forwards.list()[0]).toMatchObject({ status: "error", error: "LOCAL_LISTENER_CLOSE_FAILED" })
    expect(connections.activeLeaseCount()).toBe(1)
    listeners.created[0].finishListen()
    await flush()
    await forwards.stopProfile(profile.id)
    expect(forwards.list()[0].status).toBe("stopped")
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("does not report a direct forward as started after its owner closes", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory({ deferListen: true })
    const events: ForwardingEvent[] = []
    const forwards = new ForwardingManager(connections, { createListener: listeners.create, onEvent: (event) => events.push(event) })
    const starting = forwards.start(connectionId, loopbackSpec, owner)
    const result = starting.then(() => undefined, (error: unknown) => error)
    await waitFor(() => listeners.created.length === 1)
    await forwards.releaseOwner(owner)
    expect(await result).toMatchObject({ message: "Port forwarding start was cancelled" })
    listeners.created[0].finishListen()
    await flush()
    expect(events.some((event) => event.kind === "started")).toBe(false)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("does not reactivate after listener close fails during transport loss", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    listeners.created[0].failNextClose(new Error("native close failed"))
    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })
    await waitFor(() => forwards.get(forward.id)?.error === "LOCAL_LISTENER_CLOSE_FAILED")

    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    await flush()
    expect(listeners.created).toHaveLength(1)
    expect(forwards.get(forward.id)?.status).toBe("error")
    expect(connections.activeLeaseCount()).toBe(1)
    await forwards.stop(forward.id)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("closes a real listener even when its listen callback is delivered late", async () => {
    const connections = new FakeConnections()
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: "profile-lease", connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    let finishListen!: () => void
    const server = createServer()
    const forwards = new ForwardingManager(connections, {
      createListener: (onConnection) => {
        server.on("connection", onConnection)
        return {
          once: (event, listener) => { server.once(event, listener) },
          listen: (_port, host, callback) => { server.listen(0, host, () => { finishListen = callback }) },
          close: (callback) => { server.close(callback) },
          address: () => server.address()
        }
      }
    })
    const starting = forwards.startProfile(profile, owner)
    const startResult = starting.then(() => undefined, (error: unknown) => error)
    try {
      await vi.waitFor(() => expect(finishListen).toBeTypeOf("function"))
      expect(server.listening).toBe(true)
      await forwards.stopProfile(profile.id)
      expect(await startResult).toMatchObject({ message: "Port forwarding start was cancelled" })
      expect(server.listening).toBe(false)
      finishListen()
      await flush()
      expect(server.listening).toBe(false)
      expect(connections.activeLeaseCount()).toBe(0)
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      if (finishListen) finishListen()
    }
  })

  it("reports a late profile lease release failure during owner cleanup", async () => {
    const connections = new FakeConnections()
    let finish!: (lease: ConnectionLease) => void
    connections.acquire = vi.fn(() => new Promise<ConnectionLease>((resolve) => { finish = resolve }))
    vi.spyOn(connections, "release").mockRejectedValueOnce(new Error("lease release failed"))
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const starting = forwards.startProfile(profile, owner)
    const startResult = starting.then(() => undefined, (error: unknown) => error)
    const releasing = forwards.releaseOwner(owner)
    const releaseResult = releasing.then(() => undefined, (error: unknown) => error)
    finish({ id: "late-profile", connectionId, owner, kind: "forward" })
    expect(await startResult).toMatchObject({ message: "lease release failed" })
    const error = await releaseResult
    expect(error).toBeInstanceOf(AggregateError)
    expect(error).toMatchObject({ message: "Port forwarding cleanup failed", errors: [expect.objectContaining({ message: "lease release failed" })] })
  })

  it("deduplicates pending starts and prevents another window from claiming the same profile", async () => {
    const connections = new FakeConnections()
    let finish!: (lease: ConnectionLease) => void
    connections.acquire = vi.fn(() => new Promise<ConnectionLease>((resolve) => { finish = resolve }))
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const first = forwards.startProfile(profile, owner)
    const second = forwards.startProfile(profile, owner)
    const third = forwards.createProfileRuntime(profile, connectionId, owner)
    await expect(forwards.startProfile(profile, otherOwner)).rejects.toThrow("owned by another window")
    await expect(forwards.createProfileRuntime(profile, connectionId, otherOwner)).rejects.toThrow("owned by another window")
    await expect(forwards.stopProfile(profile.id, otherOwner)).rejects.toThrow("owned by another window")
    expect(connections.acquire).toHaveBeenCalledOnce()
    const lease: ConnectionLease = { id: "profile-pending", connectionId, owner, kind: "forward" }
    connections.addLease(lease)
    finish(lease)
    const [started, duplicate, retained] = await Promise.all([first, second, third])
    expect(duplicate.id).toBe(started.id)
    expect(retained.id).toBe(started.id)
    expect(listeners.created).toHaveLength(1)
    await expect(forwards.stopProfile(profile.id, otherOwner)).rejects.toThrow("owned by another window")
    expect(forwards.get(started.id)?.status).toBe("forwarding")
    await forwards.stopProfile(profile.id, owner)
  })

  it("stops a restarting profile before a delayed lease can activate it", async () => {
    const connections = new FakeConnections()
    let finish!: (lease: ConnectionLease) => void
    let pendingSignal: AbortSignal | undefined
    connections.acquire = vi.fn()
      .mockImplementationOnce(async () => {
        const lease: ConnectionLease = { id: "first", connectionId, owner, kind: "forward" }
        connections.addLease(lease)
        return lease
      })
      .mockImplementationOnce((request: ConnectionAcquireRequest) => {
        pendingSignal = request.signal
        return new Promise<ConnectionLease>((resolve) => { finish = resolve })
      })
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const first = await forwards.startProfile(profile, owner)
    await forwards.stop(first.id)
    const restarting = forwards.startProfile(profile, owner)
    const result = restarting.then(() => undefined, (error: unknown) => error)
    const stopping = forwards.stop(first.id)
    expect(pendingSignal?.aborted).toBe(true)
    const late: ConnectionLease = { id: "late", connectionId, owner, kind: "forward" }
    connections.addLease(late)
    finish(late)
    await stopping
    expect(await result).toMatchObject({ message: "Port forwarding start was cancelled" })
    expect(listeners.created).toHaveLength(1)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("does not cancel another window adopting a stopped profile", async () => {
    const connections = new FakeConnections()
    let finish!: (lease: ConnectionLease) => void
    let pendingSignal: AbortSignal | undefined
    connections.acquire = vi.fn()
      .mockImplementationOnce(async () => {
        const lease: ConnectionLease = { id: "first", connectionId, owner, kind: "forward" }
        connections.addLease(lease)
        return lease
      })
      .mockImplementationOnce((request: ConnectionAcquireRequest) => {
        pendingSignal = request.signal
        return new Promise<ConnectionLease>((resolve) => { finish = resolve })
      })
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const first = await forwards.startProfile(profile, owner)
    await forwards.stop(first.id)
    const adopting = forwards.startProfile(profile, otherOwner)
    await forwards.releaseOwner(owner)
    expect(pendingSignal?.aborted).toBe(false)
    const next: ConnectionLease = { id: "next", connectionId, owner: otherOwner, kind: "forward" }
    connections.addLease(next)
    finish(next)
    const started = await adopting
    expect(started.status).toBe("forwarding")
    expect(forwards.ownerForForwarding(started.id)).toEqual(otherOwner)
    await forwards.releaseOwner(otherOwner)
  })

  it("stops a forward with an active client without interrupting a sibling forward", async () => {
    const connections = new FakeConnections()
    vi.spyOn(connections, "getClientForConnection").mockReturnValue({
      forwardOut: (_src: string, _port: number, _dst: string, _remotePort: number, callback: (error: undefined, channel: ClientChannel) => void) => {
        callback(undefined, new PassThrough() as unknown as ClientChannel)
      }
    } as unknown as Client)
    const forwards = new ForwardingManager(connections)
    const first = await forwards.start(connectionId, { ...loopbackSpec, localPort: 0 }, owner)
    const second = await forwards.start(connectionId, { ...loopbackSpec, localPort: 0 }, owner)
    const firstSocket = connect(first.localPort, "127.0.0.1")
    const secondSocket = connect(second.localPort, "127.0.0.1")
    firstSocket.on("error", () => undefined)
    secondSocket.on("error", () => undefined)
    let stopping: Promise<void> | undefined
    try {
      await Promise.all([once(firstSocket, "connect"), once(secondSocket, "connect")])
      const firstResponse = once(firstSocket, "data")
      const secondResponse = once(secondSocket, "data")
      firstSocket.write("first")
      secondSocket.write("second")
      expect((await firstResponse)[0].toString()).toBe("first")
      expect((await secondResponse)[0].toString()).toBe("second")
      const firstClosed = once(firstSocket, "close")
      stopping = forwards.stop(first.id)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          stopping,
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("forward stop timed out")), 1_000) })
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      await firstClosed
      expect(forwards.get(first.id)?.status).toBe("stopped")
      expect(forwards.get(second.id)?.status).toBe("forwarding")
      expect(connections.activeLeaseCount()).toBe(1)
      const stillWorks = once(secondSocket, "data")
      secondSocket.write("still running")
      expect((await stillWorks)[0].toString()).toBe("still running")
    } finally {
      firstSocket.destroy()
      secondSocket.destroy()
      await stopping?.catch(() => undefined)
      await forwards.stop(second.id)
    }
  }, 10_000)

  it("destroys a channel that arrives after its forward is stopped", async () => {
    const connections = new FakeConnections()
    let finish!: (error: undefined, channel: ClientChannel) => void
    vi.spyOn(connections, "getClientForConnection").mockReturnValue({
      forwardOut: (_src: string, _port: number, _dst: string, _remotePort: number, callback: typeof finish) => { finish = callback }
    } as unknown as Client)
    const forwards = new ForwardingManager(connections)
    const forward = await forwards.start(connectionId, { ...loopbackSpec, localPort: 0 }, owner)
    const socket = connect(forward.localPort, "127.0.0.1")
    socket.on("error", () => undefined)
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
      await forwards.stop(forward.id)
      const channel = new PassThrough()
      finish(undefined, channel as unknown as ClientChannel)
      expect(channel.destroyed).toBe(true)
      expect(connections.activeLeaseCount()).toBe(0)
    } finally {
      socket.destroy()
      await forwards.stop(forward.id)
    }
  })

  it("keeps the same forward available when the remote service recovers", async () => {
    const connections = new FakeConnections()
    const remote = new PassThrough()
    const restored = new PassThrough()
    const forwardOut = vi.fn()
      .mockImplementationOnce(() => { throw new Error("Not connected") })
      .mockImplementationOnce((_src: string, _port: number, _dst: string, _remotePort: number, callback: (error: Error, channel?: ClientChannel) => void) => {
        callback(new Error("(SSH) Channel open failure: Connection refused"))
      })
      .mockImplementationOnce((_src: string, _port: number, _dst: string, _remotePort: number, callback: (error: undefined, channel: ClientChannel) => void) => {
        callback(undefined, remote as unknown as ClientChannel)
      })
      .mockImplementationOnce((_src: string, _port: number, _dst: string, _remotePort: number, callback: (error: undefined, channel: ClientChannel) => void) => {
        callback(undefined, restored as unknown as ClientChannel)
      })
    vi.spyOn(connections, "getClientForConnection").mockReturnValue({ forwardOut } as unknown as Client)
    const forwards = new ForwardingManager(connections)
    const forward = await forwards.start(connectionId, { ...loopbackSpec, localPort: 0 }, owner)

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const socket = connect(forward.localPort, "127.0.0.1")
      socket.on("error", () => undefined)
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
      await waitFor(() => forwardOut.mock.calls.length === attempt + 1)
      if (attempt === 2) remote.emit("error", new Error("SSH channel lost"))
      await closed
      expect(forwards.get(forward.id)).toMatchObject({ status: "forwarding" })
    }

    const socket = connect(forward.localPort, "127.0.0.1")
    socket.on("error", () => undefined)
    const echoed = new Promise<string>((resolve) => socket.once("data", (data: Buffer) => resolve(data.toString())))
    socket.once("connect", () => socket.write("service restored"))
    expect(await echoed).toBe("service restored")
    expect(forwardOut).toHaveBeenCalledTimes(4)
    expect(forwards.get(forward.id)).toMatchObject({ localPort: forward.localPort, status: "forwarding" })
    socket.destroy()
    await forwards.stop(forward.id)
    expect(connections.activeLeaseCount()).toBe(0)
  })

  it("returns count-only resources and returns to baseline after stopping a forward", async () => {
    const connections = new FakeConnections()
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })

    expect(forwards.resourceSnapshot()).toEqual({ forwards: 0, listeners: 0, activationTasks: 0 })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    expect(forwards.resourceSnapshot()).toMatchObject({ forwards: 1, listeners: 1 })

    await forwards.stop(forward.id)
    expect(forwards.resourceSnapshot()).toEqual({ forwards: 0, listeners: 0, activationTasks: 0 })
  })

  it.each(["127.0.0.1", "::1"])("keeps a %s loopback forward suspended through transport loss and restores it on ready", async (localAddress) => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })

    const forward = await forwards.start(connectionId, { ...loopbackSpec, localAddress }, owner)
    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })

    expect(forwards.get(forward.id)).toMatchObject({ status: "suspended" })
    expect(forward).not.toHaveProperty("sessionId")
    expect(connections.activeLeaseCount()).toBe(1)

    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    await waitFor(() => forwards.get(forward.id)?.status === "forwarding")

    expect(listeners.created).toHaveLength(2)
    expect(listeners.created[0].closed).toBe(true)
    expect(connections.activeLeaseCount()).toBe(1)
  })

  it("requires explicit resume for a non-loopback forward after transport recovery", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })

    const forward = await forwards.start(connectionId, { ...loopbackSpec, localAddress: "0.0.0.0" }, owner)
    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })
    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    await flush()

    expect(forwards.get(forward.id)).toMatchObject({ status: "suspended" })
    expect(listeners.created).toHaveLength(1)

    const resumed = await forwards.resume(forward.id)

    expect(resumed).toMatchObject({ id: forward.id, status: "forwarding" })
    expect(listeners.created).toHaveLength(2)
  })

  it("reports the owner only while a forwarding record remains active", async () => {
    const connections = new FakeConnections()
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)

    expect(forwards.ownerForForwarding(forward.id)).toEqual(owner)
    await forwards.stop(forward.id)
    expect(forwards.ownerForForwarding(forward.id)).toBeUndefined()
  })

  it("releases only the matching runtime owner before broad webContents cleanup", async () => {
    const connections = new FakeConnections()
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })
    const ownerV1: RuntimeOwner = { webContentsId: 7, rendererGeneration: 1 }
    const ownerV2: RuntimeOwner = { webContentsId: 7, rendererGeneration: 2 }
    const forward = await forwards.start(connectionId, loopbackSpec, ownerV2)

    expect(forwards.ownerForForwarding(forward.id)).toEqual(ownerV2)
    await forwards.releaseOwner(ownerV1)
    expect(forwards.ownerForForwarding(forward.id)).toEqual(ownerV2)
    await forwards.releaseWebContents(7)
    expect(forwards.ownerForForwarding(forward.id)).toBeUndefined()
  })

  it("emits bounded lifecycle events for diagnostics", async () => {
    const connections = new FakeConnections()
    const events: ForwardingEvent[] = []
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create, onEvent: (event) => events.push(event) })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)

    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })
    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    await waitFor(() => events.some((event) => event.kind === "resumed"))
    await forwards.stop(forward.id)

    expect(events.map((event) => event.kind)).toEqual(["started", "suspended", "resumed", "stopped"])
    expect(events.every((event) => event.connectionId === connectionId && event.owner === owner)).toBe(true)
  })

  it("deduplicates concurrent manual resumes for one suspended forward", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const forward = await forwards.start(connectionId, { ...loopbackSpec, localAddress: "0.0.0.0" }, owner)
    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })

    const resumed = await Promise.all([forwards.resume(forward.id), forwards.resume(forward.id)])

    expect(resumed).toEqual([
      expect.objectContaining({ id: forward.id, status: "forwarding" }),
      expect.objectContaining({ id: forward.id, status: "forwarding" })
    ])
    expect(listeners.created).toHaveLength(2)
    expect(connections.activeLeaseCount()).toBe(1)
  })

  it("deduplicates repeated ready events for one suspended loopback forward", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)
    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })

    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    await flush()

    expect(forwards.get(forward.id)).toMatchObject({ status: "forwarding" })
    expect(listeners.created).toHaveLength(2)
    expect(connections.activeLeaseCount()).toBe(1)
  })

  it("ignores a stale listener activation after transport recovery is queued", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory({ deferListen: true })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const starting = forwards.start(connectionId, loopbackSpec, owner)

    await waitFor(() => listeners.created.length === 1)
    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })
    connections.emit({ kind: "ready", connectionId, owner, transportGeneration: 2 })
    listeners.created[0].finishListen()

    await waitFor(() => listeners.created.length === 2)
    listeners.created[1].finishListen()
    const forward = await starting
    await waitFor(() => forwards.get(forward.id)?.status === "forwarding")

    expect(listeners.created).toHaveLength(2)
    expect(listeners.created[0].closed).toBe(true)
    expect(connections.activeLeaseCount()).toBe(1)
  })

  it("closes a forward and clears its lease when the shared connection fails", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const forward = await forwards.start(connectionId, loopbackSpec, owner)

    connections.emit({ kind: "failed", connectionId, owner, reason: "network" })
    await flush()

    expect(forwards.get(forward.id)).toMatchObject({ status: "error", error: "network" })
    expect(listeners.created[0].closed).toBe(true)
    expect(connections.activeLeaseCount()).toBe(0)
    await expect(forwards.resume(forward.id)).rejects.toThrow("Port forwarding is not suspended")
  })

  it("releases its forward lease after a local port conflict", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory({ listenError: Object.assign(new Error("in use"), { code: "EADDRINUSE" }) })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })

    await expect(forwards.start(connectionId, loopbackSpec, owner)).rejects.toThrow("LOCAL_PORT_IN_USE")

    expect(forwards.list()).toMatchObject([{ status: "error", error: "LOCAL_PORT_IN_USE" }])
    expect(connections.activeLeaseCount()).toBe(0)
    expect(connections.releaseCount()).toBe(1)
    expect(listeners.created[0].closed).toBe(true)
  })

  it("releases only the closed window's forward leases", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const owned = await forwards.start(connectionId, loopbackSpec, owner)
    const other = await forwards.start("connection-b", { ...loopbackSpec, localPort: 43124 }, otherOwner)

    await forwards.releaseOwner(owner)

    expect(forwards.get(owned.id)).toMatchObject({ status: "stopped" })
    expect(forwards.get(other.id)).toMatchObject({ status: "forwarding" })
    expect(connections.activeLeaseCount()).toBe(1)
    expect(connections.releaseCount()).toBe(1)
  })

  it("keeps the shared SSH transport alive after its terminal lease closes", async () => {
    const { clientEnd, connections } = createSharedConnectionHarness()
    const listeners = createListenerFactory()
    const terminal = await connections.acquire({ hostId: "host-a", owner, kind: "terminal" })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const forward = await forwards.start(terminal.connectionId, loopbackSpec, owner)

    await connections.release(terminal.id)

    expect(forwards.get(forward.id)).toMatchObject({ status: "forwarding" })
    expect(clientEnd).not.toHaveBeenCalled()

    await forwards.stop(forward.id)

    expect(clientEnd).toHaveBeenCalledOnce()
  })

  it("starts a saved profile without a terminal and keeps it restartable after stop", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const acquired: ConnectionLease[] = []
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = {
        id: "profile-lease-" + String(acquired.length + 1),
        connectionId,
        owner,
        kind: "forward"
      }
      acquired.push(lease)
      connections.addLease(lease)
      return lease
    })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const manager = forwards as unknown as {
      startProfile(value: ForwardingProfile, nextOwner: RuntimeOwner): Promise<ForwardingInfo>
    }

    const started = await manager.startProfile(profile, owner)
    await forwards.stop(started.id)

    expect(forwards.get(started.id)).toMatchObject({
      profileId: profile.id,
      hostId: profile.hostId,
      status: "stopped"
    })

    const restarted = await manager.startProfile(profile, owner)

    expect(restarted.id).toBe(started.id)
    expect(restarted.status).toBe("forwarding")
    expect(connections.acquire).toHaveBeenCalledTimes(2)
    expect(listeners.created).toHaveLength(2)
  })

  it("emits profile identity with forwarding lifecycle events", async () => {
    const connections = new FakeConnections()
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: "profile-lease", connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    const events: ForwardingEvent[] = []
    const forwards = new ForwardingManager(connections, {
      createListener: createListenerFactory().create,
      onEvent: (event) => events.push(event)
    })
    const manager = forwards as unknown as {
      startProfile(value: ForwardingProfile, nextOwner: RuntimeOwner): Promise<ForwardingInfo>
    }

    const started = await manager.startProfile(profile, owner)
    await forwards.stop(started.id)

    expect(events.every((event) => event.profileId === profile.id && event.hostId === profile.hostId)).toBe(true)
  })

  it("resumes a suspended saved profile without acquiring a second lease", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    const acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: "profile-lease", connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    connections.acquire = acquire
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    const manager = forwards as unknown as {
      startProfile(value: ForwardingProfile, nextOwner: RuntimeOwner): Promise<ForwardingInfo>
    }
    const started = await manager.startProfile(profile, owner)

    connections.emit({ kind: "lost", connectionId, owner, reason: "network" })
    const resumed = await manager.startProfile(profile, owner)

    expect(resumed.id).toBe(started.id)
    expect(resumed.status).toBe("forwarding")
    expect(acquire).toHaveBeenCalledOnce()
    expect(listeners.created).toHaveLength(2)
  })

  it("rejects profile runtime replacement from another owner", async () => {
    const connections = new FakeConnections()
    const listeners = createListenerFactory()
    connections.acquire = vi.fn(async () => {
      const lease: ConnectionLease = { id: "profile-lease", connectionId, owner, kind: "forward" }
      connections.addLease(lease)
      return lease
    })
    const forwards = new ForwardingManager(connections, { createListener: listeners.create })
    await forwards.startProfile(profile, owner)

    await expect(forwards.createProfileRuntime(profile, connectionId, otherOwner)).rejects.toThrow("Port forwarding is owned by another window")
    expect(listeners.created).toHaveLength(1)
  })

  it("rejects an invalid saved profile before acquiring a transport", async () => {
    const connections = new FakeConnections()
    const acquire = vi.fn(async () => {
      throw new Error("should not acquire")
    })
    connections.acquire = acquire
    const forwards = new ForwardingManager(connections, { createListener: createListenerFactory().create })

    await expect(forwards.startProfile({ ...profile, localPort: 0 }, owner)).rejects.toThrow("Forwarding profile is invalid")
    expect(acquire).not.toHaveBeenCalled()
  })
})

class FakeConnections implements ForwardingConnectionAccess {
  private readonly listeners = new Set<(event: ConnectionEvent) => void>()
  private readonly leases = new Map<string, ConnectionLease>()
  private readonly connectionOwners = new Map<string, RuntimeOwner>()
  private nextLease = 1
  private releases = 0
  public acquire?: ForwardingConnectionAccess["acquire"]

  public retain(connectionId: string, owner: RuntimeOwner, kind: "forward"): ConnectionLease {
    const existingOwner = this.connectionOwners.get(connectionId)
    if (existingOwner !== undefined && !sameRuntimeOwner(existingOwner, owner)) throw new Error("SSH connection is not owned by this window")
    this.connectionOwners.set(connectionId, owner)
    const lease: ConnectionLease = {
      id: `lease-${this.nextLease++}`,
      connectionId,
      owner,
      kind
    }
    this.leases.set(lease.id, lease)
    return lease
  }

  public async release(leaseId: string): Promise<void> {
    if (this.leases.delete(leaseId)) this.releases += 1
  }

  public addLease(lease: ConnectionLease): void {
    this.leases.set(lease.id, lease)
  }

  public async releaseOwner(owner: RuntimeOwner): Promise<void> {
    for (const lease of [...this.leases.values()]) {
      if (sameRuntimeOwner(lease.owner, owner)) this.leases.delete(lease.id)
    }
  }

  public async releaseWebContents(webContentsId: number): Promise<void> {
    for (const lease of [...this.leases.values()]) {
      if (lease.owner.webContentsId === webContentsId) this.leases.delete(lease.id)
    }
  }

  public async execOnConnection(_connectionId: string, _command: string): Promise<string> {
    return ""
  }

  public getClientForConnection(_connectionId: string): ReturnType<ConnectionCommandExecutor["getClientForConnection"]> {
    throw new Error("A client is only needed when a local socket connects")
  }

  public onEvent(listener: (event: ConnectionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  public emit(event: ConnectionEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  public activeLeaseCount(): number {
    return this.leases.size
  }

  public releaseCount(): number {
    return this.releases
  }
}

interface ListenerFactoryOptions {
  listenError?: NodeJS.ErrnoException
  deferListen?: boolean
}

function createListenerFactory(options: ListenerFactoryOptions = {}) {
  const created: FakeListener[] = []
  const create: LocalListenerFactory = (_onConnection) => {
    const listener = new FakeListener(43123 + created.length, options.listenError, options.deferListen)
    created.push(listener)
    return listener
  }
  return { create, created }
}

class FakeListener implements LocalListener {
  private readonly emitter = new EventEmitter()
  private listenCallback?: () => void
  public closed = false
  private closeError?: Error

  public constructor(
    private readonly port: number,
    private readonly listenError?: NodeJS.ErrnoException,
    private readonly deferListen = false
  ) {}

  public once(event: "error", listener: (error: NodeJS.ErrnoException) => void): void {
    this.emitter.once(event, listener)
  }

  public listen(_port: number, _host: string, callback: () => void): void {
    if (this.deferListen) {
      this.listenCallback = callback
      return
    }
    queueMicrotask(() => {
      if (this.listenError) {
        this.emitter.emit("error", this.listenError)
        return
      }
      callback()
    })
  }

  public finishListen(): void {
    this.listenCallback?.()
    this.listenCallback = undefined
  }

  public close(callback: (error?: Error) => void): void {
    if (this.closeError) {
      const error = this.closeError
      this.closeError = undefined
      queueMicrotask(() => callback(error))
      return
    }
    if (this.closed) {
      queueMicrotask(() => callback(Object.assign(new Error("not running"), { code: "ERR_SERVER_NOT_RUNNING" })))
      return
    }
    this.closed = true
    queueMicrotask(() => callback())
  }

  public failNextClose(error: Error): void {
    this.closeError = error
  }

  public address(): { port: number } {
    return { port: this.port }
  }
}

function createSharedConnectionHarness() {
  const emitter = new EventEmitter()
  const clientEnd = vi.fn()
  const connections = new SshConnectionManager({
    createClient: () => ({
      connect: (config: ConnectConfig) => {
        const verify = (accepted: boolean): void => { if (accepted) emitter.emit("ready") }
        ;(config.hostVerifier as HostFingerprintVerifier)("fingerprint-a", verify)
      },
      end: clientEnd,
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter)
    } as unknown as Client),
    resolve: async () => ({
      host: "127.0.0.1",
      port: 22,
      username: "rock",
      authMethod: "agent" as const,
      readyTimeoutMs: 15_000,
      securityContextKey: "test"
    }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match" as const, fingerprint }),
    promptForHostKey: async () => false
  })
  return { clientEnd, connections }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return
    await flush()
  }
  throw new Error("Timed out waiting for forwarding state")
}
