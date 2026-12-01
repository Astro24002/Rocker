import { setImmediate as nextTurn } from "node:timers/promises"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "ssh2"
import { expect, it, vi } from "vitest"
import { SshConnectionManager, type ConnectionEvent, type ResolvedConnectionRequest, type RetryScheduler } from "./connection-manager"
import { createConnectionResolver } from "./connection-resolver"
import { JsonHostKeyStore } from "./host-key-store"
import { HostStore } from "../storage/host-store"
import { SettingsStore } from "../storage/settings-store"
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME } from "./test-fixtures/ssh-server"

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for transport cleanup")
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

it("closes the failed real transport before recovery while another window continues executing commands", async () => {
  const fixture = await createSshTestServer()
  const owner = { webContentsId: 41, rendererGeneration: 1 }
  const otherOwner = { webContentsId: 42, rendererGeneration: 1 }
  const clients: Client[] = []
  const events: ConnectionEvent[] = []
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  const scheduler: RetryScheduler = {
    schedule: (_delay, action) => { const id = ++nextTimer; timers.set(id, action); return id },
    cancel: (id) => { timers.delete(id) }
  }
  const retry = (): void => {
    const next = timers.entries().next().value
    if (!next) throw new Error("No retry was scheduled")
    timers.delete(next[0])
    next[1]()
  }
  const manager = new SshConnectionManager({
    createClient: () => { const client = new Client(); clients.push(client); return client },
    scheduler,
    resolve: async () => ({
      host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD,
      authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "transport-cleanup-integration"
    }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => false,
    onEvent: (event) => events.push(event)
  })
  try {
    const terminal = await manager.acquire({ hostId: "fixture", owner, kind: "terminal" })
    const forward = await manager.acquire({ hostId: "fixture", owner, kind: "forward" })
    const other = await manager.acquire({ hostId: "fixture", owner: otherOwner, kind: "sftp" })
    expect(forward.connectionId).toBe(terminal.connectionId)
    expect(fixture.resourceSnapshot().clients).toBe(2)

    // Emit an error while its TCP socket is still open, rather than dropping it.
    clients[0].emit("error", new Error("Network unavailable"))
    await waitFor(() => fixture.resourceSnapshot().clients === 1)
    expect(timers.size).toBe(1)
    expect(await manager.execOnConnection(other.connectionId, "echo still-alive")).toBe("ok\n")

    retry()
    await waitFor(() => events.some((event) => event.kind === "ready" && event.connectionId === terminal.connectionId && event.transportGeneration === 2))
    expect(fixture.resourceSnapshot().clients).toBe(2)
    expect(clients).toHaveLength(3)
    expect(timers.size).toBe(0)

    await manager.release(terminal.id)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 2, leases: 2 })
    await manager.release(forward.id)
    await waitFor(() => fixture.resourceSnapshot().clients === 1)
    expect(await manager.execOnConnection(other.connectionId, "echo after-close")).toBe("ok\n")
    await nextTurn()
    expect(events.filter((event) => event.kind === "lost")).toHaveLength(1)
  } finally {
    await manager.releaseOwner(owner)
    await manager.releaseOwner(otherOwner)
    await waitFor(() => fixture.resourceSnapshot().clients === 0).finally(() => fixture.close())
    expect(timers.size).toBe(0)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0, connectingTransports: 0 })
  }
}, 15_000)

it.each(["acquire", "probe"] as const)("cancels initial %s configuration on owner release without opening a late real transport", async (operation) => {
  const fixture = await createSshTestServer()
  const owner = { webContentsId: 45, rendererGeneration: 1 }
  const otherOwner = { webContentsId: 46, rendererGeneration: 1 }
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  let signal: AbortSignal | undefined
  let clients = 0
  const manager = new SshConnectionManager({
    createClient: () => { clients += 1; return new Client() },
    resolve: async (request) => {
      if (request.owner.webContentsId === owner.webContentsId) {
        signal = request.signal
        await gate
      }
      return {
        host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD,
        authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "initial-owner-integration"
      }
    },
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => false
  })
  const pending = operation === "acquire"
    ? manager.acquire({ hostId: "fixture", owner, kind: "forward" }).then(
      () => "reachable", (error: unknown) => error instanceof Error && "reason" in error ? error.reason : "unknown")
    : manager.testConnection({ hostId: "fixture", owner }).then((result) => result.status === "failed" ? result.reason : "reachable")
  try {
    const other = await manager.acquire({ hostId: "fixture", owner: otherOwner, kind: "terminal" })
    expect(manager.resourceSnapshot().pendingRequests).toBe(1)
    await manager.releaseOwner(owner)
    expect(await pending).toBe("cancelled")
    expect(signal?.aborted).toBe(true)
    expect(await manager.execOnConnection(other.connectionId, "echo before-late-result")).toBe("ok\n")
    finish()
    await nextTurn()
    expect(clients).toBe(1)
    expect(fixture.connectionCount).toBe(1)
    expect(await manager.execOnConnection(other.connectionId, "echo after-late-result")).toBe("ok\n")
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, pendingRequests: 0 })
  } finally {
    finish()
    await pending
    await manager.releaseOwner(owner)
    await manager.releaseOwner(otherOwner)
    await waitFor(() => fixture.resourceSnapshot().clients === 0).finally(() => fixture.close())
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, pendingRequests: 0 })
  }
}, 15_000)

it("closes a real probe waiting for Host Key approval when its window disappears", async () => {
  const fixture = await createSshTestServer()
  const owner = { webContentsId: 47, rendererGeneration: 1 }
  const otherOwner = { webContentsId: 48, rendererGeneration: 1 }
  let holdApproval = false
  let approve!: (value: boolean) => void
  let markPrompt!: () => void
  const approval = new Promise<boolean>((resolve) => { approve = resolve })
  const prompted = new Promise<void>((resolve) => { markPrompt = resolve })
  const trust = vi.fn(async () => undefined)
  const manager = new SshConnectionManager({
    resolve: async () => ({
      host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD,
      authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "probe-owner-integration"
    }),
    inspectHostKey: async (_request, fingerprint) => ({ status: holdApproval ? "unknown" : "match", fingerprint }),
    promptForHostKey: async () => { markPrompt(); return approval },
    trustHostKey: trust
  })
  try {
    const other = await manager.acquire({ hostId: "fixture", owner: otherOwner, kind: "sftp" })
    holdApproval = true
    const pending = manager.testConnection({ hostId: "fixture", owner })
    await prompted
    expect(fixture.resourceSnapshot().clients).toBe(2)
    await manager.releaseWebContents(owner.webContentsId)
    await expect(pending).resolves.toEqual({ status: "failed", reason: "cancelled" })
    await waitFor(() => fixture.resourceSnapshot().clients === 1)
    approve(true)
    await nextTurn()
    expect(trust).not.toHaveBeenCalled()
    expect(await manager.execOnConnection(other.connectionId, "echo probe-isolated")).toBe("ok\n")
    expect(manager.resourceSnapshot().pendingRequests).toBe(0)
  } finally {
    approve(false)
    await manager.releaseOwner(owner)
    await manager.releaseOwner(otherOwner)
    await waitFor(() => fixture.resourceSnapshot().clients === 0).finally(() => fixture.close())
  }
}, 15_000)

it("cancels retry configuration before another credential read while a different window stays connected", async () => {
  const fixture = await createSshTestServer()
  const directory = await mkdtemp(join(tmpdir(), "rocker-resolution-integration-"))
  const owner = { webContentsId: 43, rendererGeneration: 1 }
  const otherOwner = { webContentsId: 44, rendererGeneration: 1 }
  const hosts = new HostStore(join(directory, "hosts.json"))
  const settings = new SettingsStore(join(directory, "settings.json"))
  const hostKeys = new JsonHostKeyStore(join(directory, "host-keys.json"))
  const credential = vi.fn(async () => TEST_PASSWORD)
  const clients: Client[] = []
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  let holdSettings = false
  let finishSettings!: () => void
  let markStarted!: () => void
  const gate = new Promise<void>((resolve) => { finishSettings = resolve })
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  const resolveConfiguration = createConnectionResolver({
    hosts,
    settings: {
      get: async () => {
        if (holdSettings) { markStarted(); await gate }
        return settings.get()
      }
    },
    hostKeys,
    credentials: { get: credential }
  })
  let retryResolution: Promise<ResolvedConnectionRequest> | undefined
  let retrySignal: AbortSignal | undefined
  const manager = new SshConnectionManager({
    createClient: () => { const client = new Client(); clients.push(client); return client },
    scheduler: {
      schedule: (_delay, action) => { const id = ++nextTimer; timers.set(id, action); return id },
      cancel: (id) => { timers.delete(id) }
    },
    resolve: (request) => {
      const result = resolveConfiguration(request)
      if (holdSettings && request.owner.webContentsId === owner.webContentsId) {
        retryResolution = result
        retrySignal = request.signal
      }
      return result
    },
    hostKeys,
    promptForHostKey: async () => true
  })
  try {
    await hosts.save({
      id: "fixture", name: "G11", host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME,
      authMethod: "password", favorite: false, notes: ""
    })
    const lease = await manager.acquire({ hostId: "fixture", owner, kind: "forward" })
    const other = await manager.acquire({ hostId: "fixture", owner: otherOwner, kind: "sftp" })
    const credentialReads = credential.mock.calls.length
    holdSettings = true
    clients[0].emit("error", new Error("Network unavailable"))
    manager.retryNow(lease.connectionId)
    await started

    await manager.releaseOwner(owner)

    expect(retrySignal?.aborted).toBe(true)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, readyWaiters: 0, retryTimers: 0 })
    expect(await manager.execOnConnection(other.connectionId, "echo while-cancelled")).toBe("ok\n")
    finishSettings()
    await expect(retryResolution).rejects.toMatchObject({ reason: "cancelled" })
    await nextTurn()
    expect(credential).toHaveBeenCalledTimes(credentialReads)
    expect(clients).toHaveLength(2)
    expect(fixture.connectionCount).toBe(2)
    expect(timers.size).toBe(0)
    expect(await manager.execOnConnection(other.connectionId, "echo after-cancelled")).toBe("ok\n")
  } finally {
    finishSettings()
    await manager.releaseOwner(owner)
    await manager.releaseOwner(otherOwner)
    await retryResolution?.catch(() => undefined)
    try { await waitFor(() => fixture.resourceSnapshot().clients === 0) } finally {
      await fixture.close()
      await rm(directory, { recursive: true, force: true })
    }
  }
}, 15_000)
