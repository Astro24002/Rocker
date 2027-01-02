import { expect, it, vi } from 'vitest'
import { defaultSettings } from '../storage/settings-store'
import { type AuthPromptHandler } from './auth-prompts'
import { SshConnectionManager } from './connection-manager'
import { createConnectionResolver } from './connection-resolver'
import { TerminalSessionManager } from './terminal-session-manager'
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME } from './test-fixtures/ssh-server'
import type { TerminalSessionEvent } from './types'

it('separates cancelled, unavailable and successful fallback from transient probe, PF and SFTP passwords', async () => {
  const fixture = await createSshTestServer({ advertisePassword: true })
  const owner = { webContentsId: 11, rendererGeneration: 1 }
  const profile = {
    id: 'fixture', name: 'Fixture', host: '127.0.0.1', port: fixture.port, username: TEST_USERNAME,
    favorite: false, notes: '', authMethod: 'privateKey' as const, identityFile: 'fixture-key'
  }
  const password = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('private detail')).mockResolvedValue(TEST_PASSWORD)
  const prompt = vi.fn<AuthPromptHandler>()
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('Dismissed'))
    .mockImplementation(async (_, question) => question.purpose === 'confirm-password' ? [] : [TEST_PASSWORD])
  const connections = new SshConnectionManager({
    resolve: createConnectionResolver({
      hosts: { list: async () => [profile] }, settings: { get: async () => defaultSettings },
      credentials: { get: async (_, kind) => kind === 'password' ? password() : undefined },
      hostKeys: { get: async () => undefined }
    }),
    readPrivateKey: async () => { throw new Error('Missing fixture key') },
    inspectHostKey: async (_, fingerprint) => ({ status: 'match', fingerprint }),
    promptForHostKey: async () => false, promptForAuth: prompt
  })
  const events: TerminalSessionEvent[] = []
  const savePassword = vi.fn()
  const sessions = new TerminalSessionManager({ connections, savePassword, onEvent: ({ event }) => events.push(event) })
  const request = { owner, hostId: profile.id }
  const terminal = { ...request, sessionId: '11111111-1111-4111-8111-111111111111', cols: 80, rows: 24 }
  try {
    await expect(sessions.open(terminal)).rejects.toMatchObject({ reason: 'configuration' })
    expect(events.at(-1)).toMatchObject({ state: 'error', reason: 'configuration' })
    expect(JSON.stringify(events)).not.toContain('private detail')
    await sessions.close(terminal.sessionId)
    await expect(sessions.open(terminal)).rejects.toMatchObject({ reason: 'cancelled' })
    expect(events.at(-1)).toMatchObject({ state: 'disconnected', reason: 'cancelled' })
    expect(sessions.activeSessions()).toEqual([])
    expect(password).toHaveBeenCalledOnce()
    await sessions.close(terminal.sessionId)
    await expect(sessions.open(terminal)).resolves.toMatchObject({ state: 'connected' })
    await sessions.close(terminal.sessionId)
    await expect(connections.testConnection(request)).resolves.toMatchObject({ status: 'reachable' })
    for (const kind of ['forward', 'sftp'] as const) {
      const lease = await connections.acquire({ ...request, kind })
      await connections.release(lease.id)
    }
    expect(prompt.mock.calls.map(([, question]) => question.purpose)).toEqual([
      'confirm-password', 'confirm-password', 'confirm-password',
      'key-password-fallback', 'key-password-fallback', 'key-password-fallback'
    ])
    expect(password).toHaveBeenCalledTimes(2)
    expect(savePassword).not.toHaveBeenCalled()
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, pendingRequests: 0, retryTimers: 0 })
  } finally {
    await sessions.releaseOwner(owner)
    await connections.releaseOwner(owner)
    await fixture.close()
  }
})
