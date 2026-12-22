import { afterEach, describe, expect, it, vi } from "vitest"
import { connect } from "node:net"
import { once } from "node:events"
import { ForwardingManager } from "../ports/forwarding-manager"
import { HandshakeBudget } from "./connection-config"
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME, type SshTestServer } from "./test-fixtures/ssh-server"
import { createConnectionResolver } from "./connection-resolver"
import { SshConnectionManager } from "./connection-manager"
import { defaultSettings } from "../storage/settings-store"
import { SftpManager } from "../sftp/sftp-manager"
import type { HostProfile } from "../storage/types"
import { AuthPrompts, type AuthEvent } from "./auth-prompts"

const owner = { webContentsId: 1, rendererGeneration: 1 }
const fixtures: SshTestServer[] = []
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release()
  for (const server of fixtures.splice(0).reverse()) await server.close()
})

async function setup(count: number, interactive: "only" | "after-primary", maxRetryAttempts = 0) {
  const servers = [await createSshTestServer({ challenge: interactive === "only" ? "only" : "mfa", forwardingMode: () => "echo" })]
  fixtures.push(...servers)
  for (let i = 0; i < count; i++) {
    const jump = await createSshTestServer({ jumpPort: servers[0].port })
    servers.unshift(jump)
    fixtures.push(jump)
  }
  const hosts: HostProfile[] = servers.map(({ port }, i) => ({
    id: String(i), name: String(i), host: "127.0.0.1", port, username: TEST_USERNAME, authMethod: "password", favorite: false, notes: "",
    ssh: { version: 1, jumpHostIds: i ? [String(i - 1)] : [], ...(i === count ? { interactive } : {}) }
  }))
  const trusted = new Map<string, string>()
  const hostKeys = {
    get: async (host: string, port: number) => trusted.get(host + ":" + port),
    trust: async (host: string, port: number, fingerprint: string) => { trusted.set(host + ":" + port, fingerprint) }
  }
  const resolve = createConnectionResolver({ hosts: { list: async () => hosts }, credentials: { get: async () => TEST_PASSWORD },
    settings: { get: async () => defaultSettings }, hostKeys })
  const prompt = vi.fn(async (_owner, question) => question.prompts.length === 2 ? [TEST_USERNAME, "fixture-code"] : ["done"])
  const trust = vi.fn(async () => true)
  const manager = new SshConnectionManager({ resolve, hostKeys, promptForHostKey: trust, promptForAuth: prompt, maxRetryAttempts })
  cleanup.push(() => manager.releaseOwner(owner))
  return { servers, manager, trusted, trust, prompt, hosts, request: { hostId: String(count), owner, kind: "terminal" as const } }
}

describe("SSH routes and keyboard authentication", () => {
  it("pauses the network deadline only while waiting for user input", async () => {
    vi.useFakeTimers()
    try {
      const fail = vi.fn()
      const budget = new HandshakeBudget(new AbortController().signal, 1000, fail)
      vi.advanceTimersByTime(750)
      await budget.prompt(async () => { vi.advanceTimersByTime(5000); return ["answer"] })
      expect(budget.remaining).toBe(115000)
      vi.advanceTimersByTime(249)
      expect(fail).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(fail).toHaveBeenCalledWith(expect.objectContaining({ reason: "timeout" }))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([0, 1, 2, 3])("authenticates through %i hops, reuses a verified leaf and probes a fresh chain", async count => {
    const { servers, manager, trusted, prompt, request } = await setup(count, count ? "after-primary" : "only")
    const lease = await manager.acquire(request)
    const files = new SftpManager(manager)
    cleanup.push(() => files.releaseOwner(owner))
    const workspace = await files.open("files", request.hostId, owner)
    expect(workspace.connectionId).toBe(lease.connectionId)
    expect((await files.list("files", "/", owner)).entries.length).toBeGreaterThan(0)
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(trusted.size).toBe(count + 1)
    expect([...trusted.keys()].filter(key => key.includes(" via "))).toHaveLength(count)
    expect(await manager.testConnection(request)).toMatchObject({ status: "reachable" })
    expect(prompt).toHaveBeenCalledTimes(4)
    for (const server of servers) expect(server.connectionCount).toBe(2)
    const forwarding = new ForwardingManager(manager)
    cleanup.push(() => forwarding.releaseOwner(owner))
    const rule = await forwarding.start(lease.connectionId, {
      localAddress: "127.0.0.1", localPort: 0, remoteAddress: "127.0.0.1", remotePort: 3000
    }, owner)
    await manager.release(lease.id)
    await files.releaseOwner(owner)
    expect(manager.resourceSnapshot().leases).toBe(1)
    const socket = connect(rule.localPort, "127.0.0.1")
    try {
      socket.setTimeout(3000, () => socket.destroy(new Error("Forward timeout")))
      const reply = once(socket, "data")
      socket.write("through-route")
      expect((await reply)[0].toString()).toBe("through-route")
    } finally {
      socket.destroy()
    }
    await forwarding.releaseOwner(owner)
    await vi.waitFor(() => expect(servers.every(server => server.resourceSnapshot().clients === 0)).toBe(true))
  }, 15000)

  it("shares one MFA prompt sequence when opening two consumers of a previously trusted chain", async () => {
    const { servers, manager, prompt, request } = await setup(1, "after-primary")
    expect(await manager.testConnection(request)).toMatchObject({ status: "reachable" })
    prompt.mockClear()
    const [terminal, files] = await Promise.all([
      manager.acquire(request), manager.acquire({ ...request, kind: "sftp" })
    ])
    expect(files.connectionId).toBe(terminal.connectionId)
    expect(prompt).toHaveBeenCalledTimes(2)
    for (const server of servers) expect(server.connectionCount).toBe(2)
  })

  it("rebuilds the whole route after losing the first jump and reauthenticates the target", async () => {
    const { servers, manager, prompt, request } = await setup(2, "after-primary", 1)
    const lease = await manager.acquire(request)
    servers[0].dropTransports()
    await vi.waitFor(() => {
      manager.retryNow(lease.connectionId)
      expect(manager.transportGenerationForConnection(lease.connectionId)).toBe(2)
    }, { timeout: 5000 })
    expect(prompt).toHaveBeenCalledTimes(4)
    for (const server of servers) expect(server.connectionCount).toBe(2)
    await manager.release(lease.id)
    await vi.waitFor(() => expect(servers.every(server => server.resourceSnapshot().clients === 0)).toBe(true))
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
  }, 10000)

  it.each([0, 1])("requires fresh trust after forgetting a live target behind %i hops", async count => {
    const { servers, manager, trusted, trust, request } = await setup(count, "only")
    const first = await manager.acquire(request)
    const target = [...trusted.keys()].find(key => key.endsWith(":" + servers[count].port))!
    expect(trusted.delete(target)).toBe(true)
    const rejected: Error[] = []
    servers[count].server.once("connection", client => client.on("error", error => rejected.push(error)))
    trust.mockClear().mockResolvedValue(false)
    await expect(manager.acquire({ ...request, kind: "sftp" })).rejects.toMatchObject({ reason: "host-key-rejected" })
    expect(trust).toHaveBeenCalledTimes(1)
    expect(trusted.has(target)).toBe(false)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    expect(await manager.execOnConnection(first.connectionId, "echo alive")).toBe("ok\n")
    for (const error of rejected) expect(error.message).toBe("KEY_EXCHANGE_FAILED")
  })

  it("rejects a changed intermediate key before reaching the target, even with a live sibling", async () => {
    const { servers, manager, trusted, trust, request } = await setup(2, "only")
    const first = await manager.acquire(request)
    const key = [...trusted.keys()].find(key => key.endsWith(":" + servers[1].port))!
    trusted.set(key, "b".repeat(64))
    trust.mockResolvedValue(false)
    await expect(manager.acquire(request)).rejects.toMatchObject({ reason: "host-key-changed" })
    expect(servers[2].connectionCount).toBe(1)
    expect(manager.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    expect(manager.transportGenerationForConnection(first.connectionId)).toBe(1)
    await manager.release(first.id)
  })

  it("never tries the target directly on jump refusal or invalid references", async () => {
    const { servers, manager, hosts, request } = await setup(1, "only")
    hosts[1].host = "localhost"
    expect(await manager.testConnection(request)).toMatchObject({ status: "failed" })
    hosts[0].ssh = { version: 1, jumpHostIds: ["1"] }
    expect(await manager.testConnection(request)).toEqual({ status: "failed", reason: "configuration" })
    expect(servers[1].connectionCount).toBe(0)
  })

  it("binds replies to owner, generation, expiry, question count and cancellation", async () => {
    const events: AuthEvent[] = []
    const broker = new AuthPrompts((_, event) => { events.push(event); return true })
    const controller = new AbortController()
    const question = { target: "box", title: "", instructions: "", connectionId: "a", generation: 1,
      prompts: [{ prompt: "Code", echo: false }], expires: Date.now() + 5000 }
    const first = broker.ask(owner, question, controller.signal)
    const id = events[0].id
    expect(broker.answer({ ...owner, rendererGeneration: 2 }, id, ["a"])).toBe(false)
    expect(broker.answer(owner, id, [])).toBe(false)
    expect(broker.answer(owner, id, ["a"])).toBe(true)
    expect(await first).toEqual(["a"])
    expect(broker.answer(owner, id, ["a"])).toBe(false)
    const second = broker.ask(owner, question, controller.signal)
    controller.abort()
    await expect(second).rejects.toMatchObject({ reason: "cancelled" })
    await expect(broker.ask(owner, { ...question, expires: 0 }, new AbortController().signal)).rejects.toMatchObject({ reason: "cancelled" })
    expect(events.at(-1)?.question).toBeUndefined()
  })
})
