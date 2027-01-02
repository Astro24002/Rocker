import { EventEmitter } from "node:events"
import type { Client, ConnectConfig, HostFingerprintVerifier } from "ssh2"
import { describe, expect, it, vi } from "vitest"
import {
  ConnectionFailureError,
  SshConnectionManager,
  type ConnectionEvent,
  type ResolvedConnectionRequest,
  type RetryScheduler,
  type SshConnectionManagerOptions
} from "./connection-manager"
import { RemoteOperationError } from "./types"
import type { RuntimeOwner } from "../runtime/owner"
import type { HostKeyInspection } from "./host-keys"

const owner11: RuntimeOwner = { webContentsId: 11, rendererGeneration: 1 }
const owner12: RuntimeOwner = { webContentsId: 12, rendererGeneration: 1 }

describe("SshConnectionManager", () => {
  it("returns count-only resources and returns to baseline after lease release", async () => {
    const { manager, request } = createConnectionHarness({})

    expect(manager.resourceSnapshot()).toEqual({
      connections: 0,
      leases: 0,
      readyWaiters: 0,
      retryTimers: 0,
      connectingTransports: 0,
      pendingRequests: 0
    })

    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })

    await manager.release(lease.id)
    expect(manager.resourceSnapshot()).toEqual({
      connections: 0,
      leases: 0,
      readyWaiters: 0,
      retryTimers: 0,
      connectingTransports: 0,
      pendingRequests: 0
    })
  })

  it("shares one verified connection only inside the owner window", async () => {
    const { manager, request } = createConnectionHarness({})
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const second = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const otherWindow = await manager.acquire({ ...request, owner: owner12, kind: "terminal" })

    expect(second.connectionId).toBe(first.connectionId)
    expect(otherWindow.connectionId).not.toBe(first.connectionId)
  })

  it("shares a Host transport between terminal and forwarding leases", async () => {
    const { clients, manager, request } = createConnectionHarness({})
    const terminal = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const forwarding = await manager.acquire({ ...request, owner: owner11, kind: "forward" })

    expect(forwarding.connectionId).toBe(terminal.connectionId)
    expect(forwarding.kind).toBe("forward")
    expect(clients).toHaveLength(1)

    await manager.release(forwarding.id)
    await manager.release(terminal.id)
  })

  it("acquires a forwarding lease when no terminal Session exists", async () => {
    const { clients, manager, request } = createConnectionHarness({})

    const forwarding = await manager.acquire({ ...request, owner: owner11, kind: "forward" })

    expect(forwarding.kind).toBe("forward")
    expect(clients).toHaveLength(1)
    await manager.release(forwarding.id)
  })

  it("reports the owner only while a connection record remains active", async () => {
    const { manager, request } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(manager.ownerForConnection(lease.connectionId)).toEqual(owner11)
    await manager.release(lease.id)
    expect(manager.ownerForConnection(lease.connectionId)).toBeUndefined()
  })

  it("probes with a fresh transport without changing reusable connection state", async () => {
    const { clients, events, manager, request } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const before = manager.resourceSnapshot()

    const result = await manager.testConnection({ hostId: request.hostId, owner: owner11 })

    expect(result).toEqual({ status: "reachable", latencyMs: expect.any(Number) })
    expect(clients).toHaveLength(2)
    expect(clients[1].end).toHaveBeenCalledOnce()
    expect(manager.resourceSnapshot()).toEqual(before)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: "ready", connectionId: lease.connectionId })

    await manager.release(lease.id)
  })

  it("returns a bounded failure category and closes a failed probe", async () => {
    const { clients, manager, request, setConnectFailure } = createConnectionHarness({})
    setConnectFailure(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }))

    await expect(manager.testConnection({ hostId: request.hostId, owner: owner11 })).resolves.toEqual({
      status: "failed",
      reason: "timeout"
    })
    expect(clients).toHaveLength(1)
    expect(clients[0].end).toHaveBeenCalledOnce()
    expect(manager.resourceSnapshot()).toEqual({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0, connectingTransports: 0, pendingRequests: 0 })
  })

  it("uses the existing Host Key trust flow for a probe", async () => {
    const promptForHostKey = vi.fn(async () => true)
    const trustHostKey = vi.fn(async () => undefined)
    const { manager, request } = createConnectionHarness({
      inspection: "unknown",
      promptForHostKey,
      trustHostKey
    })

    await expect(manager.testConnection({ hostId: request.hostId, owner: owner11 })).resolves.toEqual({
      status: "reachable",
      latencyMs: expect.any(Number)
    })
    expect(promptForHostKey).toHaveBeenCalledOnce()
    expect(trustHostKey).toHaveBeenCalledWith("127.0.0.1", 22, "fingerprint-a")
  })

  it("returns cancellation before creating a probe transport", async () => {
    const controller = new AbortController()
    controller.abort()
    const { clients, manager, request } = createConnectionHarness({})

    await expect(manager.testConnection({ hostId: request.hostId, owner: owner11, signal: controller.signal })).resolves.toEqual({
      status: "failed",
      reason: "cancelled"
    })
    expect(clients).toHaveLength(0)
  })

  it("caps a probe timeout even when the saved connection timeout is longer", async () => {
    vi.useFakeTimers()
    try {
      const { clients, manager, request } = createConnectionHarness({ deferReady: true, readyTimeoutMs: 120_000 })
      const operation = manager.testConnection({ hostId: request.hostId, owner: owner11 })

      await vi.advanceTimersByTimeAsync(30_000)

      await expect(operation).resolves.toEqual({ status: "failed", reason: "timeout" })
      expect(clients).toHaveLength(1)
      expect(clients[0].end).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it("bounds a stalled connection-resolution step", async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const manager = new SshConnectionManager({
        resolve: async (request) => {
          signal = request.signal
          return await new Promise<ResolvedConnectionRequest>(() => undefined)
        },
        promptForHostKey: async () => false,
        createClient: () => { throw new Error("A stalled resolution must not create a client") }
      })
      const operation = manager.testConnection({ hostId: "host-a", owner: owner11 })

      await vi.advanceTimersByTimeAsync(30_000)

      await expect(operation).resolves.toEqual({ status: "failed", reason: "timeout" })
      expect(signal?.aborted).toBe(true)
      expect(manager.resourceSnapshot().pendingRequests).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("releases only the matching runtime owner before broad webContents cleanup", async () => {
    const { manager, request } = createConnectionHarness({})
    const ownerV1: RuntimeOwner = { webContentsId: 7, rendererGeneration: 1 }
    const ownerV2: RuntimeOwner = { webContentsId: 7, rendererGeneration: 2 }
    const lease = await manager.acquire({ ...request, owner: ownerV2, kind: "terminal" })

    expect(manager.ownerForConnection(lease.connectionId)).toEqual(ownerV2)
    await manager.releaseOwner(ownerV1)
    expect(manager.ownerForConnection(lease.connectionId)).toEqual(ownerV2)
    await manager.releaseWebContents(7)
    expect(manager.ownerForConnection(lease.connectionId)).toBeUndefined()
  })

  it.each([
    ["acquire", "owner", "success"], ["acquire", "owner", "failure"],
    ["acquire", "webContents", "success"], ["acquire", "webContents", "failure"],
    ["probe", "owner", "success"], ["probe", "owner", "failure"],
    ["probe", "webContents", "success"], ["probe", "webContents", "failure"]
  ] as const)("cancels %s during initial resolution on %s cleanup before late %s", async (operation, scope, outcome) => {
    let finish!: (value: ResolvedConnectionRequest) => void
    let fail!: (error: Error) => void
    let signal: AbortSignal | undefined
    const resolution = new Promise<ResolvedConnectionRequest>((resolve, reject) => { finish = resolve; fail = reject })
    const { manager, clients, events, request } = createConnectionHarness({
      resolve: (request) => { signal = request.signal; return resolution }
    })
    const pending = operation === "acquire"
      ? manager.acquire({ ...request, owner: owner11, kind: "terminal" }).then(
        () => "reachable", (error: unknown) => error instanceof ConnectionFailureError ? error.reason : "unknown")
      : manager.testConnection({ ...request, owner: owner11 }).then((result) => result.status === "failed" ? result.reason : "reachable")
    let settled = false
    void pending.then(() => { settled = true })
    try {
      expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, pendingRequests: 1 })
      if (scope === "owner") await manager.releaseOwner(owner11)
      else await manager.releaseWebContents(owner11.webContentsId)
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(signal?.aborted).toBe(true)
      expect(settled).toBe(true)
      expect(await pending).toBe("cancelled")
      if (outcome === "failure") fail(new Error("Private late configuration failure"))
      else finish(resolvedForOwnerTest())
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(clients).toHaveLength(0)
      expect(events.filter((event) => event.kind === "failed")).toHaveLength(operation === "acquire" ? 1 : 0)
      expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0, pendingRequests: 0 })
    } finally {
      finish(resolvedForOwnerTest())
      await pending
      await manager.releaseWebContents(owner11.webContentsId)
    }
  })

  it.each(["owner", "webContents"] as const)("cancels an active probe on %s cleanup and ignores late readiness", async (scope) => {
    const { manager, clients, request, releaseReady, events } = createConnectionHarness({ deferReady: true })
    const pending = manager.testConnection({ ...request, owner: owner11 })
    await waitFor(() => clients.length === 1)
    let settled = false
    void pending.then(() => { settled = true })
    try {
      if (scope === "owner") await manager.releaseOwner(owner11)
      else await manager.releaseWebContents(owner11.webContentsId)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(true)
      expect(await pending).toEqual({ status: "failed", reason: "cancelled" })
      expect(clients[0].end).toHaveBeenCalledOnce()
      releaseReady()
      expect(events).toHaveLength(0)
    } finally {
      releaseReady()
      await pending
    }
  })

  it("preserves pending requests from a newer renderer generation and another window", async () => {
    let finish!: (value: ResolvedConnectionRequest) => void
    const resolution = new Promise<ResolvedConnectionRequest>((resolve) => { finish = resolve })
    const signals = new Map<string, AbortSignal | undefined>()
    const { manager, request } = createConnectionHarness({
      resolve: (request) => {
        signals.set(`${request.owner.webContentsId}:${request.owner.rendererGeneration}`, request.signal)
        return resolution
      }
    })
    const newerOwner = { ...owner11, rendererGeneration: 2 }
    const cancelled = manager.acquire({ ...request, owner: owner11, kind: "forward" }).catch((error: unknown) => error)
    const newer = manager.acquire({ ...request, owner: newerOwner, kind: "sftp" })
    const other = manager.acquire({ ...request, owner: owner12, kind: "terminal" })
    try {
      await manager.releaseOwner(owner11)
      expect(signals.get("11:1")?.aborted).toBe(true)
      expect(signals.get("11:2")?.aborted).toBe(false)
      expect(signals.get("12:1")?.aborted).toBe(false)
      finish(resolvedForOwnerTest())
      expect(await cancelled).toMatchObject({ reason: "cancelled" })
      const [newerLease, otherLease] = await Promise.all([newer, other])
      expect(manager.ownerForConnection(newerLease.connectionId)).toEqual(newerOwner)
      await manager.releaseWebContents(owner11.webContentsId)
      expect(manager.ownerForConnection(newerLease.connectionId)).toBeUndefined()
      expect(manager.ownerForConnection(otherLease.connectionId)).toEqual(owner12)
    } finally {
      finish(resolvedForOwnerTest())
      await Promise.allSettled([cancelled, newer, other])
      await manager.releaseWebContents(owner11.webContentsId)
      await manager.releaseOwner(owner12)
    }
  })

  it("detaches a completed acquisition from its caller cancellation signal", async () => {
    const controller = new AbortController()
    const { manager, clients, request } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal", signal: controller.signal })
    controller.abort()
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, pendingRequests: 0 })
    expect(clients[0].end).not.toHaveBeenCalled()
    await manager.release(lease.id)
  })

  it("falls back to destroying a probe when graceful close throws during owner cleanup", async () => {
    const { manager, clients, request, releaseReady } = createConnectionHarness({ deferReady: true })
    const pending = manager.testConnection({ ...request, owner: owner11 })
    await waitFor(() => clients.length === 1)
    clients[0].end.mockImplementation(() => { throw new Error("Private close failure") })
    await manager.releaseOwner(owner11)
    await expect(pending).resolves.toEqual({ status: "failed", reason: "cancelled" })
    expect(clients[0].destroy).toHaveBeenCalledOnce()
    releaseReady()
    expect(manager.resourceSnapshot().pendingRequests).toBe(0)
  })

  it("coalesces concurrent matching acquisitions in one owner window", async () => {
    const { clients, manager, request } = createConnectionHarness({})
    const [first, second] = await Promise.all([
      manager.acquire({ ...request, owner: owner11, kind: "terminal" }),
      manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    ])

    expect(clients).toHaveLength(1)
    expect(second.connectionId).toBe(first.connectionId)
  })

  it("normalizes an exec callback error without affecting the connection", async () => {
    const { manager, request, failNextExec } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const operation = manager.execOnConnection(lease.connectionId, "cat /proc/stat")

    failNextExec(new Error("remote exec rejected"))

    await expect(operation).rejects.toMatchObject({
      name: "RemoteOperationError",
      reason: "channel-error",
      message: "remote exec rejected"
    })
    expect(manager.ownerForConnection(lease.connectionId)).toEqual(owner11)
    await manager.release(lease.id)
  })

  it.each([0, undefined, 127, null] as const)("checks remote exec completion on a live transport: %s", async code => {
    const { manager, request, resolveNextExec } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const result = manager.execOnConnection(lease.connectionId, "fixture")
    const channel = resolveNextExec()
    channel.emitter.emit("data", Buffer.from("fixture-output"))
    channel.emitter.emit("close", code)
    if (code === 0 || code === undefined) await expect(result).resolves.toBe("fixture-output")
    else await expect(result).rejects.toMatchObject({ reason: code === null ? "channel-error" : "command-failed" })
    expect(channel.emitter.listenerCount("close")).toBe(0)
    expect(manager.ownerForConnection(lease.connectionId)).toEqual(owner11)
    await manager.release(lease.id)
  })

  it.each(["channel", "callback"] as const)("rejects a late exec %s from a previous transport generation", async mode => {
    const { clients, manager, request, resolveNextExec, failNextExec, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "forward" })
    const result = manager.execOnConnection(lease.connectionId, "fixture")
    const channel = mode === "channel" ? resolveNextExec() : undefined
    channel?.emitter.emit("data", Buffer.from("partial"))
    clients[0].emitter.emit("close")
    await scheduler.runNext()
    await waitFor(() => manager.transportGenerationForConnection(lease.connectionId) === 2)
    if (channel) channel.emitter.emit("close", 0)
    else failNextExec(new Error("private fixture detail"))
    await expect(result).rejects.toMatchObject({ reason: "network" })
    expect(manager.getClientForConnection(lease.connectionId)).toBeDefined()
    await manager.release(lease.id)
  })

  it("closes a channel after a remote channel error and removes its listeners", async () => {
    const { manager, request, resolveNextExec } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const operation = manager.execOnConnection(lease.connectionId, "cat /proc/stat")
    const channel = resolveNextExec()

    channel.emitter.emit("error", new Error("remote channel failed"))

    await expect(operation).rejects.toMatchObject({ reason: "channel-error" })
    expect(channel.close).toHaveBeenCalledOnce()
    expect(channel.emitter.listenerCount("data")).toBe(0)
    expect(channel.emitter.listenerCount("error")).toBe(0)
    expect(channel.emitter.listenerCount("close")).toBe(0)
    channel.emitter.emit("close")
    await manager.release(lease.id)
  })

  it("times out an exec operation and closes a late channel exactly once", async () => {
    const { manager, request, resolveNextExec } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const operation = manager.execOnConnection(lease.connectionId, "cat /proc/stat", { timeoutMs: 10, maxOutputBytes: 128 })

    await expect(operation).rejects.toMatchObject({ reason: "timeout" })
    const channel = resolveNextExec()
    expect(channel.close).toHaveBeenCalledOnce()
    channel.emitter.emit("close")
    await manager.release(lease.id)
  })

  it("cancels an exec operation and removes all operation listeners", async () => {
    const { manager, request, resolveNextExec } = createConnectionHarness({})
    const controller = new AbortController()
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const operation = manager.execOnConnection(lease.connectionId, "cat /proc/stat", { timeoutMs: 1_000, maxOutputBytes: 128, signal: controller.signal })
    const channel = resolveNextExec()

    controller.abort()

    await expect(operation).rejects.toMatchObject({ reason: "cancelled" })
    expect(channel.close).toHaveBeenCalledOnce()
    expect(channel.emitter.listenerCount("data")).toBe(0)
    expect(channel.stderr.listenerCount("data")).toBe(0)
    await manager.release(lease.id)
  })

  it("counts stdout and stderr together for the output limit", async () => {
    const { manager, request, resolveNextExec } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const operation = manager.execOnConnection(lease.connectionId, "cat /proc/stat", { timeoutMs: 1_000, maxOutputBytes: 8 })
    const channel = resolveNextExec()

    channel.emitter.emit("data", Buffer.from("1234"))
    channel.stderr.emit("data", Buffer.from("56789"))

    await expect(operation).rejects.toMatchObject({ reason: "output-limit" })
    expect(channel.close).toHaveBeenCalledOnce()
    channel.emitter.emit("close")
    await manager.release(lease.id)
  })

  it("keeps a timed-out operation settled when its channel closes later", async () => {
    const { manager, request, resolveNextExec } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const operation = manager.execOnConnection(lease.connectionId, "cat /proc/stat", { timeoutMs: 10, maxOutputBytes: 128 })
    const channel = resolveNextExec()
    let settlements = 0
    void operation.then(() => { settlements += 1 }, () => { settlements += 1 })

    await expect(operation).rejects.toMatchObject({ reason: "timeout" })
    channel.emitter.emit("close")
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(settlements).toBe(1)
    expect(channel.close).toHaveBeenCalledOnce()
    await manager.release(lease.id)
  })

  it("cancels a pending acquisition and ends its only connecting client", async () => {
    const { clients, manager, request, releaseReady, scheduler } = createConnectionHarness({ deferReady: true })
    const controller = new AbortController()
    const pending = manager.acquire({ ...request, owner: owner11, kind: "terminal", signal: controller.signal })

    await waitFor(() => clients.length === 1)
    controller.abort()
    releaseReady()

    await expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    expect(clients[0].end).toHaveBeenCalledOnce()
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("keeps a shared acquisition ready when an equivalent waiter is cancelled", async () => {
    const { clients, manager, request, releaseReady } = createConnectionHarness({ deferReady: true })
    const cancelledController = new AbortController()
    const cancelled = manager.acquire({ ...request, owner: owner11, kind: "terminal", signal: cancelledController.signal })
    await waitFor(() => clients.length === 1)
    const remaining = manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    await waitFor(() => manager.resourceSnapshot().leases === 2)

    cancelledController.abort()
    releaseReady()

    const [cancelledResult, remainingResult] = await Promise.allSettled([cancelled, remaining])
    expect(cancelledResult).toMatchObject({ status: "rejected", reason: { reason: "cancelled" } })
    expect(remainingResult).toMatchObject({ status: "fulfilled", value: { connectionId: expect.any(String) } })
    expect(clients).toHaveLength(1)
    expect(clients[0].end).not.toHaveBeenCalled()
  })

  it.each([0,30])('honors explicit SSH keepalive seconds %s including disabled', async keepaliveSeconds => {
    const {configs, manager, request} = createConnectionHarness({keepaliveSeconds})
    const lease = await manager.acquire({...request, owner:owner11, kind:'terminal'})
    expect(configs[0].keepaliveInterval).toBe(keepaliveSeconds * 1000)
    await manager.release(lease.id)
  })

  it("uses the production SSH keepalive policy by default", async () => {
    const { configs, manager, request } = createConnectionHarness({})

    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(configs[0]).toMatchObject({ keepaliveInterval: 15_000, keepaliveCountMax: 3 })
  })

  it("does not reuse a connection after its credential context changes", async () => {
    const { manager, request, setSecurityContext } = createConnectionHarness({})
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setSecurityContext("different-resolved-credential-hash")
    const second = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(second.connectionId).not.toBe(first.connectionId)
  })

  it("does not reuse a verified connection after its known Host Key context changes", async () => {
    const { manager, request, setKnownHostKey } = createConnectionHarness({})
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setKnownHostKey("different-known-fingerprint")
    const second = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(second.connectionId).not.toBe(first.connectionId)
  })

  it("keeps reusing a connection after its initially unknown Host Key is trusted", async () => {
    const { manager, request, setKnownHostKey } = createConnectionHarness({
      inspection: "unknown",
      promptForHostKey: async () => true,
      trustHostKey: async () => undefined
    })
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setKnownHostKey("fingerprint-a")
    const second = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(second.connectionId).toBe(first.connectionId)
  })

  it("schedules one retry timer for all leases on a lost connection", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit("close")

    expect(scheduler.pendingTimers()).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: first.connectionId,
      owner: owner11,
      attempt: 1
    })
  })

  it("ends a failed ready transport before retrying and ignores its synchronous close events", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const shared = await manager.acquire({ ...request, owner: owner11, kind: "sftp" })
    const other = await manager.acquire({ ...request, owner: owner12, kind: "forward" })
    const stale = clients[0]
    stale.end.mockImplementation(() => {
      stale.emitter.emit("error", new Error("Late close error"))
      stale.emitter.emit("close")
      stale.emitter.emit("ready")
    })

    stale.emitter.emit("error", new Error("Network unavailable"))

    expect(stale.end).toHaveBeenCalledOnce()
    expect(clients[1].end).not.toHaveBeenCalled()
    expect(scheduler.pendingTimers()).toHaveLength(1)
    expect(events.filter((event) => event.kind === "lost")).toHaveLength(1)
    await scheduler.runNext()
    await waitFor(() => events.some((event) => event.kind === "ready" && event.connectionId === lease.connectionId && event.transportGeneration === 2))
    stale.emitter.emit("error", new Error("Late error after retry"))
    stale.emitter.emit("close")
    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 2, leases: 3 })
    expect(manager.getClientForConnection(other.connectionId)).toBeDefined()
    await manager.release(lease.id)
    expect(clients[2].end).not.toHaveBeenCalled()
    await manager.release(shared.id)
    expect(clients[2].end).toHaveBeenCalledOnce()
    expect(stale.end).toHaveBeenCalledOnce()
    await manager.release(other.id)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
  })

  it("destroys a failed transport if ending it throws without disrupting its next retry", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "forward" })
    clients[0].end.mockImplementation(() => { throw new Error("Private cleanup failure") })

    expect(() => clients[0].emitter.emit("error", new Error("Network unavailable"))).not.toThrow()

    expect(clients[0].destroy).toHaveBeenCalledOnce()
    await scheduler.runNext()
    await waitFor(() => events.some((event) => event.kind === "ready" && event.transportGeneration === 2))
    await manager.release(lease.id)
    expect(clients[0].end).toHaveBeenCalledOnce()
    expect(clients[0].destroy).toHaveBeenCalledOnce()
    expect(clients[1].end).toHaveBeenCalledOnce()
  })

  it("classifies ETIMEDOUT transport failures as retryable timeouts", async () => {
    const { manager, request, events, setConnectFailure } = createConnectionHarness({})
    setConnectFailure(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }))

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" })).rejects.toThrow("ETIMEDOUT")

    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "timeout" })
  })

  it("classifies ENOTFOUND resolver failures as DNS errors", async () => {
    const { manager, request, events, setConnectFailure } = createConnectionHarness({})
    setConnectFailure(Object.assign(new Error("getaddrinfo ENOTFOUND host.invalid"), { code: "ENOTFOUND" }))

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" })).rejects.toThrow("ENOTFOUND")

    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "dns" })
  })

  it("keeps DNS failures mentioning privatekey.example retryable for private-key profiles", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "privateKey",
      identityFile: "/keys/host-a",
      readPrivateKey: (async () => Buffer.from("valid-key")) as unknown as SshConnectionManagerOptions["readPrivateKey"]
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error("getaddrinfo ENOTFOUND privatekey.example"), { code: "ENOTFOUND" })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "dns" })
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: lease.connectionId,
      owner: owner11,
      attempt: 1
    })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it("keeps ordinary socket failures mentioning private key retryable for private-key profiles", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "privateKey",
      identityFile: "/keys/host-a",
      readPrivateKey: (async () => Buffer.from("valid-key")) as unknown as SshConnectionManagerOptions["readPrivateKey"]
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error("socket ECONNRESET while sending private key data"), { code: "ECONNRESET" })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: lease.connectionId,
      owner: owner11,
      attempt: 1
    })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each(["ENOENT", "EACCES"] as const)("keeps ordinary client-socket %s failures retryable for agent profiles", async (code) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: "/private/agent/host-a.sock"
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error(`client socket ${code} while connecting to 127.0.0.1:22`), { code })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: lease.connectionId,
      owner: owner11,
      attempt: 1
    })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each(["ENOENT", "EACCES"] as const)("keeps ordinary socket %s failures mentioning private key retryable for private-key profiles", async (code) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "privateKey",
      identityFile: "/keys/host-a",
      readPrivateKey: (async () => Buffer.from("valid-key")) as unknown as SshConnectionManagerOptions["readPrivateKey"]
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error(`client socket ${code} while sending private key data`), { code })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: lease.connectionId,
      owner: owner11,
      attempt: 1
    })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it("keeps a bare no-socket transport failure retryable for agent profiles", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: "/private/agent/host-a.sock"
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit("error", new Error("no socket"))

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: lease.connectionId,
      owner: owner11,
      attempt: 1
    })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each([
    "credential.example",
    "configuration.example",
    "authentication.example",
    "dns.example",
    "timeout.example",
    "privatekey.example",
    "agent endpoint.example"
  ])("keeps ordinary client-socket recovery errors mentioning %s retryable", async (hostname) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error(`client socket closed while connecting to ${hostname}`), { level: "client-socket" })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({
      kind: "retrying",
      connectionId: lease.connectionId,
      owner: owner11,
      attempt: 1
    })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each(["cancelled", "canceled"] as const)("does not classify message-only %s recovery text as cancellation", async (word) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error(`client socket ${word} while connecting to host.example`), { level: "client-socket" })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({ kind: "retrying", connectionId: lease.connectionId, attempt: 1 })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each([
    "client socket closed after cannot parse privatekey without parser context",
    "client socket closed after privatekey value contains arbitrary text",
    "client socket closed after privatekey value does not match the remote host",
    "client socket closed after private key path is missing for the remote host",
    "client socket closed while sending arbitrary private key text"
  ])("keeps unanchored private-key text retryable during recovery", async (message) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "privateKey",
      identityFile: "/keys/host-a",
      readPrivateKey: (async () => Buffer.from("valid-key")) as unknown as SshConnectionManagerOptions["readPrivateKey"]
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit("error", Object.assign(new Error(message), { level: "client-socket" }))

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({ kind: "retrying", connectionId: lease.connectionId, attempt: 1 })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each(["ENOENT", "EACCES"] as const)("keeps ordinary client-socket %s failures for agent hostnames retryable", async (code) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: "/private/agent/host-a.sock"
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error(`client socket ${code} while connecting to agent.example`), {
        code,
        level: "client-socket"
      })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({ kind: "retrying", connectionId: lease.connectionId, attempt: 1 })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it("does not treat an arbitrary agent-level socket error as endpoint configuration", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: "/private/agent/host-a.sock"
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error("agent socket closed while connecting to host.example"), { level: "agent" })
    )

    expect(events.at(-2)).toMatchObject({ kind: "lost", connectionId: lease.connectionId, reason: "network" })
    expect(events.at(-1)).toMatchObject({ kind: "retrying", connectionId: lease.connectionId, attempt: 1 })
    expect(scheduler.pendingTimers()).toHaveLength(1)
  })

  it.each([
    ["ENOENT", "/private/ssh-agent/host-a.sock"],
    ["EACCES", "/private/openssh-ssh-agent.sock"],
    ["ENOENT", String.raw`C:\\Users\\rock\\AppData\\Local\\Temp\\openssh-ssh-agent.sock`],
    ["EACCES", String.raw`C:\\Users\\rock\\AppData\\Local\\Temp\\ssh-agent.sock`]
  ] as const)("classifies explicit agent socket paths for %s without retry", async (code, agentEndpoint) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: agentEndpoint
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit(
      "error",
      Object.assign(new Error(`connect ${code} ${agentEndpoint}`), { code, level: "client-socket" })
    )

    expect(events.at(-1)).toMatchObject({ kind: "failed", connectionId: lease.connectionId, reason: "configuration" })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("keeps arbitrary agent-level authentication failures classified as authentication", async () => {
    const { events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: "/private/agent/host-a.sock",
      connectFailure: Object.assign(new Error("Authentication failed"), { level: "agent" })
    })

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" }))
      .rejects.toMatchObject({ reason: "authentication" })

    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "authentication", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("preserves a typed configuration failure without relying on its message", async () => {
    const { events, manager, request, scheduler } = createConnectionHarness({
      connectFailure: new ConnectionFailureError("local setup failed", "configuration")
    })

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" }))
      .rejects.toMatchObject({ reason: "configuration" })

    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "configuration" })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("runs a shared retry immediately without leaving the delayed timer behind", async () => {
    const { clients, manager, request, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    clients[0].emitter.emit("close")

    manager.retryNow(lease.connectionId)

    await waitFor(() => clients.length === 2)
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it.each(["forward", "sftp"] as const)("retries a %s-only connection once after resume", async (kind) => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind })
    clients[0].emitter.emit("close")
    expect(scheduler.pendingTimers()).toHaveLength(1)

    manager.retryNow()
    manager.retryNow()

    await waitFor(() => events.some((event) => event.kind === "ready" && event.connectionId === lease.connectionId && event.transportGeneration === 2))
    expect(clients).toHaveLength(2)
    expect(scheduler.pendingTimers()).toHaveLength(0)
    await manager.release(lease.id)
  })

  it("attaches a new terminal lease to the matching retrying connection", async () => {
    const { clients, manager, request, scheduler } = createConnectionHarness({})
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    clients[0].emitter.emit("close")

    const second = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(second.connectionId).toBe(first.connectionId)
    expect(clients).toHaveLength(2)
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("does not create a transport after the final lease is released during retry resolution", async () => {
    const { clients, manager, request, releaseRetryResolution, scheduler, waitForRetryResolution } = createConnectionHarness({
      deferRetryResolution: true
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    clients[0].emitter.emit("close")

    scheduler.fireNext()
    await waitForRetryResolution()
    await manager.release(lease.id)
    releaseRetryResolution()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    expect(clients).toHaveLength(1)
    expect(clients[0].end).toHaveBeenCalledOnce()
  })

  it.each([
    ["lease", "success"], ["lease", "failure"], ["owner", "success"], ["owner", "failure"], ["policy", "success"], ["policy", "failure"]
  ] as const)("cancels pending retry resolution when %s ends recovery before a late %s", async (action, outcome) => {
    const { clients, events, manager, request, releaseRetryResolution, retryResolutionSignal, scheduler, setResolveFailure, waitForRetryResolution } = createConnectionHarness({ deferRetryResolution: true })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "forward" })
    clients[0].emitter.emit("close")
    scheduler.fireNext()
    await waitForRetryResolution()
    const signal = retryResolutionSignal()
    expect(signal).toBeDefined()
    expect(signal?.aborted).toBe(false)

    if (action === "lease") await manager.release(lease.id)
    else if (action === "owner") await manager.releaseOwner(owner11)
    else manager.updateRetryPolicy({ autoReconnect: false, reconnectMode: "limited" })

    expect(signal?.aborted).toBe(true)
    const eventCount = events.length
    if (outcome === "failure") setResolveFailure(new Error("Private late resolver failure"))
    releaseRetryResolution()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(events).toHaveLength(eventCount)
    expect(clients).toHaveLength(1)
    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0, connectingTransports: 0 })
  })

  it("keeps resolving a retry while a sibling lease still needs the shared connection", async () => {
    const { clients, events, manager, request, releaseRetryResolution, retryResolutionSignal, scheduler, waitForRetryResolution } = createConnectionHarness({ deferRetryResolution: true })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    // Retain avoids a second profile read in this intentionally stalled resolver.
    const sibling = manager.retain(lease.connectionId, owner11, "forward")
    clients[0].emitter.emit("close")
    scheduler.fireNext()
    await waitForRetryResolution()

    await manager.release(lease.id)

    expect(retryResolutionSignal()).toBeDefined()
    expect(retryResolutionSignal()?.aborted).toBe(false)
    releaseRetryResolution()
    await waitFor(() => events.some((event) => event.kind === "ready" && event.connectionId === lease.connectionId && event.transportGeneration === 2))
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    await manager.release(sibling.id)
  })

  it("exhausts the default eight retry attempts", async () => {
    const { clients, events, manager, request, scheduler, setConnectFailure } = createConnectionHarness({})
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setConnectFailure(new Error("Network unavailable"))
    clients[0].emitter.emit("close")

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await scheduler.runNext()
      if (attempt < 8) await waitFor(() => scheduler.pendingTimers().length === 1)
    }

    await waitFor(() => events.at(-1)?.kind === "failed")
    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "network" })
    expect(clients).toHaveLength(9)
    for (const client of clients) expect(client.end).toHaveBeenCalledOnce()
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0, connectingTransports: 0 })
  })

  it.each([7, 8])('enforces the new retry limit after %i failed continuous retries', async attempts => {
    const { clients, events, manager, request, scheduler, setConnectFailure } = createConnectionHarness({})
    manager.updateRetryPolicy({ autoReconnect: true, reconnectMode: 'continuous' })
    const terminal = await manager.acquire({ ...request, owner: owner11, kind: 'terminal' })
    manager.retain(terminal.connectionId, owner11, 'forward')
    const sibling = await manager.acquire({ ...request, owner: owner12, kind: 'sftp' })
    setConnectFailure(Object.assign(new Error('lookup failed'), { code: 'EAI_AGAIN' }))
    clients[0].emitter.emit('close')
    for (let i = 0; i < attempts; i++) {
      scheduler.fireNext()
      await waitFor(() => scheduler.pendingTimers().length === 1)
    }
    manager.updateRetryPolicy({ autoReconnect: true, reconnectMode: 'limited' })
    if (attempts === 7) {
      expect(scheduler.pendingTimers()).toHaveLength(1)
      scheduler.fireNext()
      await waitFor(() => events.at(-1)?.kind === 'failed')
    }
    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: 'failed', connectionId: terminal.connectionId, reason: 'dns' })
    expect(clients).toHaveLength(10)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, retryTimers: 0 })
    expect(manager.ownerForConnection(sibling.connectionId)).toEqual(owner12)
    await manager.release(sibling.id)
  })

  it("does not schedule a retry when automatic reconnect is disabled", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({ maxRetryAttempts: 0 })
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    clients[0].emitter.emit("close")

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "network" })
  })

  it("applies a runtime reconnect-policy change to an existing retry loop", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    clients[0].emitter.emit("close")

    manager.updateRetryPolicy({ autoReconnect: false, reconnectMode: "limited" })

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "cancelled" })
  })

  it("cancels a retry handshake without cancelling a first handshake or accepting late ready", async () => {
    const { manager, clients, request, scheduler, events, releaseReady } = createConnectionHarness({ deferReady: true })
    const first = manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    await waitFor(() => clients.length === 1)
    clients[0].emitter.emit("ready")
    const lease = await first
    clients[0].emitter.emit("close")
    await scheduler.runNext()
    const sibling = manager.acquire({ ...request, owner: owner11, kind: "sftp", forceNewConnection: true })
    await waitFor(() => clients.length === 3)
    manager.updateRetryPolicy({ autoReconnect: false, reconnectMode: "limited" })
    releaseReady()
    const live = await sibling
    expect(clients[1].end).toHaveBeenCalledOnce()
    expect(clients[2].end).not.toHaveBeenCalled()
    expect(events.filter(event => event.connectionId === lease.connectionId).map(event => event.kind))
      .toEqual(["ready", "lost", "retrying", "failed"])
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, retryTimers: 0 })
    await manager.release(live.id)
  })

  it("resolves the remaining lease kind on retry when the terminal is gone", async () => {
    const kinds: string[] = []
    const { manager, clients, request, scheduler } = createConnectionHarness({
      resolve: async request => {
        kinds.push(request.kind)
        return { host: "localhost", port: 22, username: "rock", authMethod: "agent", readyTimeoutMs: 1000, securityContextKey: "a" }
      }
    })
    const first = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const forward = manager.retain(first.connectionId, owner11, "forward")
    await manager.release(first.id)
    clients[0].emitter.emit("close")
    await scheduler.runNext()
    expect(kinds).toEqual(["terminal", "forward"])
    await manager.release(forward.id)
  })

  it("ignores stale transport callbacks after a retry succeeds", async () => {
    const { clients, events, manager, request, scheduler } = createConnectionHarness({})
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const staleClient = clients[0]
    staleClient.emitter.emit("close")
    await scheduler.runNext()
    await waitFor(() => clients.length === 2 && events.filter((event) => event.kind === "ready").length === 2)

    staleClient.emitter.emit("close")

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.filter((event) => event.kind === "retrying")).toHaveLength(1)
  })

  it("marks a changed host key as non-retryable without replacing it", async () => {
    let replacements = 0
    const { manager, scheduler, events, request } = createConnectionHarness({
      storedFingerprint: "old-fingerprint",
      nextFingerprint: "new-fingerprint",
      promptForHostKey: async () => false,
      replaceHostKey: async () => { replacements += 1 }
    })

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" }))
      .rejects.toThrow("Host Key changed")

    expect(replacements).toBe(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "host-key-changed", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("trusts an unknown host key only after the owner approves it", async () => {
    let trustedFingerprint: string | undefined
    const { manager, request } = createConnectionHarness({
      inspection: "unknown",
      promptForHostKey: async () => true,
      trustHostKey: async (_host, _port, fingerprint) => { trustedFingerprint = fingerprint }
    })

    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(trustedFingerprint).toBe("fingerprint-a")
  })

  it("does not prompt or trust after a cancelled acquisition finishes inspecting its Host Key", async () => {
    let finishInspection!: (value: HostKeyInspection) => void
    const inspection = new Promise<HostKeyInspection>((resolve) => { finishInspection = resolve })
    const inspectHostKey = vi.fn(() => inspection)
    const promptForHostKey = vi.fn(async () => true)
    const trustHostKey = vi.fn(async () => undefined)
    const { clients, events, manager, request } = createConnectionHarness({ inspectHostKey, promptForHostKey, trustHostKey })
    const controller = new AbortController()
    const pending = manager.acquire({ ...request, owner: owner11, kind: "terminal", signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    await waitFor(() => inspectHostKey.mock.calls.length === 1)
    controller.abort()
    await rejected
    const eventCount = events.length

    finishInspection({ status: "unknown", fingerprint: "fingerprint-a" })
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(promptForHostKey).not.toHaveBeenCalled()
    expect(trustHostKey).not.toHaveBeenCalled()
    expect(clients[0].end).toHaveBeenCalledOnce()
    expect(events).toHaveLength(eventCount)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0 })
  })

  it.each(["unknown", "changed"] as const)("ignores approval for a %s Host Key after its owner closes", async (inspection) => {
    let approve!: (value: boolean) => void
    const approval = new Promise<boolean>((resolve) => { approve = resolve })
    const promptForHostKey = vi.fn(() => approval)
    const trustHostKey = vi.fn(async () => undefined)
    const replaceHostKey = vi.fn(async () => undefined)
    const { manager, request } = createConnectionHarness({
      ...(inspection === "changed" ? { storedFingerprint: "old-fingerprint", nextFingerprint: "new-fingerprint" } : { inspection }),
      promptForHostKey,
      trustHostKey,
      replaceHostKey
    })
    const pending = manager.acquire({ ...request, owner: owner11, kind: "sftp" })
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    await waitFor(() => promptForHostKey.mock.calls.length === 1)
    await manager.releaseOwner(owner11)
    await rejected

    approve(true)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(trustHostKey).not.toHaveBeenCalled()
    expect(replaceHostKey).not.toHaveBeenCalled()
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0 })
  })

  it("does not trust a Host Key after its connection probe times out", async () => {
    vi.useFakeTimers()
    let approve!: (value: boolean) => void
    const approval = new Promise<boolean>((resolve) => { approve = resolve })
    const promptForHostKey = vi.fn(() => approval)
    const trustHostKey = vi.fn(async () => undefined)
    const { clients, manager, request } = createConnectionHarness({ inspection: "unknown", readyTimeoutMs: 1_000, promptForHostKey, trustHostKey })
    try {
      const pending = manager.testConnection({ hostId: request.hostId, owner: owner11 })
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(pending).resolves.toEqual({ status: "failed", reason: "timeout" })
      expect(promptForHostKey).toHaveBeenCalledOnce()

      approve(true)
      await vi.advanceTimersByTimeAsync(0)

      expect(trustHostKey).not.toHaveBeenCalled()
      expect(clients[0].end).toHaveBeenCalledOnce()
      expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0 })
    } finally {
      approve(false)
      vi.useRealTimers()
    }
  })

  it.each(["approval", "trust", "replace"] as const)("ignores an old retry %s result after a newer transport verifies another Host Key", async (phase) => {
    let approve!: (value: boolean) => void
    const approval = new Promise<boolean>((resolve) => { approve = resolve })
    let finishPersistence!: () => void
    const persistence = new Promise<void>((resolve) => { finishPersistence = resolve })
    const promptForHostKey = vi.fn(() => phase === "approval" ? approval : Promise.resolve(true))
    const trustHostKey = vi.fn(() => persistence)
    const replaceHostKey = vi.fn(() => persistence)
    const { clients, events, manager, request, scheduler, setKnownHostKey, setNextFingerprint } = createConnectionHarness({
      inspectHostKey: async (_request, fingerprint) => fingerprint === "fingerprint-old"
        ? phase === "replace"
          ? { status: "changed", storedFingerprint: "fingerprint-a", receivedFingerprint: fingerprint }
          : { status: "unknown", fingerprint }
        : { status: "match", fingerprint },
      promptForHostKey,
      trustHostKey,
      replaceHostKey
    })
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "forward" })
    setNextFingerprint("fingerprint-old")
    clients[0].emitter.emit("close")
    scheduler.fireNext()
    await waitFor(() => phase === "approval"
      ? promptForHostKey.mock.calls.length === 1
      : trustHostKey.mock.calls.length + replaceHostKey.mock.calls.length === 1)
    clients[1].emitter.emit("error", new Error("Network unavailable"))
    await waitFor(() => scheduler.pendingTimers().length === 1)
    setNextFingerprint("fingerprint-current")
    scheduler.fireNext()
    await waitFor(() => events.filter((event) => event.kind === "ready").length === 2)
    const eventCount = events.length

    approve(true)
    finishPersistence()
    await new Promise<void>((resolve) => setImmediate(resolve))
    setKnownHostKey("fingerprint-current")
    const shared = await manager.acquire({ ...request, owner: owner11, kind: "sftp" })

    expect(trustHostKey).toHaveBeenCalledTimes(phase === "trust" ? 1 : 0)
    expect(replaceHostKey).toHaveBeenCalledTimes(phase === "replace" ? 1 : 0)
    expect(shared.connectionId).toBe(lease.connectionId)
    expect(clients).toHaveLength(3)
    expect(events).toHaveLength(eventCount)
    await manager.releaseOwner(owner11)
  })

  it("continues to verify Host Keys during rekey on the current ready transport", async () => {
    const { configs, events, manager, request } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    const verify = vi.fn()

    const verifier = configs[0].hostVerifier as HostFingerprintVerifier
    verifier("fingerprint-a", verify)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(verify).toHaveBeenCalledWith(true)
    expect(events.filter((event) => event.kind === "ready")).toHaveLength(1)
    expect(manager.transportGenerationForConnection(lease.connectionId)).toBe(1)
    await manager.release(lease.id)
  })

  it.each([
    ["unknown", "error"], ["changed", "error"], ["unknown", "close"], ["changed", "close"]
  ] as const)("does not reconnect after rejecting a %s Host Key during rekey followed by %s", async (inspection, event) => {
    const { clients, configs, events, manager, request, scheduler, setHostKeyChange, setHostKeyUnknown } = createConnectionHarness({})
    const lease = await manager.acquire({ ...request, owner: owner11, kind: "forward" })
    if (inspection === "changed") setHostKeyChange("fingerprint-a", "fingerprint-new")
    else setHostKeyUnknown()
    const verify = vi.fn()
    const verifier = configs[0].hostVerifier as HostFingerprintVerifier
    verifier("fingerprint-new", verify)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(verify).toHaveBeenCalledWith(false)

    clients[0].emitter.emit(event, new Error("Host denied (verification failed)"))

    expect(events.at(-1)).toMatchObject({ kind: "failed", connectionId: lease.connectionId, reason: inspection === "changed" ? "host-key-changed" : "host-key-rejected" })
    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
  })

  it("replaces a changed host key only after the owner confirms replacement", async () => {
    let replacement: [string, number, string, string] | undefined
    const { manager, request } = createConnectionHarness({
      storedFingerprint: "old-fingerprint",
      nextFingerprint: "new-fingerprint",
      promptForHostKey: async () => true,
      replaceHostKey: async (host, port, expectedFingerprint, replacementFingerprint) => {
        replacement = [host, port, expectedFingerprint, replacementFingerprint]
      }
    })

    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })

    expect(replacement).toEqual(["127.0.0.1", 22, "old-fingerprint", "new-fingerprint"])
  })

  it("does not retry authentication failures", async () => {
    const { manager, scheduler, events, request } = createConnectionHarness({
      connectFailure: new Error("Authentication failed")
    })

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" }))
      .rejects.toThrow("Authentication failed")

    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "authentication", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("reports resolver configuration failures without scheduling a retry", async () => {
    const { manager, scheduler, events, request } = createConnectionHarness({
      resolveFailure: new Error("Credential configuration is unavailable")
    })

    await expect(manager.acquire({ ...request, owner: owner11, kind: "terminal" }))
      .rejects.toThrow("Credential configuration is unavailable")

    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "configuration", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("classifies malformed private-key material as configuration without leaking local details", async () => {
    const identityFile = "/private/key/host-a"
    const secretMarker = "malformed-key-secret-marker"
    const { events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "privateKey",
      identityFile,
      readPrivateKey: (async () => Buffer.from(secretMarker)) as unknown as SshConnectionManagerOptions["readPrivateKey"],
      connectThrow: new Error(`Cannot parse privateKey: invalid material at ${identityFile} (${secretMarker})`)
    })

    const rejection = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
      .then(() => undefined, (error: unknown) => error)

    expect(rejection).toMatchObject({ reason: "configuration" })
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).not.toContain(identityFile)
    expect((rejection as Error).message).not.toContain(secretMarker)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: "failed", reason: "configuration", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it.each([
    ["ENOENT", Object.assign(new Error("connect ENOENT /private/agent/host-a.sock"), { code: "ENOENT", level: "agent" })],
    ["EACCES", Object.assign(new Error("connect EACCES /private/agent/host-a.sock"), { code: "EACCES", level: "agent" })],
    ["no socket", Object.assign(new Error("Failed to connect to agent"), { level: "agent" })]
  ] as const)("classifies configured SSH-agent %s as configuration without retry", async (_caseName, connectFailure) => {
    const agentEndpoint = "/private/agent/host-a.sock"
    const { events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "agent",
      agent: agentEndpoint,
      connectFailure
    })

    const rejection = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
      .then(() => undefined, (error: unknown) => error)

    expect(rejection).toMatchObject({ reason: "configuration" })
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).not.toContain(agentEndpoint)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: "failed", reason: "configuration", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it.each(["ENOENT", "EACCES"] as const)("classifies private-key %s as configuration without retry", async (code) => {
    const identityFile = "/private/key/host-a"
    const { events, manager, request, scheduler } = createConnectionHarness({
      authMethod: "privateKey",
      identityFile,
      readPrivateKey: async () => {
        throw Object.assign(new Error(`private key read failed: ${code}`), { code })
      }
    })

    const rejection = await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
      .then(() => undefined, (error: unknown) => error)

    expect(rejection).toMatchObject({ reason: "configuration" })
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).not.toContain(identityFile)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: "failed", reason: "configuration", owner: owner11 })
    expect(scheduler.pendingTimers()).toHaveLength(0)
  })

  it("does not retry an unclassified profile resolution failure", async () => {
    const { clients, events, manager, request, scheduler, setResolveFailure } = createConnectionHarness({})
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setResolveFailure(new Error("Profile unavailable"))
    clients[0].emitter.emit("close")

    await scheduler.runNext()

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "configuration", owner: owner11 })
  })

  it("does not retry a Host Key persistence conflict during recovery", async () => {
    const { clients, events, manager, request, scheduler, setHostKeyChange } = createConnectionHarness({
      promptForHostKey: async () => true,
      replaceHostKey: async () => { throw new Error("Host Key changed while awaiting replacement confirmation") }
    })
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setHostKeyChange("old-fingerprint", "new-fingerprint")
    clients[0].emitter.emit("close")

    await scheduler.runNext()

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "host-key-changed", owner: owner11 })
  })

  it("does not retry a failed unknown Host Key trust during recovery", async () => {
    const { clients, events, manager, request, scheduler, setHostKeyUnknown } = createConnectionHarness({
      promptForHostKey: async () => true,
      trustHostKey: async () => { throw new Error("Host Key persistence is unavailable") }
    })
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setHostKeyUnknown()
    clients[0].emitter.emit("close")

    await scheduler.runNext()

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "host-key-rejected", owner: owner11 })
  })

  it("does not retry a Host Key inspection failure during recovery", async () => {
    const { clients, events, manager, request, scheduler, setHostKeyInspectionFailure } = createConnectionHarness({})
    await manager.acquire({ ...request, owner: owner11, kind: "terminal" })
    setHostKeyInspectionFailure(new Error("Host Key storage is unavailable"))
    clients[0].emitter.emit("close")

    await scheduler.runNext()

    expect(scheduler.pendingTimers()).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ kind: "failed", reason: "host-key-rejected", owner: owner11 })
  })
})

interface FakeExecChannel {
  emitter: EventEmitter
  stderr: EventEmitter
  close: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
  on: EventEmitter["on"]
  removeListener: EventEmitter["removeListener"]
}

interface HarnessOptions {
  keepaliveSeconds?: number
  resolve?: SshConnectionManagerOptions["resolve"]
  storedFingerprint?: string
  nextFingerprint?: string
  inspection?: "unknown" | "match"
  promptForHostKey?: () => Promise<boolean>
  trustHostKey?: (host: string, port: number, fingerprint: string) => Promise<void>
  replaceHostKey?: (host: string, port: number, expectedFingerprint: string, replacementFingerprint: string) => Promise<void>
  connectFailure?: Error
  connectThrow?: Error
  resolveFailure?: Error
  deferRetryResolution?: boolean
  maxRetryAttempts?: number
  deferReady?: boolean
  readyTimeoutMs?: number
  authMethod?: ResolvedConnectionRequest["authMethod"]
  identityFile?: string
  agent?: string
  readPrivateKey?: SshConnectionManagerOptions["readPrivateKey"]
  inspectHostKey?: SshConnectionManagerOptions["inspectHostKey"]
}

function createConnectionHarness(options: HarnessOptions) {
  const scheduled = new Map<number, () => void>()
  let nextTimer = 1
  const scheduler: RetryScheduler & { pendingTimers(): number[]; runNext(): Promise<void>; fireNext(): void } = {
    schedule: (_delayMs, action) => {
      const id = nextTimer++
      scheduled.set(id, action)
      return id
    },
    cancel: (id) => scheduled.delete(id),
    pendingTimers: () => [...scheduled.keys()],
    runNext: async () => {
      const next = scheduled.entries().next().value as [number, () => void] | undefined
      if (!next) throw new Error("No retry timer is scheduled")
      scheduled.delete(next[0])
      next[1]()
      await waitFor(() => scheduled.size > 0 || clients.length > 1 || events.some((event) => event.kind === "failed"))
    },
    fireNext: () => {
      const next = scheduled.entries().next().value as [number, () => void] | undefined
      if (!next) throw new Error("No retry timer is scheduled")
      scheduled.delete(next[0])
      next[1]()
    }
  }
  const events: ConnectionEvent[] = []
  const clients: Array<{ emitter: EventEmitter; end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }> = []
  const configs: ConnectConfig[] = []
  const pendingExec: Array<(error: Error | undefined, channel?: FakeExecChannel) => void> = []
  const pendingReady: Array<() => void> = []
  let readyReleased = !options.deferReady
  let securityContextKey = "profile-and-credential-hash"
  let knownHostKeyFingerprint: string | undefined
  let connectFailure = options.connectFailure
  let resolveFailure = options.resolveFailure
  let storedFingerprint = options.storedFingerprint
  let nextFingerprint = options.nextFingerprint
  let inspection = options.inspection
  let hostKeyInspectionFailure: Error | undefined
  let resolveCalls = 0
  let retryResolutionSignal: AbortSignal | undefined
  let releaseRetryResolution: (() => void) | undefined
  let signalRetryResolution: (() => void) | undefined
  const retryResolution = new Promise<void>((resolve) => { releaseRetryResolution = resolve })
  const retryResolutionStarted = new Promise<void>((resolve) => { signalRetryResolution = resolve })
  const createClient = (): Client => {
    const emitter = new EventEmitter()
    const end = vi.fn()
    const destroy = vi.fn()
    const client = {
      connect: (config: ConnectConfig) => {
        configs.push(config)
        if (options.connectThrow) throw options.connectThrow
        if (connectFailure) {
          queueMicrotask(() => emitter.emit("error", connectFailure))
          return
        }
        const hostVerifier = config.hostVerifier as HostFingerprintVerifier | undefined
        if (hostVerifier) {
          const verify = (accepted: boolean) => {
            if (!accepted) return
            if (readyReleased) {
              emitter.emit("ready")
            } else {
              pendingReady.push(() => emitter.emit("ready"))
            }
          }
          const result = hostVerifier(nextFingerprint ?? "fingerprint-a", verify)
          if (result !== undefined) verify(result)
        } else {
          queueMicrotask(() => emitter.emit("ready"))
        }
      },
      exec: (command: string, callback: (error: Error | undefined, channel?: FakeExecChannel) => void) => {
        void command
        pendingExec.push(callback)
      },
      end,
      destroy,
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter)
    }
    clients.push({ emitter, end, destroy })
    return client as unknown as Client
  }
  const managerOptions: SshConnectionManagerOptions = {
    createClient,
    scheduler,
    random: () => 0.5,
    maxRetryAttempts: options.maxRetryAttempts,
    resolve: options.resolve ?? (async (request) => {
      resolveCalls += 1
      if (options.deferRetryResolution && resolveCalls > 1) {
        retryResolutionSignal = request.signal
        signalRetryResolution?.()
        await retryResolution
      }
      if (resolveFailure) throw resolveFailure
      return {
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: options.authMethod ?? "agent",
        ...(options.identityFile ? { identityFile: options.identityFile } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        readyTimeoutMs: options.readyTimeoutMs ?? 15_000,
        keepaliveSeconds: options.keepaliveSeconds,
        securityContextKey,
        ...(knownHostKeyFingerprint ? { knownHostKeyFingerprint } : {})
      }
    }),
    inspectHostKey: options.inspectHostKey ?? (async (_request, fingerprint) => {
      if (hostKeyInspectionFailure) throw hostKeyInspectionFailure
      if (storedFingerprint) {
        return {
          status: "changed" as const,
          storedFingerprint,
          receivedFingerprint: nextFingerprint ?? fingerprint
        }
      }
      if (inspection === "unknown") return { status: "unknown" as const, fingerprint }
      return { status: "match" as const, fingerprint }
    }),
    promptForHostKey: options.promptForHostKey ?? (async () => false),
    trustHostKey: options.trustHostKey,
    replaceHostKey: options.replaceHostKey,
    onEvent: (event) => events.push(event),
    readPrivateKey: options.readPrivateKey
  }
  const manager = new SshConnectionManager(managerOptions)
  return {
    clients,
    configs,
    events,
    manager,
    scheduler,
    request: { hostId: "host-a" },
    setSecurityContext: (next: string) => { securityContextKey = next },
    setKnownHostKey: (next: string | undefined) => { knownHostKeyFingerprint = next },
    setNextFingerprint: (next: string) => { nextFingerprint = next },
    setConnectFailure: (next: Error | undefined) => { connectFailure = next },
    setResolveFailure: (next: Error | undefined) => { resolveFailure = next },
    setHostKeyChange: (stored: string, received: string) => {
      storedFingerprint = stored
      nextFingerprint = received
      inspection = undefined
    },
    setHostKeyUnknown: () => {
      storedFingerprint = undefined
      inspection = "unknown"
    },
    setHostKeyInspectionFailure: (next: Error | undefined) => {
      hostKeyInspectionFailure = next
    },
    releaseReady: () => {
      readyReleased = true
      for (const ready of pendingReady.splice(0)) ready()
    },
    resolveCallCount: () => resolveCalls,
    resolveNextExec: () => {
      const callback = pendingExec.shift()
      if (!callback) throw new Error("No pending exec operation")
      const channel = createFakeExecChannel()
      callback(undefined, channel)
      return channel
    },
    failNextExec: (error: Error) => {
      const callback = pendingExec.shift()
      if (!callback) throw new Error("No pending exec operation")
      callback(error)
    },
    updateRetryPolicy: (update: { autoReconnect: boolean; reconnectMode: "limited" | "continuous" }) => manager.updateRetryPolicy(update),
    releaseRetryResolution: () => releaseRetryResolution?.(),
    retryResolutionSignal: () => retryResolutionSignal,
    waitForRetryResolution: async () => retryResolutionStarted
  }
}

function resolvedForOwnerTest(): ResolvedConnectionRequest {
  return {
    host: "127.0.0.1", port: 22, username: "rock", authMethod: "agent",
    readyTimeoutMs: 15_000, securityContextKey: "owner-lifecycle"
  }
}

function createFakeExecChannel(): FakeExecChannel {
  const emitter = new EventEmitter()
  const stderr = new EventEmitter()
  return {
    emitter,
    stderr,
    close: vi.fn(),
    end: vi.fn(),
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter)
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (condition()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("Timed out waiting for the expected connection state")
}
