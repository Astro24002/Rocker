import { describe, expect, it, vi } from "vitest"
import { createConnectionResolver, type ConnectionResolverDependencies } from "./connection-resolver"
import type { RuntimeOwner } from "../runtime/owner"

const profile = {
  id: "host-a",
  name: "Host A",
  host: "example.test",
  port: 2222,
  username: "rock",
  authMethod: "password" as const,
  favorite: false,
  notes: ""
}
const owner: RuntimeOwner = { webContentsId: 21, rendererGeneration: 1 }

describe("createConnectionResolver", () => {
  it("does not read any store for an already cancelled request", async () => {
    const dependencies = createDependencies()
    const hosts = vi.spyOn(dependencies.hosts, "list")
    const settings = vi.spyOn(dependencies.settings, "get")
    const credentials = vi.spyOn(dependencies.credentials, "get")
    const hostKeys = vi.spyOn(dependencies.hostKeys, "get")
    const controller = new AbortController()
    controller.abort()

    await expect(createConnectionResolver(dependencies)({ hostId: profile.id, owner, kind: "terminal", signal: controller.signal })).rejects.toMatchObject({ reason: "cancelled" })

    expect(hosts).not.toHaveBeenCalled()
    expect(settings).not.toHaveBeenCalled()
    expect(credentials).not.toHaveBeenCalled()
    expect(hostKeys).not.toHaveBeenCalled()
  })

  it.each(["success", "failure"] as const)("does not load credentials after a cancelled settings read returns %s", async (outcome) => {
    const dependencies = createDependencies()
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const original = dependencies.settings.get
    dependencies.settings.get = async () => {
      await gate
      if (outcome === "failure") throw new Error("Private settings failure")
      return original()
    }
    const credentials = vi.spyOn(dependencies.credentials, "get")
    const hostKeys = vi.spyOn(dependencies.hostKeys, "get")
    const controller = new AbortController()
    const pending = createConnectionResolver(dependencies)({ hostId: profile.id, owner, kind: "sftp", signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    controller.abort()
    finish()
    await rejected
    expect(credentials).not.toHaveBeenCalled()
    expect(hostKeys).not.toHaveBeenCalled()
  })

  it.each(["success", "failure"] as const)("does not return late credentials after cancellation and %s", async (outcome) => {
    const dependencies = createDependencies()
    let finish!: () => void
    let markStarted!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    dependencies.credentials.get = async () => {
      markStarted()
      await gate
      if (outcome === "failure") throw new Error("Private credential failure")
      return "private credential"
    }
    const controller = new AbortController()
    const pending = createConnectionResolver(dependencies)({ hostId: profile.id, owner, kind: "forward", signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    await started
    controller.abort()
    finish()
    await rejected
  })

  it("skips the agent lookup when a pending Trust read completes after cancellation", async () => {
    const agentPath = vi.fn(() => "/tmp/ssh-agent")
    const dependencies = createDependencies({ profile: { ...profile, authMethod: "agent" }, agentPath })
    let finish!: () => void
    let markStarted!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    dependencies.hostKeys.get = async () => { markStarted(); await gate; return "SHA256:first-key" }
    const controller = new AbortController()
    const pending = createConnectionResolver(dependencies)({ hostId: profile.id, owner, kind: "terminal", signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" })
    await started
    controller.abort()
    finish()
    await rejected
    expect(agentPath).not.toHaveBeenCalled()
  })

  it("does not return a configuration if the agent lookup cancels its request", async () => {
    const controller = new AbortController()
    const resolve = createConnectionResolver(createDependencies({
      profile: { ...profile, authMethod: "agent" },
      agentPath: () => { controller.abort(); return "/tmp/ssh-agent" }
    }))

    await expect(resolve({ hostId: profile.id, owner, kind: "terminal", signal: controller.signal })).rejects.toMatchObject({ reason: "cancelled" })
  })

  it("derives timeout and reuse context from the current credential and verified Host Key", async () => {
    let password = "first-secret"
    let fingerprint = "SHA256:first-key"
    const resolve = createConnectionResolver(createDependencies({
      credential: () => password,
      fingerprint: () => fingerprint
    }))

    const first = await resolve({ hostId: profile.id, owner, kind: "terminal" })
    password = "second-secret"
    const changedCredential = await resolve({ hostId: profile.id, owner, kind: "terminal" })
    fingerprint = "SHA256:second-key"
    const changedHostKey = await resolve({ hostId: profile.id, owner, kind: "terminal" })

    expect(first).toMatchObject({ host: profile.host, port: profile.port, username: profile.username, password: "first-secret", readyTimeoutMs: 30_000 })
    expect(changedCredential.securityContextKey).not.toBe(first.securityContextKey)
    expect(changedHostKey.securityContextKey).toBe(changedCredential.securityContextKey)
    expect(changedHostKey.knownHostKeyFingerprint).not.toBe(first.knownHostKeyFingerprint)
    expect(first.securityContextKey).not.toContain("first-secret")
  })

  it("classifies a missing password credential as an authentication failure", async () => {
    const resolve = createConnectionResolver(createDependencies({ credential: () => undefined }))

    await expect(resolve({ hostId: profile.id, owner, kind: "terminal" }))
      .rejects.toMatchObject({ reason: "authentication" })
  })

  it("rejects a private-key profile without an identity path as configuration", async () => {
    const resolve = createConnectionResolver(createDependencies({
      profile: { ...profile, authMethod: "privateKey" }
    }))

    await expect(resolve({ hostId: profile.id, owner, kind: "terminal" }))
      .rejects.toMatchObject({ reason: "configuration" })
  })

  it.each(['edited', 'vault', 'cancelled-before-read', 'cancelled-after-read'] as const)(
    'protects a confirmed fallback password during %s', async scenario => {
      const dependencies = createDependencies()
      const host = { ...profile, authMethod: 'privateKey' as const, identityFile: 'fixture-key' }
      const controller = new AbortController()
      dependencies.hosts.list = async () => [host]
      const credentials = vi.spyOn(dependencies.credentials, 'get')
      const resolved = await createConnectionResolver(dependencies)({
        hostId: host.id, owner, kind: 'terminal', terminalLogin: {}, signal: controller.signal
      })
      expect(credentials.mock.calls).toEqual([[host.id, 'passphrase']])
      dependencies.hosts.list = async () => {
        if (scenario === 'cancelled-before-read') controller.abort()
        return [scenario === 'edited' ? { ...host, username: 'other' } : host]
      }
      credentials.mockImplementation(async () => {
        if (scenario === 'vault') throw new Error('sensitive vault detail')
        if (scenario === 'cancelled-after-read') controller.abort()
        return 'fixture-secret'
      })
      const pending = resolved.fallbackLogin!.load()
      await expect(pending).rejects.toMatchObject({ reason: scenario.startsWith('cancelled') ? 'cancelled' : 'configuration' })
      await expect(pending).rejects.not.toThrow('sensitive vault detail')
      expect(credentials).toHaveBeenCalledTimes(['edited', 'cancelled-before-read'].includes(scenario) ? 1 : 2)
    })

  it('does not stage a new password after the requesting terminal has been cancelled', async () => {
    const dependencies = createDependencies()
    dependencies.hosts.list = async () => [{ ...profile, authMethod: 'privateKey', identityFile: 'fixture-key' }]
    const controller = new AbortController()
    const terminalLogin = {}
    const resolved = await createConnectionResolver(dependencies)({
      hostId: profile.id, owner, kind: 'terminal', terminalLogin, signal: controller.signal
    })
    await resolved.fallbackLogin!.load()
    controller.abort()
    expect(() => resolved.fallbackLogin!.stage('late')).toThrow('cancelled')
    expect(terminalLogin).not.toHaveProperty('passwordChange')
  })

  it("rejects an agent profile without an endpoint as configuration", async () => {
    vi.stubEnv("SSH_AUTH_SOCK", "")
    try {
      const resolve = createConnectionResolver(createDependencies({
        profile: { ...profile, authMethod: "agent" },
        agentPath: () => undefined
      }))

      await expect(resolve({ hostId: profile.id, owner, kind: "terminal" }))
        .rejects.toMatchObject({ reason: "configuration" })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

function createDependencies(overrides: {
  profile?: typeof profile | { authMethod: "privateKey" | "agent"; id: string; name: string; host: string; port: number; username: string; favorite: boolean; notes: string }
  credential?: () => string | undefined
  fingerprint?: () => string | undefined
  agentPath?: () => string | undefined
} = {}): ConnectionResolverDependencies {
  return {
    hosts: { list: async () => [overrides.profile ?? profile] },
    credentials: { get: async () => overrides.credential ? overrides.credential() : "first-secret" },
    settings: {
      get: async () => ({
        locale: "en",
        sidebarWidth: 220,
        terminalFont: "JetBrains Mono",
        terminalFontSize: 13,
        scrollback: 10000,
        cursorStyle: "bar",
        cursorBlink: true,
        terminalBell: true,
        connectionTimeout: 30,
        autoReconnect: true,
        reconnectMode: "limited",
        restorePreviousWorkspace: true,
        confirmMultilinePaste: true,
        bindAddress: "127.0.0.1"
      })
    },
    hostKeys: { get: async () => overrides.fingerprint?.() ?? "SHA256:first-key" },
    agentPath: overrides.agentPath ?? (() => "/tmp/ssh-agent")
  }
}
