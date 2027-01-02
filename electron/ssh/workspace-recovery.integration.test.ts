import { expect, it, vi } from 'vitest'
import { PortService } from '../ports/port-service'
import { SftpManager } from '../sftp/sftp-manager'
import { SshConnectionManager } from './connection-manager'
import { TerminalSessionManager } from './terminal-session-manager'
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME } from './test-fixtures/ssh-server'

const owner = { webContentsId: 82, rendererGeneration: 1 }
const sessionId = '11111111-1111-4111-8111-111111111111'
const hostId = 'fixture'

async function setup() {
  const fixture = await createSshTestServer({
    sftpFiles: { '/project/demo.txt': 'ok' },
    execOutput: 'LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=42,fd=1))\n'
  })
  let password = TEST_PASSWORD
  const connections = new SshConnectionManager({
    maxRetryAttempts: 0,
    resolve: async () => ({
      host: '127.0.0.1', port: fixture.port, username: TEST_USERNAME, password,
      authMethod: 'password', securityContextKey: 'recovery', readyTimeoutMs: 3000
    }),
    inspectHostKey: async (_, fingerprint) => ({ status: 'match', fingerprint }),
    promptForHostKey: async () => false
  })
  const terminal = new TerminalSessionManager({ connections })
  const history = vi.fn()
  const files = new SftpManager(connections, history)
  const ports = new PortService(connections, history)
  const cleanup = async () => {
    try {
      await Promise.all([terminal.releaseOwner(owner), files.releaseOwner(owner), ports.releaseOwner(owner)])
    } finally {
      await connections.releaseOwner(owner)
      await fixture.close()
    }
  }
  return { connections, terminal, history, files, ports, fixture, cleanup, setPassword: (value: string) => { password = value } }
}

it.each(['files', 'ports'] as const)('recovers %s on the next request after shared SSH recovery ends', async first => {
  const { connections, terminal, history, files, ports, fixture, cleanup } = await setup()
  const reopenFiles = async () => {
    const refresh = () => files.open('files', hostId, owner, 'refresh')
    const [left, right] = await Promise.all([refresh(), refresh()])
    expect(left).toMatchObject({ state: 'ready' })
    expect(right).toEqual(left)
    expect((await files.list('files', '/project', owner)).entries[0].name).toBe('demo.txt')
    return left.connectionId
  }
  const scanPorts = async () => {
    const [service] = await ports.scanWorkspace('ports', owner)
    expect(service.remotePort).toBe(3000)
    expect(connections.ownerForConnection(service.connectionId!)).toEqual(owner)
    return service.connectionId
  }
  try {
    await terminal.open({ sessionId, hostId, owner, cols: 80, rows: 24 })
    const initial = await files.open('files', hostId, owner)
    await ports.openWorkspace('ports', hostId, owner)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 3 })
    fixture.dropTransports()
    await vi.waitFor(() => expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 }))
    expect(terminal.activeSessions()).toEqual([])
    await expect(files.open('files', hostId, owner)).resolves.toMatchObject({ state: 'disconnected' })
    await expect(files.open('files', hostId, { ...owner, rendererGeneration: 2 }, 'refresh')).rejects.toThrow('generation')
    await expect(files.open('files', 'other', owner, 'refresh')).rejects.toThrow('another host')
    expect(fixture.connectionCount).toBe(1)
    const [resume, join] = first === 'files' ? [reopenFiles, scanPorts] : [scanPorts, reopenFiles]
    const current = await resume()
    expect(current).not.toBe(initial.connectionId)
    expect(await join()).toBe(current)
    await terminal.reconnect(sessionId)
    expect(terminal.connectionIdForSession(sessionId)).toBe(current)
    expect(fixture.connectionCount).toBe(2)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 3 })
    await terminal.close(sessionId)
    await files.close('files', owner)
    expect(await scanPorts()).toBe(current)
    await ports.closeWorkspace('ports', owner)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
    const lifetimes = history.mock.calls.map(([lease, , open]) => [lease.id, open])
    expect(lifetimes).toHaveLength(8)
    for (const [id] of lifetimes) expect(lifetimes.filter(([key]) => key === id)).toEqual([[id, true], [id, false]])
  } finally {
    await cleanup()
  }
}, 15_000)

it.each(['files', 'ports'] as const)('allows retry after authentication failure and isolates closing %s during recovery', async closing => {
  const { connections, history, files, ports, fixture, cleanup, setPassword } = await setup()
  const refresh = () => files.open('files', hostId, owner, 'refresh')
  const scan = () => ports.scanWorkspace('ports', owner)
  try {
    await files.open('files', hostId, owner)
    await ports.openWorkspace('ports', hostId, owner)
    fixture.dropTransports()
    await vi.waitFor(() => expect(connections.resourceSnapshot().connections).toBe(0))
    setPassword('wrong-fixture')
    await expect(refresh()).rejects.toMatchObject({ reason: 'authentication' })
    await expect(scan()).rejects.toMatchObject({ reason: 'authentication' })
    expect(history).toHaveBeenCalledTimes(4)
    setPassword(TEST_PASSWORD)
    fixture.holdAuthentication()
    const attempts = Promise.allSettled([refresh(), scan()])
    await vi.waitFor(() => expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 2, readyWaiters: 2 }))
    if (closing === 'files') await files.close('files', owner)
    else await ports.closeWorkspace('ports', owner)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, readyWaiters: 1 })
    fixture.releaseAuthentication()
    const results = await attempts
    expect(results[closing === 'files' ? 0 : 1]).toMatchObject({ status: 'rejected', reason: { reason: 'cancelled' } })
    expect(results[closing === 'files' ? 1 : 0].status).toBe('fulfilled')
    expect(history).toHaveBeenCalledTimes(5)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 1, leases: 1, readyWaiters: 0, retryTimers: 0 })
  } finally {
    fixture.releaseAuthentication()
    await cleanup()
  }
  expect(history).toHaveBeenCalledTimes(6)
  expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0 })
}, 15_000)
