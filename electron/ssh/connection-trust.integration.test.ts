import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { SshConnectionManager, type ConnectionEvent, type ResolvedConnectionRequest } from "./connection-manager"
import { JsonHostKeyStore } from "./host-key-store"
import { inspectHostKey } from "./host-keys"
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME, type SshTestServer } from "./test-fixtures/ssh-server"

const owner = { webContentsId: 31, rendererGeneration: 1 }
const connections: SshConnectionManager[] = []
const fixtures: SshTestServer[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(connections.splice(0).map((manager) => manager.releaseOwner(owner)))
  for (const fixture of fixtures.splice(0)) {
    await fixture.close()
    expect(fixture.resourceSnapshot()).toMatchObject({ clients: 0, sessions: 0, shells: 0, forwards: 0 })
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function request(port: number): ResolvedConnectionRequest {
  return {
    host: "127.0.0.1", port, username: TEST_USERNAME, authMethod: "password", password: TEST_PASSWORD,
    readyTimeoutMs: 2_000, securityContextKey: "trust-integration"
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for Host Key integration event")
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

describe("real SSH Host Key lifetime", () => {
  it("does not persist a late approval after an SFTP owner is released", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const directory = await mkdtemp(join(tmpdir(), "rocker-trust-integration-"))
    directories.push(directory)
    const hostKeys = new JsonHostKeyStore(join(directory, "host-keys.json"))
    let approve!: (value: boolean) => void
    let promptStarted = false
    const approval = new Promise<boolean>((resolve) => { approve = resolve })
    const events: ConnectionEvent[] = []
    const manager = new SshConnectionManager({
      resolve: async () => request(fixture.port),
      hostKeys,
      promptForHostKey: () => { promptStarted = true; return approval },
      onEvent: (event) => events.push(event)
    })
    connections.push(manager)
    const pending = manager.acquire({ hostId: "fixture", owner, kind: "sftp" })
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    try {
      await waitFor(() => promptStarted)
      await manager.releaseOwner(owner)
      await rejected
      await waitFor(() => fixture.resourceSnapshot().clients === 0)

      approve(true)
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(await hostKeys.entries()).toEqual([])
      expect(await hostKeys.auditEntries()).toEqual([])
      expect(events.some((event) => event.kind === "ready")).toBe(false)
      expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0 })
    } finally {
      approve(false)
      await manager.releaseOwner(owner)
      await pending.catch(() => undefined)
    }
  })

  it("allows an established transport to exchange keys again without reconnecting", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    let rekey!: () => Promise<void>
    fixture.server.on("connection", (connection) => {
      rekey = () => new Promise<void>((resolve) => connection.rekey(resolve))
    })
    const directory = await mkdtemp(join(tmpdir(), "rocker-trust-integration-"))
    directories.push(directory)
    const hostKeys = new JsonHostKeyStore(join(directory, "host-keys.json"))
    const events: ConnectionEvent[] = []
    let inspections = 0
    let prompts = 0
    const manager = new SshConnectionManager({
      resolve: async () => request(fixture.port),
      hostKeys,
      inspectHostKey: async (resolved, fingerprint) => {
        inspections += 1
        return inspectHostKey(hostKeys, resolved.host, resolved.port, fingerprint)
      },
      promptForHostKey: async () => { prompts += 1; return true },
      onEvent: (event) => events.push(event)
    })
    connections.push(manager)
    const lease = await manager.acquire({ hostId: "fixture", owner, kind: "forward" })

    await rekey()

    expect(inspections).toBe(2)
    expect(prompts).toBe(1)
    expect(events.filter((event) => event.kind === "ready")).toHaveLength(1)
    expect(manager.transportGenerationForConnection(lease.connectionId)).toBe(1)
    expect(fixture.connectionCount).toBe(1)
    expect(await hostKeys.auditEntries()).toHaveLength(1)
  })

  it("stops a real rekey rejection without scheduling network recovery", async () => {
    const fixture = await createSshTestServer()
    fixtures.push(fixture)
    const serverErrors: Error[] = []
    let rekey!: () => void
    fixture.server.on("connection", (connection) => {
      connection.on("error", (error) => serverErrors.push(error))
      rekey = () => connection.rekey()
    })
    const directory = await mkdtemp(join(tmpdir(), "rocker-trust-integration-"))
    directories.push(directory)
    const hostKeys = new JsonHostKeyStore(join(directory, "host-keys.json"))
    const events: ConnectionEvent[] = []
    let prompts = 0
    const manager = new SshConnectionManager({
      resolve: async () => request(fixture.port),
      hostKeys,
      promptForHostKey: async () => { prompts += 1; return prompts === 1 },
      onEvent: (event) => events.push(event)
    })
    connections.push(manager)
    const lease = await manager.acquire({ hostId: "fixture", owner, kind: "forward" })
    const [stored] = await hostKeys.entries()
    await hostKeys.replace(stored.host, stored.port, stored.fingerprint, "f".repeat(64))

    rekey()
    await waitFor(() => events.some((event) => event.kind === "failed"))

    expect(events.at(-1)).toMatchObject({ kind: "failed", connectionId: lease.connectionId, reason: "host-key-changed" })
    expect(events.some((event) => event.kind === "retrying")).toBe(false)
    expect(prompts).toBe(2)
    expect(fixture.connectionCount).toBe(1)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
    await waitFor(() => fixture.resourceSnapshot().clients === 0)
    expect(serverErrors).toMatchObject([{ message: "KEY_EXCHANGE_FAILED", code: 3 }])
  })
})
