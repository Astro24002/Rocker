import { expect, it, vi } from "vitest"
import { once } from "node:events"
import { connect } from "node:net"
import { releaseResources } from "../application/release-resources"
import { PortService } from "./port-service"
import { ForwardingManager } from "./forwarding-manager"
import { SshConnectionManager } from "../ssh/connection-manager"
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME } from "../ssh/test-fixtures/ssh-server"

it("rejects a truncated scan on TCP loss and reads only the next transport's results on retry", async () => {
  const owner = { webContentsId: 68, rendererGeneration: 1 }
  const output = (port: number) => `LISTEN 0 128 127.0.0.1:${port} 0.0.0.0:*\n`
  const commands: string[] = []
  const fixture = await createSshTestServer({
    onExec(command, channel) {
      commands.push(command)
      if (commands.length === 1) {
        channel.write(output(3000), () => fixture.dropTransports())
        return
      }
      channel.write(output(4000))
      channel.exit(0)
      channel.end()
      channel.close()
    }
  })
  const connections = new SshConnectionManager({
    maxRetryAttempts: 0,
    resolve: async () => ({
      host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD,
      authMethod: "password", readyTimeoutMs: 3000, securityContextKey: "scan-recovery"
    }),
    inspectHostKey: async (_, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => false
  })
  const ports = new PortService(connections)
  try {
    await ports.openWorkspace("pf", "fixture", owner)
    await expect(ports.scanWorkspace("pf", owner)).rejects.toMatchObject({ reason: "network" })
    expect(commands).toEqual(["ss -ltnpeH"])
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
    await expect(ports.scanWorkspace("pf", owner)).resolves.toEqual([
      expect.objectContaining({ remotePort: 4000 })
    ])
    expect(fixture.connectionCount).toBe(2)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
  } finally {
    try { await ports.releaseOwner(owner) } finally {
      try { await connections.releaseOwner(owner) } finally { await fixture.close() }
    }
  }
}, 15_000)

it("continues owner cleanup after a timeout without interrupting another window's forward", async () => {
  const fixture = await createSshTestServer({ forwardingMode: () => "echo" })
  const owner = { webContentsId: 65, rendererGeneration: 1 }
  const otherOwner = { webContentsId: 66, rendererGeneration: 1 }
  const connections = new SshConnectionManager({
    resolve: async () => ({ host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD, authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "cleanup-isolation-test" }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => true
  })
  const forwarding = new ForwardingManager(connections)
  let finish!: () => void
  const stuck = new Promise<void>((resolve) => { finish = resolve })
  let socket: ReturnType<typeof connect> | undefined
  try {
    await connections.acquire({ hostId: "host", owner, kind: "terminal" })
    const otherLease = await connections.acquire({ hostId: "host", owner: otherOwner, kind: "terminal" })
    const forward = await forwarding.start(otherLease.connectionId, { localAddress: "127.0.0.1", localPort: 0, remoteAddress: "127.0.0.1", remotePort: 3000 }, otherOwner)
    const result = await releaseResources([
      { name: "ports", release: () => stuck },
      { name: "forwarding", release: () => forwarding.releaseOwner(owner) },
      { name: "connections", release: () => connections.releaseOwner(owner) }
    ], () => undefined, { timeoutMs: 30 })
    expect(result.failures).toEqual([{ name: "ports", reason: "timeout" }])
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 2 })
    expect(forwarding.get(forward.id)?.status).toBe("forwarding")
    socket = connect(forward.localPort, "127.0.0.1")
    socket.setTimeout(3_000, () => socket?.destroy(new Error("forwarded request timed out")))
    const response = once(socket, "data")
    await once(socket, "connect")
    socket.write("still connected")
    expect((await response)[0].toString()).toBe("still connected")
  } finally {
    finish()
    socket?.destroy()
    try { await forwarding.releaseOwner(otherOwner) } finally {
      try { await connections.releaseOwner(owner); await connections.releaseOwner(otherOwner) } finally { await fixture.close() }
    }
  }
}, 15_000)

it("cancels a pending saved forward without interrupting a shared SSH connection", async () => {
  const fixture = await createSshTestServer()
  fixture.holdAuthentication()
  const owner = { webContentsId: 64, rendererGeneration: 1 }
  const connections = new SshConnectionManager({
    resolve: async () => ({ host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD, authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "pf-pending-test" }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => true
  })
  const forwarding = new ForwardingManager(connections)
  const terminal = connections.acquire({ hostId: "host", owner, kind: "terminal" })
  void terminal.catch(() => undefined)
  const profile = { id: "pending-profile", hostId: "host", name: "Pending", localAddress: "127.0.0.1" as const, localPort: 43125, remoteAddress: "127.0.0.1", remotePort: 3000, autoStart: false, createdAt: "2026-11-04T00:00:00.000Z", updatedAt: "2026-11-04T00:00:00.000Z" }
  const starting = forwarding.startProfile(profile, owner)
  const rejected = expect(starting).rejects.toThrow()
  try {
    await vi.waitFor(() => expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 2 }))
    await forwarding.releaseOwner(owner)
    await rejected
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    expect(forwarding.resourceSnapshot()).toMatchObject({ forwards: 0, listeners: 0 })
    fixture.releaseAuthentication()
    const terminalLease = await terminal
    expect(fixture.connectionCount).toBe(1)
    await connections.release(terminalLease.id)
  } finally {
    try { await forwarding.releaseOwner(owner) } finally {
      try { await connections.releaseOwner(owner) } finally { await fixture.close() }
    }
  }
}, 15_000)

it("opens and scans a PF-only SSH transport, reuses it, and keeps a forwarding lease after the PF page closes", async () => {
  const fixture = await createSshTestServer({ execOutput: 'LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=42,fd=1))\n' })
  const owner = { webContentsId: 61, rendererGeneration: 1 }
  const connections = new SshConnectionManager({
    resolve: async () => ({ host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD, authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "pf-test" }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => true
  })
  const ports = new PortService(connections)
  const forwarding = new ForwardingManager(connections)
  try {
    await ports.openWorkspace("pf", "host", owner)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1 })
    expect(fixture.ptyRequests).toHaveLength(0)
    const discovered = await ports.scanWorkspace("pf", owner)
    expect(discovered).toEqual([expect.objectContaining({ remotePort: 3000, process: "node" })])
    expect(connections.resourceSnapshot().leases).toBe(1)
    const runtime = await forwarding.start(discovered[0].connectionId!, { localAddress: "127.0.0.1", localPort: 0, remoteAddress: "127.0.0.1", remotePort: 3000 }, owner)
    expect(connections.resourceSnapshot().leases).toBe(2)
    expect(fixture.connectionCount).toBe(1)
    await ports.closeWorkspace("pf", owner)
    expect(connections.resourceSnapshot().leases).toBe(1)
    expect(forwarding.get(runtime.id)?.status).toBe("forwarding")
    await forwarding.stop(runtime.id)
    expect(connections.resourceSnapshot().leases).toBe(0)
    await vi.waitFor(() => expect(fixture.resourceSnapshot().clients).toBe(0))
  } finally {
    try { await ports.releaseOwner(owner) } finally {
      try { await forwarding.releaseOwner(owner) } finally {
        try { await connections.releaseOwner(owner) } finally { await fixture.close() }
      }
    }
  }
}, 15_000)

it("closes active clients for one forward while a sibling and SSH lease continue", async () => {
  const fixture = await createSshTestServer({ forwardingMode: () => "echo" })
  const owner = { webContentsId: 63, rendererGeneration: 1 }
  const connections = new SshConnectionManager({
    resolve: async () => ({ host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD, authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "pf-stop-test" }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => true
  })
  const forwarding = new ForwardingManager(connections)
  const sockets: ReturnType<typeof connect>[] = []
  try {
    const terminalLease = await connections.acquire({ hostId: "host", owner, kind: "terminal" })
    const spec = { localAddress: "127.0.0.1", localPort: 0, remoteAddress: "127.0.0.1", remotePort: 3000 }
    const first = await forwarding.start(terminalLease.connectionId, spec, owner)
    const second = await forwarding.start(terminalLease.connectionId, spec, owner)
    const firstSocket = connect(first.localPort, "127.0.0.1")
    const secondSocket = connect(second.localPort, "127.0.0.1")
    sockets.push(firstSocket, secondSocket)
    firstSocket.on("error", () => undefined)
    secondSocket.on("error", () => undefined)
    firstSocket.setTimeout(3_000, () => firstSocket.destroy(new Error("first forwarded connection timed out")))
    secondSocket.setTimeout(3_000, () => secondSocket.destroy(new Error("second forwarded connection timed out")))
    await Promise.all([once(firstSocket, "connect"), once(secondSocket, "connect")])
    const firstResponse = once(firstSocket, "data")
    const secondResponse = once(secondSocket, "data")
    firstSocket.write("first")
    secondSocket.write("second")
    expect((await firstResponse)[0].toString()).toBe("first")
    expect((await secondResponse)[0].toString()).toBe("second")
    const firstClosed = once(firstSocket, "close")
    await forwarding.stop(first.id)
    await firstClosed
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 2 })
    expect(forwarding.get(second.id)?.status).toBe("forwarding")
    const nextResponse = once(secondSocket, "data")
    secondSocket.write("still running")
    expect((await nextResponse)[0].toString()).toBe("still running")
    expect(fixture.connectionCount).toBe(1)
  } finally {
    for (const socket of sockets) socket.destroy()
    try { await forwarding.releaseOwner(owner) } finally {
      try { await connections.releaseOwner(owner) } finally { await fixture.close() }
    }
  }
}, 15_000)

it("keeps the same listener after an SSH channel is refused and forwards when the service returns", async () => {
  let available = false
  let attempts = 0
  const fixture = await createSshTestServer({ forwardingMode: () => { attempts += 1; return available ? "echo" : "reject" } })
  const owner = { webContentsId: 62, rendererGeneration: 1 }
  const connections = new SshConnectionManager({
    resolve: async () => ({ host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, password: TEST_PASSWORD, authMethod: "password", readyTimeoutMs: 2_000, securityContextKey: "pf-recovery-test" }),
    inspectHostKey: async (_request, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => true
  })
  const forwarding = new ForwardingManager(connections)
  try {
    const lease = await connections.acquire({ hostId: "host", owner, kind: "terminal" })
    const forward = await forwarding.start(lease.connectionId, { localAddress: "127.0.0.1", localPort: 0, remoteAddress: "127.0.0.1", remotePort: 3000 }, owner)
    const rejected = connect(forward.localPort, "127.0.0.1")
    rejected.on("error", () => undefined)
    let timedOut = false
    rejected.setTimeout(3_000, () => { timedOut = true; rejected.destroy() })
    await new Promise<void>((resolve) => rejected.once("close", () => resolve()))
    expect(timedOut).toBe(false)
    expect(attempts).toBe(1)
    expect(forwarding.get(forward.id)).toMatchObject({ status: "forwarding", localPort: forward.localPort })

    available = true
    const restored = connect(forward.localPort, "127.0.0.1")
    try {
      restored.setTimeout(3_000, () => restored.destroy(new Error("forwarded request timed out")))
      const response = new Promise<string>((resolve, reject) => {
        restored.once("data", (data) => resolve(data.toString()))
        restored.once("error", reject)
      })
      restored.once("connect", () => restored.write("service restored"))
      expect(await response).toBe("service restored")
      expect(attempts).toBe(2)
      expect(forwarding.get(forward.id)).toMatchObject({ status: "forwarding", localPort: forward.localPort })
      expect(fixture.connectionCount).toBe(1)
    } finally {
      restored.destroy()
    }
  } finally {
    try { await forwarding.releaseOwner(owner) } finally {
      try { await connections.releaseOwner(owner) } finally { await fixture.close() }
    }
  }
}, 15_000)
