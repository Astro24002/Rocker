import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (event: { sender: { id: number } }, ...args: unknown[]) => unknown>()
  return {
    handlers,
    app: { getPath: vi.fn(() => "/tmp") },
    ipcMain: {
      handle: vi.fn((channel: string, handler: (event: { sender: { id: number } }, ...args: unknown[]) => unknown) => {
        handlers.set(channel, handler)
      }),
      removeHandler: vi.fn((channel: string) => handlers.delete(channel))
    },
    BrowserWindow: {
      fromWebContents: vi.fn()
    },
    dialog: {
      showOpenDialog: vi.fn(),
      showMessageBox: vi.fn(),
      showSaveDialog: vi.fn()
    },
    shell: {
      openExternal: vi.fn()
    }
  }
})

vi.mock("electron", () => electron)

import { ipcChannels } from "./bridge-contract"
import { registerIpcHandlers, type IpcDependencies } from "./register"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { HostStore } from "../storage/host-store"
import { JsonVaultStore } from '../storage/credential-store'
import { CredentialVault } from '../storage/credentials'
import { createConnectionResolver } from '../ssh/connection-resolver'
import type { AuthPromptHandler } from '../ssh/auth-prompts'
import { SshConnectionManager } from '../ssh/connection-manager'
import { JsonHostKeyStore } from '../ssh/host-key-store'
import { TerminalSessionManager } from '../ssh/terminal-session-manager'
import { createSshTestServer, TEST_USERNAME } from '../ssh/test-fixtures/ssh-server'
import { PortService } from '../ports/port-service'
import { SftpManager } from '../sftp/sftp-manager'
import type { HostPreview } from '../../src/shared/host-import'
import { HostMutationJournal } from '../storage/host-mutation-journal'
import { SettingsStore, defaultSettings } from "../storage/settings-store"
import { DiagnosticLogger } from "../diagnostics/diagnostic-logger"
import { ConnectionFailureError, RemoteOperationError } from "../ssh/types"
import type { HostProfile } from "../storage/types"
import type { AppSettings } from "../storage/types"
import type { ForwardingProfile } from "../storage/types"
import type { ForwardingInfo } from "../ports/types"
import { SerializedOperationQueue } from "../storage/operation-queue"
import { RendererReadinessError } from "../windows/workspace-window-manager"

const sessionId = "11111111-1111-4111-8111-111111111111"
const connectionId = "22222222-2222-4222-8222-222222222222"
const owner21: RuntimeOwner = { webContentsId: 21, rendererGeneration: 1 }
const owner21Generation2: RuntimeOwner = { webContentsId: 21, rendererGeneration: 2 }
const owner22: RuntimeOwner = { webContentsId: 22, rendererGeneration: 1 }

describe("registerIpcHandlers", () => {
  afterEach(() => {
    electron.handlers.clear()
    vi.clearAllMocks()
    electron.app.getPath.mockReturnValue("/tmp")
  })

  it("registers each request once and never removes events or handlers from a later registration", () => {
    const events = new Set<string>([ipcChannels.authPrompt, ipcChannels.sessionEvent, ipcChannels.sessionLaunch, ipcChannels.sftpEvent, ipcChannels.portsEvent, ipcChannels.settingsChanged, ipcChannels.windowShowTrust])
    const requests = Object.values(ipcChannels).filter(channel => !events.has(channel)).sort()
    const dispose = registerIpcHandlers(createHarness().dependencies)
    expect(electron.ipcMain.handle.mock.calls.map(([channel]) => channel).sort()).toEqual(requests)
    dispose()
    expect(electron.ipcMain.removeHandler.mock.calls.map(([channel]) => channel).sort()).toEqual(requests)
    const disposeAgain = registerIpcHandlers(createHarness().dependencies)
    dispose()
    expect([...electron.handlers.keys()].sort()).toEqual(requests)
    disposeAgain()
    expect(electron.handlers.size).toBe(0)
  })

  it("rolls back only installed handlers if domain registration fails", () => {
    electron.ipcMain.handle.mockImplementationOnce((channel, handler) => { electron.handlers.set(channel, handler) })
      .mockImplementationOnce(() => { throw new Error("channel already registered") })
    expect(() => registerIpcHandlers(createHarness().dependencies)).toThrow("channel already registered")
    expect(electron.handlers.size).toBe(0)
    expect(electron.ipcMain.removeHandler).toHaveBeenCalledTimes(1)
  })

  it("limits SFTP directory lookup to the owning terminal window, host and generation", async () => {
    const harness = createHarness()
    harness.hosts.list.mockResolvedValue([{ id: "host-1" }, { id: "host-2" }])
    harness.sessions.ownerForSession.mockReturnValue(owner21)
    harness.sessions.hostIdForSession.mockReturnValue("host-1")
    harness.sessions.terminalDirectory.mockResolvedValue("/opt/current")
    harness.sftp.open.mockResolvedValue({ state: "ready" })
    registerIpcHandlers(harness.dependencies)
    const terminal = { sessionId, channelGeneration: 3 }
    await expect(invokeFrom(22, ipcChannels.sftpOpen, "files", "host-1", terminal)).rejects.toThrow("another window")
    await expect(invokeFrom(21, ipcChannels.sftpOpen, "files", "host-2", terminal)).rejects.toThrow("Invalid SFTP terminal")
    await expect(invokeFrom(21, ipcChannels.sftpOpen, "files", "host-1", { ...terminal, channelGeneration: 0 })).rejects.toThrow("Invalid SFTP terminal")
    expect(harness.sftp.open).not.toHaveBeenCalled()
    await expect(invokeFrom(21, ipcChannels.sftpOpen, "standalone", "host-1")).resolves.toEqual({ state: "ready" })
    await expect(invokeFrom(21, ipcChannels.sftpOpen, "standalone", "host-1", "refresh")).resolves.toEqual({ state: "ready" })
    expect(harness.sftp.open).toHaveBeenLastCalledWith("standalone", "host-1", owner21, "refresh")
    await expect(invokeFrom(21, ipcChannels.sftpOpen, "standalone", "host-1", "other")).rejects.toThrow("Invalid SFTP terminal")
    expect(harness.sessions.terminalDirectory).not.toHaveBeenCalled()
    await expect(invokeFrom(21, ipcChannels.sftpOpen, "files", "host-1", terminal)).resolves.toMatchObject({ initialDirectory: "/opt/current" })
    expect(harness.sessions.terminalDirectory).toHaveBeenCalledExactlyOnceWith(sessionId, 3)
  })

  it("cancels every pending SFTP lookup on close without reviving a reopened workspace", async () => {
    const harness = createHarness()
    let finish!: (hosts: { id: string }[]) => void
    const lookup = new Promise<{ id: string }[]>(resolve => { finish = resolve })
    harness.hosts.list.mockReturnValue(lookup)
    harness.sessions.ownerForSession.mockReturnValue(owner21)
    harness.sessions.hostIdForSession.mockReturnValue("host-a")
    harness.sftp.open.mockResolvedValue({ state: "ready" })
    registerIpcHandlers(harness.dependencies)

    const requests = [undefined, "refresh", { sessionId, channelGeneration: 3 }].map(context =>
      invokeFrom(21, ipcChannels.sftpOpen, "files", "host-a", context))
    const outcomes = Promise.allSettled(requests)
    const otherWindow = invokeFrom(22, ipcChannels.sftpOpen, "files", "host-a")
    const otherPage = invokeFrom(21, ipcChannels.sftpOpen, "second", "host-a")
    await invokeFrom(21, ipcChannels.sftpClose, "files")
    expect(harness.hosts.list).toHaveBeenCalledTimes(5)
    expect(harness.sftp.close).toHaveBeenCalledExactlyOnceWith("files", owner21)
    expect(await outcomes).toEqual(requests.map(() => ({ status: "rejected", reason: expect.objectContaining({ reason: "cancelled" }) })))
    harness.hosts.list.mockResolvedValue([{ id: "host-b" }])
    await invokeFrom(21, ipcChannels.sftpOpen, "files", "host-b")
    finish([{ id: "host-a" }])
    await Promise.all([otherWindow, otherPage])
    expect(harness.sessions.terminalDirectory).not.toHaveBeenCalled()
    expect(harness.sftp.open.mock.calls).toEqual([
      ["files", "host-b", owner21], ["files", "host-a", owner22], ["second", "host-a", owner21]
    ])
  })

  it.each(["dispose", "replace"] as const)("blocks late SFTP host checks on IPC %s", async action => {
    const harness = createHarness()
    let finish!: () => void
    harness.hosts.list.mockReturnValue(new Promise(resolve => { finish = () => resolve([{ id: "host-a" }]) }))
    const dispose = registerIpcHandlers(harness.dependencies)
    const opening = invokeFrom(21, ipcChannels.sftpOpen, "files", "host-a")
    await Promise.resolve()
    expect(harness.hosts.list).toHaveBeenCalledOnce()
    if (action === "dispose") dispose()
    else {
      harness.windows.currentOwnerForWebContents.mockReturnValue(owner21Generation2)
      await invokeFrom(21, ipcChannels.sftpClose, "files")
    }
    finish()
    await expect(opening).rejects.toThrow(action === "dispose" ? "cancelled" : "replaced")
    expect(harness.sftp.open).not.toHaveBeenCalled()
  })

  it.each(["authentication", "host-key-changed", "dns", "configuration", "cancelled", "unknown"] as const)(
    "bounds PF and SFTP workspace connection failures to %s", async reason => {
      const harness = createHarness()
      harness.hosts.list.mockResolvedValue([{ id: "host-a" }])
      harness.sessions.ownerForSession.mockReturnValue(owner21)
      harness.sessions.hostIdForSession.mockReturnValue("host-a")
      const detail = "private connection detail"
      const error = Object.defineProperty(new Error(detail), "reason", { value: reason === "unknown" ? detail : reason })
      harness.sftp.open.mockRejectedValue(error)
      vi.mocked(harness.ports.openWorkspace).mockRejectedValue(error)
      registerIpcHandlers(harness.dependencies)
      await expect(invokeFrom(21, ipcChannels.portsOpenWorkspace, "pf", "host-a")).rejects.toMatchObject({ message: `PF connection failed: ${reason}` })
      for (const context of [undefined, "refresh", { sessionId, channelGeneration: 1 }]) {
        await expect(invokeFrom(21, ipcChannels.sftpOpen, "files", "host-a", context)).rejects.toMatchObject({ message: `SFTP connection failed: ${reason}` })
      }
      expect(harness.diagnostics.record.mock.calls).toEqual([
        [{ category: "forwarding", action: "open-failed", reason }],
        ...Array(3).fill([{ category: "connection", action: "sftp-open-failed", reason }])
      ])
    })

  it("routes output only to the session owner", () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    harness.emitSession({
      owner: owner21,
      event: {
        kind: "output",
        packet: { sessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(0x61) }
      }
    })

    expect(harness.owner.webContents.send).toHaveBeenCalledWith(ipcChannels.sessionEvent, expect.objectContaining({ kind: "output" }))
    expect(harness.other.webContents.send).not.toHaveBeenCalled()
  })

  it("does not register a host-monitoring IPC channel", () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    expect([...electron.handlers.keys()]).not.toContain("rocker:monitor:sample")
  })

  it("validates and forwards type-specific new-window session requests", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    const request = {
      hostId: "host-1",
      kind: "sftp",
      label: "G11 files",
      path: "/etc"
    }

    await expect(invokeFrom(21, ipcChannels.sessionDuplicateWindow, request)).resolves.toBeUndefined()
    expect(harness.dependencies.createDuplicateWindow).toHaveBeenCalledWith(request)

    await expect(invokeFrom(21, ipcChannels.sessionDuplicateWindow, "host-legacy")).resolves.toBeUndefined()
    expect(harness.dependencies.createDuplicateWindow).toHaveBeenLastCalledWith({ hostId: "host-legacy" })

    await expect(invokeFrom(21, ipcChannels.sessionDuplicateWindow, {
      hostId: "host-1",
      kind: "sftp",
      path: ""
    })).rejects.toThrow("Invalid SFTP path")
  })

  it("returns the current native maximize state for the owning window", async () => {
    const harness = createHarness()
    const nativeWindow = { isMaximized: vi.fn(() => true) }
    electron.BrowserWindow.fromWebContents.mockReturnValue(nativeWindow)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.windowIsMaximized)).resolves.toBe(true)
    expect(nativeWindow.isMaximized).toHaveBeenCalledOnce()
    expect(electron.BrowserWindow.fromWebContents).toHaveBeenCalledWith({ id: 21 })
  })

  it("uses work-area maximization on supported windows", async () => {
    const harness = createHarness()
    const nativeWindow = { isMaximized: vi.fn(() => false), maximize: vi.fn(), unmaximize: vi.fn() }
    const toggle = vi.fn()
    const isMaximized = vi.fn(() => true)
    harness.dependencies.windowMaximizer = { toggle, isMaximized }
    electron.BrowserWindow.fromWebContents.mockReturnValue(nativeWindow)
    registerIpcHandlers(harness.dependencies)

    await invokeFrom(21, ipcChannels.windowToggleMaximize)
    await expect(invokeFrom(21, ipcChannels.windowIsMaximized)).resolves.toBe(true)
    expect(toggle).toHaveBeenCalledWith(nativeWindow)
    expect(isMaximized).toHaveBeenCalledWith(nativeWindow)
    expect(nativeWindow.maximize).not.toHaveBeenCalled()
  })

  it("lists the Host Key inventory and audit history for the current renderer owner", async () => {
    const harness = createHarness()
    harness.hostKeys.entries.mockResolvedValue([{ host: "server.example", port: 22, fingerprint: "fingerprint-a" }])
    harness.hostKeys.auditEntries.mockResolvedValue([{
      at: "2026-09-11T00:00:00.000Z",
      action: "trusted",
      host: "server.example",
      port: 22,
      fingerprint: "fingerprint-a"
    }])
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostKeysList)).resolves.toEqual({
      entries: [{ host: "server.example", port: 22, fingerprint: "fingerprint-a" }],
      history: [{
        at: "2026-09-11T00:00:00.000Z",
        action: "trusted",
        host: "server.example",
        port: 22,
        fingerprint: "fingerprint-a"
      }]
    })
  })

  it("tests a saved Host through the current renderer owner without opening a Session", async () => {
    const harness = createHarness()
    harness.hosts.list.mockResolvedValue([{ id: "host-a", name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    harness.connections.testConnection.mockResolvedValue({ status: "reachable", latencyMs: 18 })
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsTestConnection, "host-a")).resolves.toEqual({ status: "reachable", latencyMs: 18 })
    expect(harness.connections.testConnection).toHaveBeenCalledWith({ hostId: "host-a", owner: owner21 })
    expect(harness.sessions.open).not.toHaveBeenCalled()
    expect(harness.history.add).not.toHaveBeenCalled()
  })

  it("rejects a Host connection test when the Host is missing", async () => {
    const harness = createHarness()
    harness.hosts.list.mockResolvedValue([])
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsTestConnection, "host-missing")).rejects.toThrow("Host profile not found")
    expect(harness.connections.testConnection).not.toHaveBeenCalled()
  })

  it("rejects a Host connection test when the renderer owner is replaced", async () => {
    const harness = createHarness()
    harness.hosts.list.mockResolvedValue([{ id: "host-a", name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    harness.windows.currentOwnerForWebContents
      .mockReturnValueOnce(owner21)
      .mockReturnValue(owner21Generation2)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsTestConnection, "host-a")).rejects.toThrow("Renderer owner was replaced")
    expect(harness.connections.testConnection).not.toHaveBeenCalled()
  })

  it("removes a Host Key only through the current owner and expected fingerprint", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostKeysRemove, {
      host: "server.example",
      port: 22,
      fingerprint: "fingerprint-a"
    })).resolves.toBeUndefined()
    expect(harness.hostKeys.remove).toHaveBeenCalledWith("server.example", 22, "fingerprint-a")

    await expect(invokeFrom(21, ipcChannels.hostKeysRemove, {
      host: "",
      port: 22,
      fingerprint: "fingerprint-a"
    })).rejects.toThrow("Invalid Host Key removal request")
  })

  it("rejects Host Key inventory requests from a replaced renderer generation", async () => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents
      .mockReturnValueOnce(owner21)
      .mockReturnValue(owner21Generation2)
    harness.hostKeys.entries.mockResolvedValue([])
    harness.hostKeys.auditEntries.mockResolvedValue([])
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostKeysList)).rejects.toThrow("Renderer owner was replaced")
    expect(harness.hostKeys.entries).not.toHaveBeenCalled()
  })

  it("rejects Host Key removal when the renderer generation changes before mutation", async () => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents
      .mockReturnValueOnce(owner21)
      .mockReturnValue(owner21Generation2)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostKeysRemove, {
      host: "server.example",
      port: 22,
      fingerprint: "fingerprint-a"
    })).rejects.toThrow("Renderer owner was replaced")
    expect(harness.hostKeys.remove).not.toHaveBeenCalled()
  })

  it("does not deliver a session event from an old renderer generation", () => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents.mockReturnValue(owner21Generation2)
    registerIpcHandlers(harness.dependencies)

    harness.emitSession({
      owner: owner21,
      event: {
        kind: "output",
        packet: { sessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(0x61) }
      }
    })

    expect(harness.windows.sendToOwner).toHaveBeenCalledWith(
      owner21,
      ipcChannels.sessionEvent,
      expect.objectContaining({ kind: "output" })
    )
    expect(harness.owner.webContents.send).not.toHaveBeenCalled()
  })

  it("rejects a renderer request for a session owned by another window", async () => {
    const harness = createHarness()
    harness.sessions.ownerForSession.mockReturnValue(owner21)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(22, ipcChannels.sessionClose, sessionId)).rejects.toThrow("Session is owned by another window")
    expect(harness.sessions.close).not.toHaveBeenCalled()
  })

  it("rejects a renderer request for a session owned by another generation", async () => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents.mockReturnValue(owner21Generation2)
    harness.sessions.ownerForSession.mockReturnValue(owner21)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.sessionClose, sessionId))
      .rejects.toThrow("Session is owned by another renderer generation")
    expect(harness.sessions.close).not.toHaveBeenCalled()
  })

  it("distinguishes an attempted restore with no host from an idle startup without logging the target", async () => {
    const harness = createHarness()
    harness.hosts.list.mockResolvedValueOnce([])
    registerIpcHandlers(harness.dependencies)
    await expect(invokeFrom(21, ipcChannels.sessionOpen, {
      sessionId, hostId: "private-target", cols: 80, rows: 24, restorePriority: "active"
    })).rejects.toThrow("Host profile not found")
    expect(harness.sessions.open).not.toHaveBeenCalled()
    expect(harness.diagnostics.record).toHaveBeenCalledWith({
      category: "session", action: "open-requested", details: { webContentsId: 21, source: "restore" }
    })
    expect(JSON.stringify(harness.diagnostics.record.mock.calls)).not.toContain("private-target")
  })

  it('cancels saved and restoring SSH lookups before close returns, without affecting siblings or a reopen', async () => {
    const { dependencies, hosts, sessions } = createHarness()
    let finish!: () => void
    hosts.list.mockReturnValue(new Promise(resolve => { finish = () => resolve([{ id: 'host-a' }]) }))
    registerIpcHandlers(dependencies)
    const request = { sessionId, hostId: 'host-a', cols: 80, rows: 24 }
    const siblingId = '33333333-3333-4333-8333-333333333333'
    const stale = Promise.allSettled([invokeFrom(21, ipcChannels.sessionOpen, request),
      invokeFrom(21, ipcChannels.sessionOpen, { ...request, restorePriority: 'active' })])
    const sibling = invokeFrom(21, ipcChannels.sessionOpen, { ...request, sessionId: siblingId })
    await expect(invokeFrom(22, ipcChannels.sessionClose, sessionId)).rejects.toThrow()
    await invokeFrom(21, ipcChannels.sessionClose, sessionId)
    expect(await stale).toEqual([0, 1].map(() => ({ status: 'rejected', reason: expect.objectContaining({ reason: 'cancelled' }) })))
    expect(sessions.close).not.toHaveBeenCalled()
    hosts.list.mockResolvedValue([{ id: 'host-b' }])
    await invokeFrom(21, ipcChannels.sessionOpen, { ...request, hostId: 'host-b' })
    finish()
    await sibling
    expect(sessions.open.mock.calls).toEqual([
      [{ ...request, hostId: 'host-b', owner: owner21 }], [{ ...request, sessionId: siblingId, owner: owner21 }]
    ])
  })

  it.each(['queue', 'identity', 'passphrase'] as const)('stops first login when closed during key lookup: %s', async stage => {
    const { dependencies, hosts, sessions, credentials } = createHarness()
    let finish!: () => void
    const blocked = new Promise<void>(resolve => { finish = resolve })
    const key = { id: 'named', path: '/fixture/key' }
    dependencies.mutations = new SerializedOperationQueue()
    if (stage === 'queue') void dependencies.mutations.run(() => blocked)
    hosts.identities.mockImplementation(async () => {
      if (stage === 'identity') await blocked
      return [key]
    })
    credentials.get.mockReturnValue(blocked)
    registerIpcHandlers(dependencies)
    const profile = { ...configurationSnapshot().hosts[0], id: connectionId, authMethod: 'privateKey', keyId: key.id }
    const opening = invokeFrom(21, ipcChannels.sessionOpen, {
      sessionId, hostId: profile.id, cols: 80, rows: 24, firstLogin: { profile }
    })
    await flush()
    expect(hosts.identities).toHaveBeenCalledTimes(stage === 'queue' ? 0 : 1)
    expect(credentials.get).toHaveBeenCalledTimes(stage === 'passphrase' ? 1 : 0)
    await invokeFrom(21, ipcChannels.sessionClose, sessionId)
    await expect(opening).rejects.toMatchObject({ reason: 'cancelled' })
    finish()
    await dependencies.mutations.run(async () => undefined)
    expect(hosts.identities).toHaveBeenCalledTimes(stage === 'queue' ? 0 : 1)
    expect(credentials.get).toHaveBeenCalledTimes(stage === 'passphrase' ? 1 : 0)
    expect(sessions.open).not.toHaveBeenCalled()
    expect(hosts.save).not.toHaveBeenCalled()
  })

  it('discards SSH lookups when IPC is disposed even if the host list resolves in the same turn', async () => {
    const { dependencies, hosts, sessions } = createHarness()
    let finish!: () => void
    hosts.list.mockReturnValue(new Promise(resolve => { finish = () => resolve([{ id: 'host-a' }]) }))
    const dispose = registerIpcHandlers(dependencies)
    const opening = invokeFrom(21, ipcChannels.sessionOpen, { sessionId, hostId: 'host-a', cols: 80, rows: 24 })
    await Promise.resolve()
    finish()
    dispose()
    await expect(opening).rejects.toMatchObject({ reason: 'cancelled' })
    expect(sessions.open).not.toHaveBeenCalled()
  })

  it("rejects session open when the renderer owner changes while hosts are listed", async () => {
    const harness = createHarness()
    let resolveHosts!: (hosts: HostProfile[]) => void
    const hostsListed = new Promise<HostProfile[]>((resolve) => { resolveHosts = resolve })
    harness.hosts.list.mockReturnValueOnce(hostsListed)
    harness.windows.currentOwnerForWebContents
      .mockReturnValueOnce(owner21)
      .mockReturnValue(owner21Generation2)
    registerIpcHandlers(harness.dependencies)

    const opening = invokeFrom(21, ipcChannels.sessionOpen, {
      sessionId,
      hostId: "host-a",
      cols: 80,
      rows: 24
    })
    await flush()

    expect(harness.hosts.list).toHaveBeenCalledOnce()
    resolveHosts([{
      id: "host-a",
      name: "Host A",
      host: "127.0.0.1",
      port: 22,
      username: "rock",
      authMethod: "password",
      favorite: false,
      notes: ""
    }])

    await expect(opening).rejects.toThrow("Renderer owner was replaced")
    expect(harness.windows.currentOwnerForWebContents).toHaveBeenCalledTimes(2)
    expect(harness.sessions.open).not.toHaveBeenCalled()
  })

  it("rejects a port scan for a connection owned by another window", async () => {
    const harness = createHarness()
    harness.connections.ownerForConnection.mockReturnValue(owner21)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(22, ipcChannels.portsScan, connectionId)).rejects.toThrow("SSH connection is owned by another window")
    expect(harness.ports.scan).not.toHaveBeenCalled()
  })

  it("routes PF workspace open, scan and close with the current renderer owner", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    await invokeFrom(21, ipcChannels.portsOpenWorkspace, sessionId, "host-a")
    expect(harness.ports.openWorkspace).toHaveBeenCalledWith(sessionId, "host-a", owner21)
    await invokeFrom(21, ipcChannels.portsScan, { workspaceId: sessionId })
    expect(harness.ports.scanWorkspace).toHaveBeenCalledWith(sessionId, owner21)
    await invokeFrom(21, ipcChannels.portsCloseWorkspace, sessionId)
    expect(harness.ports.closeWorkspace).toHaveBeenCalledWith(sessionId, owner21)
    expect(harness.sessions.open).not.toHaveBeenCalled()
    expect(harness.forwarding.startProfile).not.toHaveBeenCalled()
    await expect(invokeFrom(21, ipcChannels.portsScan, { workspaceId: "" })).rejects.toThrow()
    await expect(invokeFrom(21, ipcChannels.portsOpenWorkspace, sessionId, "")).rejects.toThrow()
  })

  it.each(["network", "dns", "timeout", "cancelled", "output-limit", "channel-error", "command-failed", "unknown"] as const)(
    "records only the bounded reason for a failed PF scan: %s", async reason => {
      const harness = createHarness()
      harness.connections.ownerForConnection.mockReturnValue(owner21)
      registerIpcHandlers(harness.dependencies)
      const detail = "private fixture detail"
      const error = reason === "unknown" ? Object.assign(new Error(detail), { reason: detail })
        : reason === "dns" ? Object.defineProperty(new Error(detail), "reason", { value: reason })
        : reason === "network" ? new ConnectionFailureError(detail, reason) : new RemoteOperationError(detail, reason)
      vi.mocked(harness.ports.scanWorkspace).mockRejectedValue(error)
      vi.mocked(harness.ports.scan).mockRejectedValue(error)
      for (const target of [{ workspaceId: sessionId }, connectionId]) {
        await expect(invokeFrom(21, ipcChannels.portsScan, target)).rejects.toMatchObject({ message: `Port scan failed: ${reason}` })
      }
      expect(harness.diagnostics.record.mock.calls).toEqual(Array(2).fill([{
        category: "forwarding", action: "scan-failed", reason
      }]))
    })

  it("validates both remote copy forms and ignores renderer-supplied ownership and targets", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    const invoke = (data: unknown) => invokeFrom(21, ipcChannels.sftpCopyRemote, data)
    const copy = { sourceWorkspaceId: "source", workspaceId: "target", sourcePath: "/file", directory: "/" }
    for (const request of [null, { ...copy, directory: 22 }, { ...copy, sourceWorkspaceId: "" },
      { selectionId: "a", choice: "replaceDirectory" }]) await expect(invoke(request)).rejects.toThrow()
    expect(harness.sftp.copyRemote).not.toHaveBeenCalled()
    await invoke({ ...copy, owner: owner22, overwrite: true })
    expect(harness.sftp.copyRemote).toHaveBeenCalledWith(copy, owner21)
    await invoke({ selectionId: "a", choice: "copy", directory: "/other" })
    expect(harness.sftp.copyRemote).toHaveBeenLastCalledWith({ selectionId: "a", choice: "copy" }, owner21)
  })

  it("validates SFTP dismissals and binds them to the calling renderer", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    for (const attempt of [undefined, 0, -1, 1.2, "1", Number.MAX_SAFE_INTEGER + 1]) {
      await expect(invokeFrom(21, ipcChannels.sftpDismissTransfer, "task-1", attempt)).rejects.toThrow("attempt")
    }
    await expect(invokeFrom(21, ipcChannels.sftpDismissTransfer, "", 1)).rejects.toThrow()
    expect(harness.sftp.dismissTransfer).not.toHaveBeenCalled()
    await invokeFrom(22, ipcChannels.sftpDismissTransfer, "task-1", 2, owner21)
    expect(harness.sftp.dismissTransfer).toHaveBeenCalledExactlyOnceWith("task-1", 2, owner22)
  })

  it("keeps SFTP rename, move, and dropped-upload requests owner scoped", async () => {
    const harness = createHarness()
    electron.BrowserWindow.fromWebContents.mockReturnValue(harness.owner)
    harness.sftp.selectUpload.mockResolvedValue({ selectionId: "selection-1", workspaceId: "workspace-1", name: "drop.txt", size: 4, remotePath: "/drop.txt" })
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.sftpRename, "workspace-1", "/old.txt", "/new.txt")).resolves.toBeUndefined()
    expect(harness.sftp.rename).toHaveBeenCalledWith("workspace-1", "/old.txt", "/new.txt", owner21)

    harness.sftp.move.mockResolvedValue({ kind: "started", task: { id: "move-1" } })
    await expect(invokeFrom(21, ipcChannels.sftpMove, "workspace-1", "/old.txt", "/docs/old.txt", "file")).resolves.toMatchObject({ kind: "started" })
    expect(harness.sftp.move).toHaveBeenCalledWith("workspace-1", "/old.txt", "/docs/old.txt", "file", owner21)

    await expect(invokeFrom(21, ipcChannels.sftpChooseUpload, "workspace-1", "/", "/tmp/drop.txt"))
      .resolves.toMatchObject({ selectionId: "selection-1", remotePath: "/drop.txt" })
    expect(harness.sftp.selectUpload).toHaveBeenCalledWith("workspace-1", "/", "/tmp/drop.txt", owner21)
    expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled()

    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ["/tmp/drop-folder"] })
    await expect(invokeFrom(21, ipcChannels.sftpChooseUpload, "workspace-1", "/"))
      .resolves.toMatchObject({ selectionId: "selection-1" })
    expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith(harness.owner, { title: "Upload file or folder", properties: ["openFile", "openDirectory"] })
    expect(harness.sftp.selectUpload).toHaveBeenLastCalledWith("workspace-1", "/", "/tmp/drop-folder", owner21)

    harness.sftp.selectDownload.mockResolvedValue({ selectionId: "selection-2", workspaceId: "workspace-1", name: "guide folder", entryType: "directory", remotePath: "/docs" })
    await expect(invokeFrom(21, ipcChannels.sftpChooseDownload, "workspace-1", "/docs", "guide folder", "/tmp/local target"))
      .resolves.toMatchObject({ selectionId: "selection-2", entryType: "directory" })
    expect(harness.sftp.selectDownload).toHaveBeenCalledWith("workspace-1", "/docs", join("/tmp/local target", "guide folder"), owner21)
    expect(electron.dialog.showSaveDialog).not.toHaveBeenCalled()

    await expect(invokeFrom(21, ipcChannels.sftpRename, "workspace-1", 42, "/new.txt"))
      .rejects.toThrow("Invalid SFTP rename request")
    expect(harness.sftp.rename).toHaveBeenCalledTimes(1)

    await expect(invokeFrom(21, ipcChannels.sftpMove, "workspace-1", "/old.txt", "/new.txt", "symlink"))
      .rejects.toThrow("Invalid SFTP move request")
    expect(harness.sftp.move).toHaveBeenCalledTimes(1)
  })

  it("rejects empty and non-leaf automatic download names before choosing a target", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    for (const name of ["", ".", "..", "a/b", "a\\b", "a\u0000b"]) {
      await expect(invokeFrom(21, ipcChannels.sftpChooseDownload, "workspace-1", "/item", name, "/target"))
        .rejects.toThrow("Invalid local destination name")
    }
    expect(harness.sftp.selectDownload).not.toHaveBeenCalled()
  })

  it("lists real local directory metadata through the owner-scoped SFTP bridge", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-local-browser-"))
    try {
      await mkdir(join(directory, "folder"))
      await writeFile(join(directory, "notes.txt"), "hello", "utf8")
      const harness = createHarness()
      registerIpcHandlers(harness.dependencies)
      electron.app.getPath.mockReturnValue(directory)

      await expect(invokeFrom(21, ipcChannels.sftpListLocal)).resolves.toMatchObject({ path: directory })
      expect(electron.app.getPath).toHaveBeenCalledWith("desktop")

      await expect(invokeFrom(21, ipcChannels.sftpListLocal, directory)).resolves.toMatchObject({
        path: directory,
        entries: [
          { name: "folder", type: "directory" },
          { name: "notes.txt", type: "file", size: 5 }
        ]
      })
      await expect(invokeFrom(21, ipcChannels.sftpListLocal, 42)).rejects.toThrow("Invalid local path")
      await expect(invokeFrom(21, ipcChannels.sftpListLocal, directory, "computer")).rejects.toThrow("Invalid local")
      await expect(invokeFrom(21, ipcChannels.sftpListLocal, undefined, "other")).rejects.toThrow("Invalid local")
      if (process.platform !== "win32") {
        const spaced = join(directory, "folder ")
        await mkdir(spaced)
        await writeFile(join(spaced, "exact.txt"), "exact")
        await expect(invokeFrom(21, ipcChannels.sftpListLocal, spaced)).resolves.toMatchObject({
          path: spaced, entries: [{ name: "exact.txt" }]
        })
      }
      expect(harness.windows.currentOwnerForWebContents).toHaveBeenCalledWith(21)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("lists saved forwarding profiles globally, including stopped runtimes", async () => {
    const harness = createHarness()
    const profile = { ...testForwardingProfile(), autoStart: true }
    harness.forwardingProfiles.list.mockResolvedValue([profile])
    harness.forwarding.list.mockReturnValue([{
      id: "forwarding-runtime",
      profileId: profile.id,
      hostId: profile.hostId,
      connectionId,
      localAddress: profile.localAddress,
      localPort: profile.localPort,
      remoteAddress: profile.remoteAddress,
      remotePort: profile.remotePort,
      status: "stopped"
    }])
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.portsListOverview)).resolves.toEqual([{ profile, runtime: expect.objectContaining({ status: "stopped" }) }])
    expect(harness.forwarding.startProfile).not.toHaveBeenCalled()
  })

  it.each([undefined, false, true])("creates a manual Host-bound profile even with legacy autoStart=%s", async (autoStart) => {
    const harness = createHarness()
    const profile = testForwardingProfile()
    harness.hosts.list.mockResolvedValue([{ id: profile.hostId, name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    harness.forwardingProfiles.save.mockResolvedValue(undefined)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.portsCreateProfile, profile.hostId, {
      name: profile.name,
      description: profile.description,
      localAddress: profile.localAddress,
      localPort: profile.localPort,
      remoteAddress: profile.remoteAddress,
      remotePort: profile.remotePort,
      ...(autoStart === undefined ? {} : { autoStart })
    })).resolves.toMatchObject({ hostId: profile.hostId, name: profile.name, autoStart: false })
    expect(harness.forwardingProfiles.save).toHaveBeenCalledOnce()
    expect(harness.forwarding.startProfile).not.toHaveBeenCalled()
  })

  it("preserves a legacy autoStart value when editing without that compatibility field", async () => {
    const harness = createHarness()
    const profile = { ...testForwardingProfile(), autoStart: true }
    harness.forwardingProfiles.get.mockResolvedValue(profile)
    harness.hosts.list.mockResolvedValue([{ id: profile.hostId, name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    harness.forwardingProfiles.save.mockResolvedValue(undefined)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.portsUpdateProfile, profile.id, {
      name: profile.name,
      description: profile.description,
      localAddress: profile.localAddress,
      localPort: profile.localPort,
      remoteAddress: profile.remoteAddress,
      remotePort: profile.remotePort
    })).resolves.toMatchObject({ autoStart: true })
    expect(harness.forwardingProfiles.save).toHaveBeenCalledWith(expect.objectContaining({ autoStart: true }))
    expect(harness.forwarding.startProfile).not.toHaveBeenCalled()
  })

  it("checks all owners and stops only the requesting window's forwards on Host deletion", async () => {
    const harness = createHarness()
    const profile = testForwardingProfile()
    const runtime: ForwardingInfo = {
      id: "runtime-1",
      profileId: profile.id,
      hostId: profile.hostId,
      connectionId,
      localAddress: profile.localAddress,
      localPort: profile.localPort,
      remoteAddress: profile.remoteAddress,
      remotePort: profile.remotePort,
      status: "forwarding"
    }
    harness.hosts.list.mockResolvedValue([{ id: profile.hostId, name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    harness.forwardingProfiles.list.mockResolvedValue([profile])
    harness.forwarding.list.mockReturnValue([runtime, { ...runtime, id: "temporary", profileId: undefined }])
    harness.forwarding.ownerForForwarding.mockReturnValue(owner22)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsRemove, profile.hostId)).rejects.toThrow("another window")
    harness.forwarding.ownerForForwarding.mockReturnValue(owner21)
    harness.forwarding.assertProfileOwner.mockImplementationOnce(() => { throw new Error("another window") })
    await expect(invokeFrom(21, ipcChannels.hostsRemove, profile.hostId)).rejects.toThrow("another window")
    expect(harness.forwarding.stopProfile).not.toHaveBeenCalled()
    expect(harness.forwardingProfiles.remove).not.toHaveBeenCalled()
    expect(harness.hosts.remove).not.toHaveBeenCalled()
    expect(harness.credentials.clear).not.toHaveBeenCalled()
    await expect(invokeFrom(21, ipcChannels.hostsRemove, profile.hostId)).resolves.toBeUndefined()
    expect(harness.forwarding.stopProfile).toHaveBeenCalledWith(profile.id, owner21)
    expect(harness.forwarding.stop).toHaveBeenCalledExactlyOnceWith("temporary")
    expect(harness.dependencies.ports.releaseHost).toHaveBeenCalledWith(profile.hostId, owner21)
    expect(harness.forwardingProfiles.remove).toHaveBeenCalledWith(profile.id)
    expect(harness.forwarding.forgetProfileResult).toHaveBeenCalledWith(profile.id)
    expect(harness.hosts.remove).toHaveBeenCalledWith(profile.hostId)
  })

  it("starts a saved profile through Host acquisition without a terminal", async () => {
    const harness = createHarness()
    const profile = testForwardingProfile()
    harness.hosts.list.mockResolvedValue([{ id: profile.hostId, name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    harness.forwardingProfiles.get.mockResolvedValue(profile)
    harness.forwarding.startProfile.mockResolvedValue({
      id: "runtime-1",
      profileId: profile.id,
      hostId: profile.hostId,
      connectionId,
      localAddress: profile.localAddress,
      localPort: profile.localPort,
      remoteAddress: profile.remoteAddress,
      remotePort: profile.remotePort,
      status: "forwarding"
    })
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.portsStartProfile, profile.id)).resolves.toMatchObject({ profileId: profile.id })
    expect(harness.forwarding.startProfile).toHaveBeenCalledWith(profile, owner21)
  })

  it("allows profile removal to cancel a pending start without blocking the mutation queue", async () => {
    const harness = createHarness()
    harness.dependencies.mutations = new SerializedOperationQueue()
    const profile = testForwardingProfile()
    harness.forwardingProfiles.get.mockResolvedValue(profile)
    harness.hosts.list.mockResolvedValue([{ id: profile.hostId, name: "Host A", host: "server.example", port: 22, username: "root", authMethod: "agent", favorite: false, notes: "" }])
    let cancel!: () => void
    harness.forwarding.startProfile.mockImplementation(() => new Promise((_resolve, reject) => { cancel = () => reject(new Error("cancelled")) }))
    harness.forwarding.stopProfile.mockImplementation(async () => { cancel() })
    registerIpcHandlers(harness.dependencies)

    const start = invokeFrom(21, ipcChannels.portsStartProfile, profile.id).then(() => undefined, (error: unknown) => error)
    await vi.waitFor(() => expect(harness.forwarding.startProfile).toHaveBeenCalledOnce())
    await expect(invokeFrom(21, ipcChannels.portsRemoveProfile, profile.id)).resolves.toBeUndefined()
    expect(await start).toMatchObject({ message: "cancelled" })
    expect(harness.forwarding.stopProfile).toHaveBeenCalledWith(profile.id, owner21)
    expect(harness.forwardingProfiles.remove).toHaveBeenCalledWith(profile.id)
    expect(harness.forwarding.forgetProfileResult).toHaveBeenCalledWith(profile.id)
  })

  it("keeps the last stopped result if deleting the saved rule fails", async () => {
    const harness = createHarness()
    const profile = testForwardingProfile()
    harness.forwardingProfiles.get.mockResolvedValue(profile)
    harness.forwardingProfiles.remove.mockRejectedValue(new Error("write failed"))
    registerIpcHandlers(harness.dependencies)
    await expect(invokeFrom(21, ipcChannels.portsRemoveProfile, profile.id)).rejects.toThrow("write failed")
    expect(harness.forwarding.forgetProfileResult).not.toHaveBeenCalled()
  })

  it("preserves the saved profile when its listener belongs to another window", async () => {
    const harness = createHarness()
    const profile = testForwardingProfile()
    harness.forwardingProfiles.get.mockResolvedValue(profile)
    harness.forwarding.stopProfile.mockRejectedValue(new Error("Port forwarding is owned by another window"))
    registerIpcHandlers(harness.dependencies)
    await expect(invokeFrom(22, ipcChannels.portsRemoveProfile, profile.id)).rejects.toThrow("another window")
    expect(harness.forwarding.stopProfile).toHaveBeenCalledWith(profile.id, owner22)
    expect(harness.forwardingProfiles.remove).not.toHaveBeenCalled()
    expect(harness.forwarding.forgetProfileResult).not.toHaveBeenCalled()
  })

  it("does not start a profile removed while its start waits for the mutation queue", async () => {
    const harness = createHarness()
    harness.dependencies.mutations = new SerializedOperationQueue()
    const profile = testForwardingProfile()
    let present = true
    let finish!: () => void
    harness.forwardingProfiles.get.mockImplementation(async () => present ? profile : undefined)
    harness.forwardingProfiles.remove.mockImplementation(async () => { present = false })
    harness.forwarding.stopProfile.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    registerIpcHandlers(harness.dependencies)

    const removing = invokeFrom(21, ipcChannels.portsRemoveProfile, profile.id)
    await vi.waitFor(() => expect(harness.forwarding.stopProfile).toHaveBeenCalledOnce())
    const starting = invokeFrom(21, ipcChannels.portsStartProfile, profile.id)
    const rejected = expect(starting).rejects.toThrow("Forwarding profile was not found")
    finish()
    await removing
    await rejected
    expect(harness.forwarding.startProfile).not.toHaveBeenCalled()
  })

  it("delivers forwarding events only to the owning window", () => {
    const harness = createHarness()
    let emitForwarding: ((event: unknown) => void) | undefined
    harness.dependencies.forwarding.onEvent = vi.fn((listener: (event: unknown) => void) => {
      emitForwarding = listener
      return vi.fn()
    })
    registerIpcHandlers(harness.dependencies)

    emitForwarding?.({ kind: "stopped", forwardingId: "runtime-1", connectionId, owner: owner21, profileId: "profile-1", hostId: "host-a" })
    expect(harness.owner.webContents.send).toHaveBeenCalledWith(ipcChannels.portsEvent, expect.objectContaining({ profileId: "profile-1" }))
    expect(harness.other.webContents.send).not.toHaveBeenCalled()
  })

  it('validates new terminal preferences without losing zero or false values', async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    const update = { copyOnSelect:false, terminalType:'xterm', brightBold:false, detectHostOs:false,
      highlightKeywords:false, keywordColors:Array(6).fill('#abcdef'), keepaliveSeconds:0 }
    await invokeFrom(21, ipcChannels.settingsUpdate, update)
    expect(harness.settings.update).toHaveBeenLastCalledWith(update)
    await invokeFrom(21, ipcChannels.settingsUpdate, {copyOnSelect:'no', terminalType:'bad', keepaliveSeconds:3601, keywordColors:Array(6).fill('#abc')})
    expect(harness.settings.update).toHaveBeenLastCalledWith({})
  })

  it('persists both states of the Hosts filter and only known sort orders', async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    for (const hostFavoritesOnly of [true, false]) {
      const update = { hostFavoritesOnly, hostSort: 'name-desc' }
      await invokeFrom(21, ipcChannels.settingsUpdate, update)
      expect(harness.settings.update).toHaveBeenLastCalledWith(update)
    }
    await invokeFrom(21, ipcChannels.settingsUpdate, { hostFavoritesOnly: 'true', hostSort: 'unknown' })
    expect(harness.settings.update).toHaveBeenLastCalledWith({})
  })

  it("passes validated host themes and explicit resets to settings storage", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)
    await invokeFrom(21, ipcChannels.settingsUpdate, {
      hostThemeOverrides: { a: "paper", b: "dracula", c: "forest", invalid: "missing", ["x".repeat(129)]: "paper" }
    })
    expect(harness.settings.update).toHaveBeenLastCalledWith({ hostThemeOverrides: { c: "forest" } })
    await invokeFrom(21, ipcChannels.settingsUpdate, { hostThemeOverrides: [] })
    expect(harness.settings.update).toHaveBeenLastCalledWith({})
    await invokeFrom(21, ipcChannels.settingsUpdate, { hostThemeOverrides: {} })
    expect(harness.settings.update).toHaveBeenLastCalledWith({ hostThemeOverrides: {} })
  })

  it("applies updated reconnect settings to the connection manager", async () => {
    const harness = createHarness()
    const nextSettings = {
      locale: "en" as const,
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: false,
      reconnectMode: "limited" as const,
      restorePreviousWorkspace: true,
      confirmMultilinePaste: true,
      bindAddress: "127.0.0.1" as const
    }
    harness.settings.update.mockResolvedValue(nextSettings)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.settingsUpdate, { autoReconnect: false })).resolves.toEqual(nextSettings)
    expect(harness.connections.updateRetryPolicy).toHaveBeenCalledWith(nextSettings)
    expect(harness.other.webContents.send).toHaveBeenCalledWith(ipcChannels.settingsChanged, nextSettings)
    expect(harness.owner.webContents.send).not.toHaveBeenCalled()
  })

  it("returns a canceled diagnostics export without writing a file", async () => {
    const harness = createHarness()
    electron.BrowserWindow.fromWebContents.mockReturnValue(harness.owner)
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true })
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.diagnosticsExport)).resolves.toEqual({ canceled: true })
    expect(electron.dialog.showSaveDialog).toHaveBeenCalledWith(harness.owner, expect.objectContaining({
      defaultPath: expect.stringMatching(/^rocker-diagnostics-\d{8}-\d{6}\.json$/)
    }))
    expect(harness.diagnostics.snapshot).not.toHaveBeenCalled()
    expect(harness.settings.loadWithStatus).not.toHaveBeenCalled()
    expect(harness.settings.get).not.toHaveBeenCalled()
  })

  it("keeps key references in explicit configuration exports without loading credentials", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-config-export-"))
    try {
      const output = join(directory, "rocker-config.json")
      const harness = createHarness()
      const snapshot = configurationSnapshot()
      const host = { ...snapshot.hosts[0], authMethod: "privateKey", identityFile: "/fixture/key" }
      harness.createConfigurationExportSnapshot.mockResolvedValue({ ...snapshot, hosts: [host] })
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.configExportTemplate)).resolves.toEqual({ canceled: false, path: output })

      expect(harness.createConfigurationExportSnapshot).toHaveBeenCalledWith(false)
      const serialized = await readFile(output, "utf8")
      expect(serialized).not.toContain("password-value")
      expect(JSON.parse(serialized)).toMatchObject({ format: "rocker-config", containsSecrets: false, hosts: [host] })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("exports an encrypted migration bundle without plaintext credentials", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-config-export-"))
    try {
      const output = join(directory, "rocker-config.bundle")
      const harness = createHarness()
      harness.createConfigurationExportSnapshot.mockResolvedValue(configurationSnapshot())
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.configExportBundle, "migration password"))
        .resolves.toEqual({ canceled: false, path: output })

      expect(harness.createConfigurationExportSnapshot).toHaveBeenCalledWith(true)
      expect(await readFile(output, "utf8")).not.toContain("password-value")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("keeps selected import bytes in Main and binds the ticket to its owner", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-config-import-"))
    try {
      const input = join(directory, "rocker-config.json")
      await writeFile(input, '{"format":"rocker-config","version":1,"containsSecrets":false,"createdAt":"2026-09-08T00:00:00.000Z","hosts":[],"settings":{}}', "utf8")
      const harness = createHarness()
      harness.configuration.preview.mockResolvedValue({ encrypted: false, requiresPassword: false })
      harness.configuration.import.mockResolvedValue({ importedHosts: 0 })
      electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
      registerIpcHandlers(harness.dependencies)

      const selected = await invokeFrom(21, ipcChannels.configImportChoose) as { canceled: boolean; importId?: string }
      expect(selected).toMatchObject({ canceled: false })
      expect(selected.importId).toEqual(expect.any(String))
      expect(harness.configuration.preview).toHaveBeenCalledWith(expect.any(Uint8Array), undefined)

      await expect(invokeFrom(22, ipcChannels.configImportApply, { importId: selected.importId, resolution: {} }))
        .rejects.toThrow("Import is owned by another window")
      await expect(invokeFrom(21, ipcChannels.configImportApply, { importId: selected.importId, resolution: {} }))
        .resolves.toEqual({ importedHosts: 0 })
      expect(harness.configuration.import).toHaveBeenCalledWith(expect.any(Uint8Array), undefined, {})
      expect(harness.forwarding.startProfile).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("does not apply the same import ticket concurrently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-config-import-"))
    try {
      const input = join(directory, "rocker-config.json")
      await writeFile(input, '{"format":"rocker-config","version":1,"containsSecrets":false,"createdAt":"2026-09-08T00:00:00.000Z","hosts":[],"settings":{}}', "utf8")
      const harness = createHarness()
      let resolveImport!: (value: { importedHosts: number }) => void
      harness.configuration.preview.mockResolvedValue({ encrypted: false, requiresPassword: false })
      harness.configuration.import.mockReturnValue(new Promise((resolve) => { resolveImport = resolve }))
      electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
      registerIpcHandlers(harness.dependencies)
      const selected = await invokeFrom(21, ipcChannels.configImportChoose) as { importId: string }

      const first = invokeFrom(21, ipcChannels.configImportApply, { importId: selected.importId, resolution: {} })
      await flush()
      await expect(invokeFrom(21, ipcChannels.configImportApply, { importId: selected.importId, resolution: {} }))
        .rejects.toThrow("Configuration import is already running")
      resolveImport({ importedHosts: 0 })
      await expect(first).resolves.toEqual({ importedHosts: 0 })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("exposes sanitized credential protection state and validates Vault passwords", async () => {
    const harness = createHarness()
    harness.credentials.protectionStatus.mockResolvedValue({ mode: "keychain", keychainAvailable: true, vaultState: "not-configured" })
    harness.credentials.enableVault.mockResolvedValue(undefined)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.credentialProtectionStatus)).resolves.toEqual({
      mode: "keychain",
      keychainAvailable: true,
      vaultState: "not-configured"
    })
    await expect(invokeFrom(21, ipcChannels.credentialVaultEnable, "vault password")).resolves.toEqual({
      mode: "keychain",
      keychainAvailable: true,
      vaultState: "not-configured"
    })
    expect(harness.credentials.enableVault).toHaveBeenCalledWith("vault password")
    await expect(invokeFrom(21, ipcChannels.credentialVaultEnable, "")).rejects.toThrow("Credential Vault password is invalid")
    expect(JSON.stringify(harness.credentials.protectionStatus.mock.results)).not.toContain("vault password")
  })

  it("writes a versioned diagnostics export selected by the owning window", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-diagnostics-"))
    try {
      const target = join(directory, "diagnostics.json")
      const harness = createHarness()
      harness.settings.loadWithStatus.mockResolvedValue({ status: "ok", value: defaultSettings })
      electron.BrowserWindow.fromWebContents.mockReturnValue(harness.owner)
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.diagnosticsExport)).resolves.toEqual({ canceled: false, path: target })
      const payload = JSON.parse(await readFile(target, "utf8")) as { schemaVersion: number; events: unknown[]; buildChannel: string; runtimeMode: string }
      expect(payload.schemaVersion).toBe(1)
      expect(payload.events).toHaveLength(1)
      expect(payload.buildChannel).toBe("release")
      expect(payload.runtimeMode).toBe("packaged")
      expect(payload).toHaveProperty("settings.locale", "en")
      expect(harness.settings.loadWithStatus).toHaveBeenCalledWith({ consumeHealth: false })
      expect(harness.settings.get).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("exports diagnostics when the real Settings store cannot be read", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-diagnostics-"))
    const logger = new DiagnosticLogger(join(directory, "logs"))
    try {
      const settingsPath = join(directory, "settings.json")
      await mkdir(settingsPath)
      const target = join(directory, "diagnostics.json")
      const harness = createHarness()
      harness.dependencies.settings = new SettingsStore(settingsPath)
      harness.dependencies.diagnostics = logger
      logger.record({ category: "session", action: "connected" })
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.diagnosticsExport)).resolves.toEqual({ canceled: false, path: target })

      const serialized = await readFile(target, "utf8")
      expect(JSON.parse(serialized).settings).toEqual({})
      expect(JSON.parse(serialized)).toMatchObject({
        schemaVersion: 1,
        settings: {},
        events: [
          { category: "session", action: "connected" },
          { category: "storage", action: "read-failed", reason: "unavailable", details: { store: "settings", phase: "diagnostic-export" } }
        ]
      })
      expect(serialized).not.toContain(directory)
      expect(await harness.dependencies.settings.loadWithStatus()).toMatchObject({ status: "blocked" })
    } finally {
      await logger.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each(["corrupt", "permission", "recovery-failed", "conflict"] as const)("keeps the Settings failure reason %s without exporting its message", async (reason) => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-diagnostics-"))
    const logger = new DiagnosticLogger(join(directory, "logs"))
    try {
      const target = join(directory, "diagnostics.json")
      const harness = createHarness()
      harness.dependencies.diagnostics = logger
      harness.settings.loadWithStatus.mockResolvedValue({ status: "blocked", issue: { store: "settings", reason, message: "private payload /home/user/settings.json password-value" } })
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.diagnosticsExport)).resolves.toEqual({ canceled: false, path: target })

      const serialized = await readFile(target, "utf8")
      expect(JSON.parse(serialized).settings).toEqual({})
      expect(JSON.parse(serialized)).toMatchObject({ settings: {}, events: [{ reason, details: { store: "settings", phase: "diagnostic-export" } }] })
      expect(serialized).not.toMatch(/private payload|\/home\/user|password-value/)
    } finally {
      await logger.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("exports without Settings when loading unexpectedly rejects", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-diagnostics-"))
    const logger = new DiagnosticLogger(join(directory, "logs"))
    try {
      const target = join(directory, "diagnostics.json")
      const harness = createHarness()
      harness.dependencies.diagnostics = logger
      harness.settings.loadWithStatus.mockRejectedValue(new Error("private payload /home/user/settings.json password-value"))
      harness.settings.get.mockRejectedValue(new Error("private payload"))
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.diagnosticsExport)).resolves.toEqual({ canceled: false, path: target })

      const serialized = await readFile(target, "utf8")
      expect(JSON.parse(serialized).settings).toEqual({})
      expect(JSON.parse(serialized)).toMatchObject({ settings: {}, events: [{ reason: "unavailable", details: { store: "settings" } }] })
      expect(serialized).not.toMatch(/private payload|\/home\/user|password-value/)
    } finally {
      await logger.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("leaves the Settings recovery notice available after diagnostics export", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-diagnostics-"))
    try {
      const settingsPath = join(directory, "settings.json")
      await writeFile(settingsPath, "{broken", "utf8")
      await writeFile(`${settingsPath}.bak`, JSON.stringify({ ...defaultSettings, locale: "zh-CN" }), "utf8")
      const target = join(directory, "diagnostics.json")
      const harness = createHarness()
      harness.dependencies.settings = new SettingsStore(settingsPath)
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
      registerIpcHandlers(harness.dependencies)

      await invokeFrom(21, ipcChannels.diagnosticsExport)

      expect(JSON.parse(await readFile(target, "utf8"))).toHaveProperty("settings.locale", "zh-CN")
      await expect(harness.dependencies.settings.loadWithStatus({ consumeHealth: true })).resolves.toMatchObject({ status: "recovered", source: "backup" })
      await expect(harness.dependencies.settings.loadWithStatus({ consumeHealth: true })).resolves.toMatchObject({ status: "ok" })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("still rejects diagnostics exports when the selected destination cannot be written", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-diagnostics-"))
    try {
      const harness = createHarness()
      harness.settings.loadWithStatus.mockResolvedValue({ status: "ok", value: defaultSettings })
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: directory })
      registerIpcHandlers(harness.dependencies)

      await expect(invokeFrom(21, ipcChannels.diagnosticsExport)).rejects.toThrow(/^Diagnostics export failed$/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("reads no bootstrap resources until the pending renderer identity is current", async () => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents.mockReturnValue(undefined)
    let ready!: (owner: RuntimeOwner) => void
    harness.windows.waitForCurrentOwner.mockReturnValueOnce(new Promise((resolve) => { ready = resolve }))
    registerIpcHandlers(harness.dependencies)
    const event = bootstrapEvent()
    const loading = Promise.resolve(electron.handlers.get(ipcChannels.bootstrapLoad)!(event))
    expect(harness.settings.loadWithStatus).not.toHaveBeenCalled()
    expect(harness.hosts.loadWithStatus).not.toHaveBeenCalled()
    harness.windows.currentOwnerForWebContents.mockReturnValue(owner21)
    ready(owner21)
    await loading
    expect(harness.settings.loadWithStatus).toHaveBeenCalledOnce()
    expect(harness.windows.loadWorkspaceWithStatus).toHaveBeenCalledWith(owner21, { consumeHealth: true })
  })

  it.each(["missing", "subframe", "detached", "destroyed", "getter"] as const)("rejects a %s sender before waiting for bootstrap readiness", async (state) => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents.mockReturnValue(undefined)
    registerIpcHandlers(harness.dependencies)
    const event = bootstrapEvent()
    if (state === "missing") event.senderFrame = null
    else if (state === "subframe") event.sender.mainFrame = { ...event.sender.mainFrame, routingId: 7 }
    else if (state === "detached") event.sender.mainFrame.detached = true
    else if (state === "destroyed") event.sender.mainFrame.isDestroyed.mockReturnValue(true)
    else Object.defineProperty(event.sender.mainFrame, "frameToken", { get() { throw new Error("/private/frame secret") } })
    await expect(Promise.resolve().then(() => electron.handlers.get(ipcChannels.bootstrapLoad)!(event))).rejects.toMatchObject({ reason: "cancelled" })
    expect(harness.windows.waitForCurrentOwner).not.toHaveBeenCalled()
    expect(harness.settings.loadWithStatus).not.toHaveBeenCalled()
    expect(JSON.stringify(harness.diagnostics.record.mock.calls)).not.toMatch(/private|secret/)
  })

  it.each(["frame", "generation"] as const)("rejects a changed %s after readiness without loading protected resources", async (changed) => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents.mockReturnValue(undefined)
    let ready!: (owner: RuntimeOwner) => void
    harness.windows.waitForCurrentOwner.mockReturnValueOnce(new Promise((resolve) => { ready = resolve }))
    registerIpcHandlers(harness.dependencies)
    const event = bootstrapEvent()
    const loading = Promise.resolve(electron.handlers.get(ipcChannels.bootstrapLoad)!(event))
    const rejected = expect(loading).rejects.toMatchObject({ reason: "cancelled" })
    harness.windows.currentOwnerForWebContents.mockReturnValue(changed === "generation" ? owner21Generation2 : owner21)
    if (changed === "frame") event.sender.mainFrame = { ...event.sender.mainFrame, frameToken: "new-frame" }
    ready(owner21)
    await rejected
    expect(harness.settings.loadWithStatus).not.toHaveBeenCalled()
    expect(harness.credentials.health).not.toHaveBeenCalled()
    expect(harness.diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({ action: "bootstrap-owner-unavailable", reason: "cancelled" }))
  })

  it.each(["timeout", "cancelled", "unexpected"] as const)("records safe bootstrap readiness failure %s", async (reason) => {
    const harness = createHarness()
    harness.windows.currentOwnerForWebContents.mockReturnValue(undefined)
    harness.windows.waitForCurrentOwner.mockRejectedValueOnce(reason === "unexpected" ? new Error("/private/path secret") : new RendererReadinessError(reason))
    registerIpcHandlers(harness.dependencies)
    await expect(Promise.resolve().then(() => electron.handlers.get(ipcChannels.bootstrapLoad)!(bootstrapEvent()))).rejects.toBeInstanceOf(RendererReadinessError)
    expect(harness.diagnostics.record).toHaveBeenCalledWith({ category: "window", action: "bootstrap-owner-unavailable", reason: reason === "unexpected" ? "unavailable" : reason, details: { webContentsId: 21 } })
    expect(harness.hosts.loadWithStatus).not.toHaveBeenCalled()
    expect(JSON.stringify(harness.diagnostics.record.mock.calls)).not.toMatch(/private|secret/)
  })

  it("returns all six bootstrap resources without protected values", async () => {
    const harness = createHarness()
    harness.settings.loadWithStatus.mockResolvedValue({
      status: "ok",
      value: { locale: "en", sidebarWidth: 220, terminalFont: "JetBrains Mono", terminalFontSize: 13, connectionTimeout: 15, autoReconnect: true, reconnectMode: "limited", restorePreviousWorkspace: true, confirmMultilinePaste: true, bindAddress: "127.0.0.1" }
    })
    harness.history.loadWithStatus.mockResolvedValue({ status: "defaulted", value: [], reason: "missing" })
    harness.hosts.loadWithStatus.mockResolvedValue({ status: "ok", value: [] })
    harness.credentials.health.mockResolvedValue({ store: "credentials", status: "ok" })
    harness.hostKeys.health.mockResolvedValue({ store: "hostKeys", status: "recovered", source: "backup" })
    harness.windows.loadWorkspaceWithStatus.mockResolvedValue({
      health: { store: "workspace", status: "ok" },
      value: undefined
    })
    registerIpcHandlers(harness.dependencies)

    const result = await invokeFrom(21, ipcChannels.bootstrapLoad)

    expect(Object.keys(result as object)).toEqual(["settings", "history", "workspace", "hosts", "credentials", "hostKeys"])
    expect(harness.diagnostics.record).toHaveBeenCalledWith({
      category: "window", action: "bootstrap-ready", details: {
        webContentsId: 21, hostCount: 0, sessionCount: 0, hosts: "ok", workspace: "ok", credentials: "ok", hostKeys: "recovered"
      }
    })
    expect(result).toMatchObject({
      settings: { value: expect.objectContaining({ locale: "en" }), health: { store: "settings", status: "ok" } },
      history: { value: [], health: { store: "history", status: "defaulted", reason: "missing" } },
      workspace: { health: { store: "workspace", status: "ok" } },
      hosts: { value: [], health: { store: "hosts", status: "ok" } },
      credentials: { health: { store: "credentials", status: "ok" } },
      hostKeys: { health: { store: "hostKeys", status: "recovered", source: "backup" } }
    })
    expect((result as { credentials: Record<string, unknown> }).credentials).not.toHaveProperty("value")
    expect((result as { hostKeys: Record<string, unknown> }).hostKeys).not.toHaveProperty("value")
    expect(harness.credentials.health).toHaveBeenCalledWith({ consumeHealth: true })
    expect(harness.hostKeys.health).toHaveBeenCalledWith({ consumeHealth: true })
  })

  it("redacts host identity file paths from the bootstrap snapshot", async () => {
    const harness = createHarness()
    const identityFile = "/private/user-data/.ssh/id_ed25519"
    harness.hosts.loadWithStatus.mockResolvedValue({
      status: "ok",
      value: [{
        id: "host-a",
        name: "Host A",
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "privateKey",
        identityFile,
        favorite: true,
        notes: ""
      }]
    })
    registerIpcHandlers(harness.dependencies)

    const result = await invokeFrom(21, ipcChannels.bootstrapLoad) as {
      hosts: { value?: Array<Record<string, unknown>> }
    }

    expect(result.hosts.value).toHaveLength(1)
    expect(result.hosts.value?.[0]).toMatchObject({ id: "host-a", hasIdentityFile: true })
    expect(result.hosts.value?.[0]).not.toHaveProperty("identityFile")
    expect(JSON.stringify(result)).not.toContain(identityFile)

    const retry = await invokeFrom(21, ipcChannels.bootstrapRetry, ["hosts"]) as {
      hosts: { value?: Array<Record<string, unknown>> }
    }
    expect(retry.hosts.value?.[0]).toMatchObject({ id: "host-a", hasIdentityFile: true })
    expect(retry.hosts.value?.[0]).not.toHaveProperty("identityFile")
    expect(JSON.stringify(retry)).not.toContain(identityFile)
  })

  it("restores a redacted host identity file in Main before saving", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await invokeFrom(21, ipcChannels.hostsSave, {
      profile: {
        id: "host-a",
        name: "Host A",
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "privateKey",
        hasIdentityFile: true,
        favorite: true,
        notes: ""
      }
    })

    expect(harness.hosts.saveRedacted).toHaveBeenCalledWith(expect.objectContaining({
      id: "host-a",
      hasIdentityFile: true,
      favorite: true
    }))
    expect(harness.hosts.save).not.toHaveBeenCalled()
  })

  it("duplicates a host through the serialized mutation queue", async () => {
    const harness = createHarness()
    const duplicate = { id: "host-copy", name: "Host A copy", authMethod: "agent", favorite: false, notes: "" }
    harness.hosts.duplicate.mockResolvedValue(duplicate)
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsDuplicate, "host-a")).resolves.toEqual({ ...duplicate, hasIdentityFile: false })
    expect(harness.mutations.run).toHaveBeenCalled()
    expect(harness.hosts.duplicate).toHaveBeenCalledWith("host-a")
  })

  it.for([',', '\t'])('recognizes a host table by content without writing credentials or hosts: %j', async (separator, { onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'rocker-table-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const input = join(directory, 'inventory.csv')
    await writeFile(input, '\uFEFF' + ['Groups,Label,Tags,Notes,Hostname/IP,Protocol,Port,Username,Password,KeyPath,Passphrase',
      'team,Lab,tag,internal,node.example,ssh,,dev,fixture-only,,'].map(line => line.replaceAll(',', separator)).join('\r\n'))
    const harness = createHarness()
    harness.settings.get.mockResolvedValue(settingsSnapshot())
    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
    registerIpcHandlers(harness.dependencies)
    const result = await invokeFrom(21, ipcChannels.hostsImport)
    expect(result).toMatchObject({ type: separator === ',' ? 'CSV' : 'TSV', rows: [
      { name: 'Lab', host: 'node.example', port: '22', username: 'dev', hasPassword: true }
    ] })
    expect(JSON.stringify(result)).not.toContain('fixture-only')
    expect(harness.hosts.save).not.toHaveBeenCalled()
    expect(harness.credentials.set).not.toHaveBeenCalled()
  })

  it.for([
    { format: 'CSV', withKey: false, includeCredentials: true },
    { format: 'TSV', withKey: false, includeCredentials: true },
    { format: 'CSV', withKey: false, includeCredentials: false },
    { format: 'CSV', withKey: true, includeCredentials: true },
    { format: 'TSV', withKey: true, includeCredentials: false }
  ])('authenticates independently from a reopened $format import (key=$withKey, credentials=$includeCredentials)',
  { timeout: 15_000 }, async ({ format, withKey, includeCredentials }, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'rocker-import-login-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const password = ' fixture,"quoted"\tvalue '
    const server = await createSshTestServer({
      password, advertisePassword: withKey, sftpFiles: { '/project/test.txt': 'ok' },
      execOutput: 'LISTEN 0 128 127.0.0.1:3000 0.0.0.0:*\n'
    })
    onTestFinished(() => server.close())
    const input = join(root, 'inventory.csv')
    const header = 'Groups,Label,Tags,Notes,Hostname/IP,Protocol,Port,Username,Password,KeyPath,Passphrase'
    const key = join(root, 'fixture-identity')
    if (withKey) await writeFile(key, 'fixture')
    const row = ['team', 'Lab', '', '说明', '127.0.0.1', 'ssh', server.port, TEST_USERNAME, `"${password.replaceAll('"', '""')}"`,
      withKey ? `"${key}"` : '', withKey ? 'fixture-passphrase' : '']
    const delimiter = format === 'CSV' ? ',' : '\t'
    const text = '\uFEFF' + header.replaceAll(',', format === 'CSV' ? ',\t' : delimiter) + '\r\n' + row.join(delimiter)
    await writeFile(input, text)
    const hostsPath = join(root, 'rocker.json'), vaultPath = join(root, 'vault.json')
    const vault = () => new CredentialVault(new Map(), { encrypt: vi.fn(), decrypt: vi.fn() }, new JsonVaultStore(vaultPath))
    const { dependencies: deps, settings } = createHarness()
    settings.get.mockResolvedValue(defaultSettings)
    deps.hosts = new HostStore(hostsPath)
    deps.credentials = vault()
    deps.hostChanges = new HostMutationJournal(root)
    deps.mutations = new SerializedOperationQueue()
    const hostKeys = new JsonHostKeyStore(join(root, 'host-keys.json'))
    deps.hostKeys = hostKeys
    await deps.credentials.enableVault('fixture vault password')
    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
    const dispose = registerIpcHandlers(deps)
    const preview = await invokeFrom(21, ipcChannels.hostsImport) as HostPreview
    expect(preview).toMatchObject({ type: format, rows: [{ name: 'Lab', hasPassword: true }] })
    const saved = await invokeFrom(21, ipcChannels.hostsImportCommit, { token: preview.token, selected: preview.rows, includeCredentials })
    expect(JSON.stringify([preview, saved])).not.toMatch(/quoted|fixture-passphrase|fixture-identity/)
    expect(server.connectionCount).toBe(0)
    expect(await hostKeys.entries()).toEqual([])
    expect(await readFile(input, 'utf8')).toBe(text)
    for (const path of [hostsPath, vaultPath]) expect(await readFile(path, 'utf8')).not.toMatch(/quoted|fixture-passphrase/)
    dispose()

    if (withKey) await rename(key, join(root, 'moved-identity'))
    deps.hosts = new HostStore(hostsPath)
    deps.credentials = vault()
    const [profile] = await deps.hosts.list()
    expect(profile).toMatchObject({ host: '127.0.0.1', port: server.port, username: TEST_USERNAME, notes: '说明' })
    const hostId = profile.id
    expect(profile.authMethod).toBe(withKey ? 'privateKey' : 'password')
    const promptForHostKey = vi.fn(async () => true)
    const promptForAuth = vi.fn<AuthPromptHandler>(async (_, question) => question.purpose === 'confirm-password' ? [] : [password])
    const savePassword = vi.fn()
    const connections = new SshConnectionManager({
      resolve: createConnectionResolver({ hosts: deps.hosts, credentials: deps.credentials, settings: deps.settings, hostKeys,
        serialize: read => deps.mutations.run(read) }),
      hostKeys, promptForHostKey, promptForAuth
    })
    deps.connections = connections
    deps.sessions = new TerminalSessionManager({ connections, savePassword })
    deps.ports = new PortService(connections)
    deps.sftp = new SftpManager(connections)
    const unregister = registerIpcHandlers(deps)
    onTestFinished(async () => {
      unregister()
      await Promise.all([deps.sessions.releaseOwner(owner21), deps.ports.releaseOwner(owner21), deps.sftp.releaseOwner(owner21)])
      await connections.releaseOwner(owner21)
    })
    const probe = () => invokeFrom(21, ipcChannels.hostsTestConnection, hostId)
    await expect(probe()).resolves.toMatchObject({ status: 'failed', reason: 'configuration' })
    expect(server.connectionCount).toBe(0)
    await deps.credentials.unlockVault('fixture vault password')
    expect(await deps.credentials.has(hostId, 'password')).toBe(includeCredentials)
    expect(await deps.credentials.has(hostId, 'passphrase')).toBe(withKey && includeCredentials)
    const terminal = { hostId, sessionId, cols: 80, rows: 24 }
    if (!withKey && !includeCredentials) {
      await expect(probe()).resolves.toMatchObject({ status: 'failed', reason: 'authentication' })
      await expect(invokeFrom(21, ipcChannels.sessionOpen, terminal)).rejects.toMatchObject({ reason: 'authentication' })
      await invokeFrom(21, ipcChannels.sessionClose, sessionId)
      await expect(invokeFrom(21, ipcChannels.portsOpenWorkspace, 'pf', hostId)).rejects.toThrow('PF connection failed: authentication')
      await expect(invokeFrom(21, ipcChannels.sftpOpen, 'files', hostId)).rejects.toThrow('SFTP connection failed: authentication')
      expect(server.connectionCount).toBe(0)
      expect(promptForAuth).not.toHaveBeenCalled()
      expect(promptForHostKey).not.toHaveBeenCalled()
      expect(savePassword).not.toHaveBeenCalled()
      expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, pendingRequests: 0 })
      return
    }
    const reads = vi.spyOn(deps.credentials, 'get')
    const passwordReads = () => reads.mock.calls.filter(([, kind]) => kind === 'password').length
    await expect(probe()).resolves.toMatchObject({ status: 'reachable' })
    expect(passwordReads()).toBe(withKey ? 0 : 1)
    await expect(invokeFrom(21, ipcChannels.sessionOpen, terminal)).resolves.toMatchObject({ state: 'connected' })
    expect(passwordReads()).toBe(withKey ? 1 : 2)
    if (withKey) {
      const confirm = promptForAuth.mock.calls.findIndex(([, question]) => question.purpose === 'confirm-password')
      const read = reads.mock.calls.findIndex(([, kind]) => kind === 'password')
      expect(promptForAuth.mock.invocationCallOrder[confirm]).toBeLessThan(reads.mock.invocationCallOrder[read])
    }
    expect(savePassword).toHaveBeenCalledTimes(includeCredentials ? 0 : 1)
    await invokeFrom(21, ipcChannels.sessionClose, sessionId)
    await invokeFrom(21, ipcChannels.portsOpenWorkspace, 'pf', hostId)
    expect(passwordReads()).toBe(withKey ? 1 : 3)
    // The short scan lease resolves the profile again, but reuses the PF transport.
    await expect(invokeFrom(21, ipcChannels.portsScan, { workspaceId: 'pf' })).resolves.toMatchObject([{ remotePort: 3000 }])
    expect(passwordReads()).toBe(withKey ? 1 : 4)
    expect(server.connectionCount).toBe(3)
    await invokeFrom(21, ipcChannels.portsCloseWorkspace, 'pf')
    await invokeFrom(21, ipcChannels.sftpOpen, 'files', hostId)
    await expect(invokeFrom(21, ipcChannels.sftpList, 'files', '/project')).resolves.toMatchObject({ entries: [{ name: 'test.txt' }] })
    await invokeFrom(21, ipcChannels.sftpClose, 'files')
    expect(promptForHostKey).toHaveBeenCalledOnce()
    expect(server.connectionCount).toBe(4)
    expect(promptForAuth.mock.calls.map(([, question]) => question.purpose)).toEqual(withKey ? [
      'key-password-fallback', 'confirm-password', ...(includeCredentials ? [] : ['new-password']),
      'key-password-fallback', 'key-password-fallback'
    ] : [])
    expect(passwordReads()).toBe(withKey ? 1 : 5)
    expect(savePassword).toHaveBeenCalledTimes(includeCredentials ? 0 : 1)
    expect(connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, pendingRequests: 0 })
  })

  it.for(['default', 'opt-in', 'replace-key', 'rollback'])('isolates single-file imports and protects secrets: %s', async (mode, { onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'rocker-import-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const input = join(directory, 'hosts.csv'), key = join(directory, 'original-key')
    const replacement = join(directory, 'replacement-key')
    await Promise.all([writeFile(key, 'fixture'), writeFile(replacement, 'fixture'), writeFile(input,
      'Label,Hostname/IP,Username,Password,KeyPath,Passphrase,Notes,Protocol\n' +
      `Lab,box.example,dev," padded ","${key}",key-secret,"a,b",ssh\n` +
      'Other,other.example,dev,not-selected,,,,ssh\nBlocked,node.example,dev,,,,,rdp')])
    const harness = createHarness()
    const hosts = new HostStore(join(directory, 'rocker.json'))
    harness.dependencies.hosts = hosts
    harness.dependencies.hostChanges = new HostMutationJournal(directory)
    const write = vi.fn(async () => {
      if (mode === 'rollback') throw new Error('fixture failure')
      return { imported: [], skippedExisting: [] }
    })
    harness.dependencies.credentials.importValues = write
    harness.settings.get.mockResolvedValue(settingsSnapshot())
    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
    registerIpcHandlers(harness.dependencies)
    const open = () => invokeFrom(21, ipcChannels.hostsImport) as Promise<HostPreview>
    const previous = await open(), preview = await open()
    expect(JSON.stringify(preview)).not.toMatch(/original-key|padded|key-secret|not-selected/)
    const request = { token: preview.token, selected: [preview.rows[0]], includeCredentials: mode !== 'default' }
    const submit = (changes = {}) => invokeFrom(21, ipcChannels.hostsImportCommit, { ...request, ...changes })
    await expect(submit({ token: previous.token })).rejects.toThrow('expired')
    await expect(invokeFrom(22, ipcChannels.hostsImportCommit, request)).rejects.toThrow('expired')
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [input, input] })
    await expect(open()).rejects.toThrow('Single file')
    for (const selected of [[preview.rows[2]], [preview.rows[0], preview.rows[0]], [{ ...preview.rows[0], keyToken: 'forged' }]]) {
      await expect(submit({ selected })).rejects.toThrow()
    }
    expect(write).not.toHaveBeenCalled()
    if (mode === 'rollback') {
      await expect(submit()).rejects.toThrow('Cannot commit')
      expect(await hosts.list()).toEqual([])
      expect(write).toHaveBeenCalledOnce()
      return
    }
    if (mode === 'replace-key') {
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [replacement] })
      const choice = await invokeFrom(21, ipcChannels.hostsImportKey, preview.token) as { token: string }
      request.selected[0].keyToken = choice.token
    }
    const result = await submit()
    expect(JSON.stringify(result)).not.toMatch(/original-key|replacement-key|padded|key-secret/)
    const [saved] = await hosts.list()
    expect(saved).toMatchObject({ name: 'Lab', identityFile: mode === 'replace-key' ? replacement : key, notes: 'a,b' })
    expect(await readFile(join(directory, 'rocker.json'), 'utf8')).not.toMatch(/padded|key-secret|not-selected/)
    if (mode === 'default') expect(write).not.toHaveBeenCalled()
    else expect(write).toHaveBeenCalledWith({ [`${saved.id}:password`]: ' padded ',
      ...(mode === 'opt-in' ? { [`${saved.id}:passphrase`]: 'key-secret' } : {}) })
  })

  it.each(["confirm", "cancel", "changed", "concurrent", "blocked", "stale"] as const)("previews SSH config before writes: %s", async mode => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ssh-preview-"))
    try {
      const input = join(directory, "config")
      const key = join(directory, 'secret')
      await writeFile(key, 'placeholder')
      await writeFile(input, `Host box\nUser dev\nIdentityFile "${key}"` + (mode === "blocked" ? "\nProxyJump box" : ""))
      const harness = createHarness()
      const hosts = new HostStore(join(directory, "hosts.json"))
      harness.dependencies.hosts = hosts
      harness.settings.get.mockResolvedValue(settingsSnapshot())
      electron.BrowserWindow.fromWebContents.mockReturnValue(harness.owner)
      electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
      registerIpcHandlers(harness.dependencies)
      const opening = invokeFrom(21, ipcChannels.hostsImport)
      if (mode === 'blocked') {
        await expect(opening).rejects.toThrow('line 4')
        expect(await hosts.list()).toEqual([])
        return
      }
      const preview = await opening as HostPreview
      expect(preview.rows).toMatchObject([{ host: 'box', username: 'dev', port: '22', keyAvailable: true }])
      expect(JSON.stringify(preview)).not.toContain('secret')
      expect(await hosts.list()).toEqual([])
      if (mode === 'changed') await writeFile(input, 'Host changed')
      if (mode === 'concurrent') await hosts.importOpenSSHConfig('Host other')
      if (mode === 'stale') harness.windows.currentOwnerForWebContents.mockReturnValue(owner21Generation2)
      if (mode === 'cancel') await invokeFrom(21, ipcChannels.hostsImportCancel, preview.token)
      const request = { token: preview.token, selected: preview.rows, includeCredentials: false }
      const result = invokeFrom(21, ipcChannels.hostsImportCommit, request)
      if (mode === "confirm") {
        const imported = await result
        expect(imported).toMatchObject([{ name: "box", hasIdentityFile: true }])
        expect(JSON.stringify(imported)).not.toContain("secret")
        expect((await hosts.list())[0].identityFile).toMatch(/secret$/)
        await expect(invokeFrom(21, ipcChannels.hostsImportCommit, request)).rejects.toThrow('expired')
        const repeated = await invokeFrom(21, ipcChannels.hostsImport) as HostPreview
        await expect(invokeFrom(21, ipcChannels.hostsImportCommit, { ...request, token: repeated.token })).rejects.toThrow()
        expect(await hosts.list()).toHaveLength(1)
      } else await expect(result).rejects.toThrow()
      expect((await hosts.list()).map(host => host.name)).toEqual(mode === 'confirm' ? ['box'] : mode === 'concurrent' ? ['other'] : [])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.for([false, true])("reviews required jumps for selected hosts and rechecks every included file (changed=%s)", async (changed, { onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ssh-selection-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const input = join(directory, "config")
    const included = join(directory, "fragment")
    const text = "Host jump\nHost app\nProxyJump jump\nHost skip"
    await writeFile(input, 'Include "' + included + '"')
    await writeFile(included, text)
    const harness = createHarness()
    const hosts = new HostStore(join(directory, "hosts.json"))
    harness.dependencies.hosts = hosts
    harness.settings.get.mockResolvedValue(settingsSnapshot())
    electron.BrowserWindow.fromWebContents.mockReturnValue(harness.owner)
    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [input] })
    registerIpcHandlers(harness.dependencies)
    const preview = await invokeFrom(21, ipcChannels.hostsImport) as HostPreview
    expect(preview.rows[1].via.map(i => preview.rows[i].name)).toEqual(['jump'])
    const request = { token: preview.token, selected: [preview.rows[1]], includeCredentials: false }
    await expect(invokeFrom(21, ipcChannels.hostsImportCommit, request)).rejects.toThrow()
    if (changed) await writeFile(included, text + '\n# edit')
    const result = invokeFrom(21, ipcChannels.hostsImportCommit, { ...request, selected: preview.rows.slice(0, 2) })
    if (changed) await expect(result).rejects.toThrow()
    else expect(JSON.stringify(await result)).not.toContain('skip')
    const profiles = await hosts.list()
    expect(profiles.map(profile => profile.name)).toEqual(changed ? [] : ["jump", "app"])
    if (!changed) expect(profiles[1].ssh?.jumpHostIds).toEqual([profiles[0].id])
  })

  it.for(["directory", "missing", "file"])("starts the private-key picker in .ssh only when it is a directory (%s)", async (kind, { onTestFinished }) => {
    const home = await mkdtemp(join(tmpdir(), "rocker-picker-"))
    onTestFinished(() => rm(home, { recursive: true, force: true }))
    const sshDirectory = join(home, ".ssh")
    if (kind === "directory") await mkdir(sshDirectory)
    if (kind === "file") await writeFile(sshDirectory, "")
    electron.app.getPath.mockReturnValue(home)
    const harness = createHarness()
    electron.BrowserWindow.fromWebContents.mockReturnValue(harness.owner)
    electron.dialog.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: ["/home/rock/.ssh/id_ed25519"] })
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsChooseIdentityFile)).resolves.toBe("/home/rock/.ssh/id_ed25519")
    expect(electron.app.getPath).toHaveBeenCalledWith("home")
    expect(electron.dialog.showOpenDialog).toHaveBeenNthCalledWith(1, harness.owner, {
      title: "Choose SSH private key",
      defaultPath: kind === "directory" ? sshDirectory : home,
      properties: ["openFile"]
    })
    await expect(invokeFrom(21, ipcChannels.hostsChooseIdentityFile)).resolves.toBeUndefined()
  })

  it("rejects non-boolean favorite values before storage", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsSetFavorite, "host-a", "yes"))
      .rejects.toThrow("Invalid favorite setting")
    expect(harness.hosts.setFavorite).not.toHaveBeenCalled()
  })

  it("updates a host favorite through the serialized mutation queue", async () => {
    const harness = createHarness()
    harness.hosts.setFavorite.mockResolvedValue({ id: "host-a", name: "Host A", favorite: true })
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsSetFavorite, "host-a", true)).resolves.toMatchObject({ favorite: true })
    expect(harness.mutations.run).toHaveBeenCalled()
    expect(harness.hosts.setFavorite).toHaveBeenCalledWith("host-a", true)
  })

  it("accepts valid optional Host Profile editor metadata", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await invokeFrom(21, ipcChannels.hostsSave, {
      profile: {
        id: "host-a",
        name: "Host A",
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "password",
        publicKeyEnabled: false,
        charset: "gb18030",
        themeColor: "amber",
        environment: "production",
        tags: [" core ", "linux"],
        favorite: false,
        notes: ""
      }
    })

    expect(harness.hosts.save).toHaveBeenCalledWith(expect.objectContaining({
      publicKeyEnabled: false,
      charset: "gb18030",
      themeColor: "amber",
      environment: "production",
      tags: [" core ", "linux"]
    }))
  })

  it("rejects malformed Host organization metadata before saving", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    const base = {
      id: "host-a",
      name: "Host A",
      host: "127.0.0.1",
      port: 22,
      username: "rock",
      authMethod: "agent" as const,
      favorite: false,
      notes: ""
    }

    await expect(invokeFrom(21, ipcChannels.hostsSave, { profile: { ...base, environment: "unknown" } }))
      .rejects.toThrow("Invalid host environment")
    await expect(invokeFrom(21, ipcChannels.hostsSave, { profile: { ...base, tags: ["x".repeat(65)] } }))
      .rejects.toThrow("Invalid host tags")
    expect(harness.hosts.save).not.toHaveBeenCalled()
  })

  it("accepts empty optional values while their capabilities are disabled", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await invokeFrom(21, ipcChannels.hostsSave, {
      profile: {
        id: "host-a",
        name: "Host A",
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "password",
        publicKeyEnabled: false,
        favorite: false,
        notes: ""
      }
    })

    expect(harness.hosts.save).toHaveBeenCalledWith(expect.objectContaining({ publicKeyEnabled: false }))
  })

  it("rejects public-key login without its required identity file", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    const base = {
      id: "host-a",
      name: "Host A",
      host: "127.0.0.1",
      port: 22,
      username: "rock",
      authMethod: "password" as const,
      favorite: false,
      notes: ""
    }

    await expect(invokeFrom(21, ipcChannels.hostsSave, {
      profile: { ...base, publicKeyEnabled: true, authMethod: "privateKey" }
    })).rejects.toThrow("Private key path is required")
    expect(harness.hosts.save).not.toHaveBeenCalled()
  })

  it("rejects an overlong private key path before saving credentials", async () => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.hostsSave, {
      profile: {
        id: "host-a",
        name: "Host A",
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "privateKey",
        publicKeyEnabled: true,
        identityFile: "x".repeat(4_097),
        favorite: false,
        notes: ""
      },
      credentials: { passphrase: "should-not-be-persisted" }
    })).rejects.toThrow("Invalid private key path")

    expect(harness.hosts.save).not.toHaveBeenCalled()
    expect(harness.hosts.saveRedacted).not.toHaveBeenCalled()
    expect(harness.credentials.set).not.toHaveBeenCalled()
  })

  it('resolves registered keys in main, protects references and clears only the unlinked passphrase', async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'rocker-key-library-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const store = new HostStore(join(directory, 'rocker.json'))
    const harness = createHarness()
    harness.dependencies.hosts = store
    harness.credentials.get.mockResolvedValue('fixture')
    registerIpcHandlers(harness.dependencies)
    const profile = { id: 'host-a', name: 'A', host: 'localhost', port: 22, username: 'dev', favorite: false, notes: '' }
    const key = { id: 'team', label: 'Team', path: '/fixture/private/id', type: 'RSA' }
    await expect(invokeFrom(21, ipcChannels.identitiesSave, { label: 'Team', path: key.path })).rejects.toThrow('Choose a key file')
    await store.saveIdentity(key)
    await expect(store.saveIdentity({ ...key, id: 'other', label: 'team' })).rejects.toThrow('Duplicate')
    const request = { profile: { ...profile, authMethod: 'privateKey', keyId: key.id } }
    await invokeFrom(21, ipcChannels.hostsSave, request)
    expect(harness.credentials.set).toHaveBeenCalledWith('host-a', 'passphrase', 'fixture')
    expect(await store.list()).toMatchObject([{ identityFile: key.path, keyId: key.id }])
    expect(await invokeFrom(21, ipcChannels.identitiesList)).toEqual([{ id: 'team', label: 'Team', type: 'RSA', file: 'id', hosts: ['A'] }])
    await expect(invokeFrom(21, ipcChannels.identitiesRemove, key.id)).rejects.toThrow('in use')
    const event = bootstrapEvent()
    const reveal = electron.handlers.get(ipcChannels.hostsRevealPassword)!
    Object.assign(event.sender, { isFocused: () => false })
    await expect(reveal(event, profile.id)).rejects.toThrow('Inactive editor')
    Object.assign(event.sender, { isFocused: () => true })
    await expect(reveal(event, profile.id)).resolves.toBe('fixture')
    await invokeFrom(21, ipcChannels.hostsSave, { profile: { ...profile, authMethod: 'password' } })
    expect(harness.credentials.clear).toHaveBeenCalledWith(profile.id, 'passphrase')
    expect(harness.credentials.clear).not.toHaveBeenCalledWith(profile.id, 'password')
    await invokeFrom(21, ipcChannels.identitiesRemove, key.id)
    await expect(invokeFrom(21, ipcChannels.hostsSave, request)).rejects.toThrow('unavailable')
  })

  it.for(["list", "favorite"])("redacts key paths on %s and retains the current key across edits", async (mode, { onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-view-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const file = join(directory, "hosts.json")
    const store = new HostStore(file)
    const profile: HostProfile = {
      id: "host-a", name: "Host A", host: "127.0.0.1", port: 22, username: "dev",
      authMethod: "privateKey", identityFile: "/fixture/key-a", favorite: false, notes: ""
    }
    await store.save(profile)
    const harness = createHarness()
    harness.dependencies.hosts = store
    registerIpcHandlers(harness.dependencies)
    const view = mode === "list"
      ? (await invokeFrom(21, ipcChannels.hostsList) as HostProfile[])[0]
      : await invokeFrom(21, ipcChannels.hostsSetFavorite, profile.id, true) as HostProfile
    expect(view).not.toHaveProperty("identityFile")
    expect(view).toMatchObject({ id: profile.id, favorite: mode === "favorite", hasIdentityFile: true })
    await invokeFrom(21, ipcChannels.hostsSave, { profile: { ...view, notes: "edited" } })
    expect(await new HostStore(file).list()).toMatchObject([{ notes: "edited", identityFile: profile.identityFile }])
    await invokeFrom(21, ipcChannels.hostsSave, { profile: { ...profile, identityFile: "/fixture/key-b" } })
    await invokeFrom(21, ipcChannels.hostsSave, { profile: { ...view, notes: "later" } })
    expect(await new HostStore(file).list()).toMatchObject([{ notes: "later", identityFile: "/fixture/key-b" }])
    await invokeFrom(21, ipcChannels.hostsSave, { profile: { ...profile, authMethod: "password", identityFile: undefined } })
    await expect(invokeFrom(21, ipcChannels.hostsList)).resolves.toMatchObject([{ hasIdentityFile: false }])
    await expect(invokeFrom(21, ipcChannels.hostsSave, { profile: view })).rejects.toThrow("identity file is unavailable")
    expect((await new HostStore(file).list())[0]).not.toHaveProperty("identityFile")
  })

  it("serializes redacted host saves so a stale identity file cannot overwrite a newer save", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-ipc-hosts-"))
    try {
      const store = new HostStore(join(directory, "rocker.json"))
      const oldIdentityFile = "/private/user-data/.ssh/old_key"
      const newIdentityFile = "/private/user-data/.ssh/new_key"
      await store.save({
        id: "host-a",
        name: "Host A",
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "privateKey",
        identityFile: oldIdentityFile,
        favorite: false,
        notes: ""
      })
      const harness = createHarness()
      const dependencies = { ...harness.dependencies, hosts: store } as IpcDependencies
      registerIpcHandlers(dependencies)

      await Promise.all([
        invokeFrom(21, ipcChannels.hostsSave, {
          profile: {
            id: "host-a",
            name: "Host A",
            host: "127.0.0.1",
            port: 22,
            username: "rock",
            authMethod: "privateKey",
            hasIdentityFile: true,
            favorite: true,
            notes: ""
          }
        }),
        invokeFrom(21, ipcChannels.hostsSave, {
          profile: {
            id: "host-a",
            name: "Host A",
            host: "127.0.0.1",
            port: 22,
            username: "rock",
            authMethod: "privateKey",
            identityFile: newIdentityFile,
            favorite: false,
            notes: ""
          }
        })
      ])

      const stored = (await store.list()).find((profile) => profile.id === "host-a")
      expect(stored).toMatchObject({ id: "host-a", identityFile: newIdentityFile, favorite: false })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("settles each bootstrap resource independently and bounds unexpected adapter errors", async () => {
    const harness = createHarness()
    harness.settings.loadWithStatus.mockResolvedValue({ status: "ok", value: { locale: "en" } })
    harness.history.loadWithStatus.mockResolvedValue({ status: "ok", value: [] })
    harness.hosts.loadWithStatus.mockRejectedValue(new Error("/private/user-data/hosts.json leaked"))
    harness.credentials.health.mockRejectedValue(new Error("safeStorage secret leaked"))
    harness.hostKeys.health.mockResolvedValue({ store: "hostKeys", status: "ok" })
    harness.windows.loadWorkspaceWithStatus.mockResolvedValue({ health: { store: "workspace", status: "ok" }, value: undefined })
    registerIpcHandlers(harness.dependencies)

    const result = await invokeFrom(21, ipcChannels.bootstrapLoad) as {
      settings: { value?: unknown }
      history: { value?: unknown }
      hosts: { health: Record<string, unknown> }
      credentials: { health: Record<string, unknown> }
      hostKeys: { health: Record<string, unknown> }
    }

    expect(result.settings.value).toEqual({ locale: "en" })
    expect(result.history.value).toEqual([])
    expect(result.hosts.health).toEqual({ store: "hosts", status: "blocked", reason: "unavailable", message: "Stored data is unavailable." })
    expect(result.credentials.health).toEqual({ store: "credentials", status: "blocked", reason: "unavailable", message: "Stored data is unavailable." })
    expect(JSON.stringify(result)).not.toContain("private/user-data")
    expect(JSON.stringify(result)).not.toContain("safeStorage secret")
    expect(harness.diagnostics.record).toHaveBeenCalledWith({
      category: "window", action: "bootstrap-ready", details: {
        webContentsId: 21, sessionCount: 0, hosts: "blocked", credentials: "blocked", workspace: "ok", hostKeys: "ok"
      }
    })
    expect(JSON.stringify(harness.diagnostics.record.mock.calls)).not.toMatch(/private|secret|leaked/)
  })

  it("rejects bootstrap results when the renderer owner is replaced while loading", async () => {
    const harness = createHarness()
    let resolveSettings!: (result: unknown) => void
    harness.settings.loadWithStatus.mockReturnValue(new Promise((resolve) => { resolveSettings = resolve }))
    harness.windows.currentOwnerForWebContents
      .mockReturnValueOnce(owner21)
      .mockReturnValue(owner21Generation2)
    registerIpcHandlers(harness.dependencies)

    const loading = invokeFrom(21, ipcChannels.bootstrapLoad)
    await flush()
    resolveSettings({ status: "ok", value: {} })

    await expect(loading).rejects.toThrow("Renderer owner was replaced")
  })

  it("retries only a validated selected subset of bootstrap resources", async () => {
    const harness = createHarness()
    harness.hosts.loadWithStatus.mockResolvedValue({ status: "recovered", value: [], source: "backup" })
    registerIpcHandlers(harness.dependencies)

    const result = await invokeFrom(21, ipcChannels.bootstrapRetry, ["hosts"])

    expect(result).toEqual({ hosts: { value: [], health: { store: "hosts", status: "recovered", source: "backup" } } })
    expect(harness.hosts.loadWithStatus).toHaveBeenCalledWith({ consumeHealth: true })
    expect(harness.settings.loadWithStatus).not.toHaveBeenCalled()
    expect(harness.history.loadWithStatus).not.toHaveBeenCalled()
    expect(harness.windows.loadWorkspaceWithStatus).not.toHaveBeenCalled()
    expect(harness.credentials.health).not.toHaveBeenCalled()
    expect(harness.hostKeys.health).not.toHaveBeenCalled()
  })

  it("preserves a workspace conflict on retry without exposing raw data", async () => {
    const harness = createHarness()
    harness.windows.loadWorkspaceWithStatus.mockResolvedValue({
      health: { store: "workspace", status: "blocked", reason: "conflict", message: "/private/workspace.json secret" },
      value: { secret: "unsaved content" }
    })
    registerIpcHandlers(harness.dependencies)
    const result = await invokeFrom(21, ipcChannels.bootstrapRetry, ["workspace"])
    expect(result).toEqual({ workspace: { health: {
      store: "workspace", status: "blocked", reason: "conflict", message: "Stored data conflicts with unsaved changes."
    } } })
    expect(harness.windows.loadWorkspaceWithStatus).toHaveBeenCalledWith(owner21, { consumeHealth: true })
  })

  it("rechecks the owner before returning a bootstrap retry", async () => {
    const harness = createHarness()
    let resolveHosts!: (result: unknown) => void
    harness.hosts.loadWithStatus.mockReturnValue(new Promise((resolve) => { resolveHosts = resolve }))
    harness.windows.currentOwnerForWebContents
      .mockReturnValueOnce(owner21)
      .mockReturnValue(owner21Generation2)
    registerIpcHandlers(harness.dependencies)

    const retrying = invokeFrom(21, ipcChannels.bootstrapRetry, ["hosts"])
    await flush()
    resolveHosts({ status: "ok", value: [] })

    await expect(retrying).rejects.toThrow("Renderer owner was replaced")
  })

  it.each([
    [[], "non-empty"],
    [["hosts", "hosts"], "duplicate"],
    [["unknown"], "known"],
    [["settings", "history", "workspace", "hosts", "credentials", "hostKeys", "settings"], "six"]
  ])("rejects retry resources that are not a %s subset", async (resources, reason) => {
    const harness = createHarness()
    registerIpcHandlers(harness.dependencies)

    await expect(invokeFrom(21, ipcChannels.bootstrapRetry, resources)).rejects.toThrow(reason)
  })
})

function invokeFrom(ownerWebContentsId: number, channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = electron.handlers.get(channel)
  if (!handler) throw new Error(`IPC handler was not registered: ${channel}`)
  return Promise.resolve().then(() => handler({ sender: { id: ownerWebContentsId } }, ...args))
}

function bootstrapEvent() {
  const frame = { processId: 123, routingId: 21, frameToken: "frame-21", detached: false, isDestroyed: vi.fn(() => false) }
  return { sender: { id: 21, mainFrame: frame }, senderFrame: frame as typeof frame | null }
}

function createHarness() {
  let sessionListener: ((event: unknown) => void) | undefined
  const owner = createWindow(21)
  const other = createWindow(22)
  const sessions = {
    onEvent: vi.fn((listener: (event: unknown) => void) => {
      sessionListener = listener
      return vi.fn()
    }),
    ownerForSession: vi.fn(),
    hostIdForSession: vi.fn(),
    terminalDirectory: vi.fn(),
    open: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    ackOutput: vi.fn(),
    reconnect: vi.fn(),
    cancelReconnect: vi.fn(),
    close: vi.fn(),
    exec: vi.fn(),
    releaseOwner: vi.fn(),
    beginRestore: vi.fn(),
    completeRestore: vi.fn()
  }
  const connections = {
    ownerForConnection: vi.fn(),
    releaseOwner: vi.fn(),
    updateRetryPolicy: vi.fn(),
    testConnection: vi.fn()
  }
  const settings = { get: vi.fn(), update: vi.fn(), loadWithStatus: vi.fn() }
  const history = { add: vi.fn(), list: vi.fn(), clear: vi.fn(), loadWithStatus: vi.fn() }
  const credentials = {
    prepareHostChange: vi.fn(async () => ({ file: "credentials.json", rollback: vi.fn() })),
    get: vi.fn(),
    set: vi.fn(),
    clear: vi.fn(),
    health: vi.fn(),
    protectionStatus: vi.fn(),
    enableVault: vi.fn(),
    unlockVault: vi.fn(),
    lockVault: vi.fn(),
    disableVault: vi.fn()
  }
  const hostKeys = { health: vi.fn(), entries: vi.fn(), auditEntries: vi.fn(), remove: vi.fn() }
  const diagnostics = { record: vi.fn(), snapshot: vi.fn(() => [{ at: "2026-08-28T12:00:00.000Z", category: "session", action: "connected" }]) }
  const mutations = { run: vi.fn(async <T>(operation: () => Promise<T> | T) => operation()) }
  const configuration = { preview: vi.fn(), import: vi.fn() }
  const createConfigurationExportSnapshot = vi.fn()
  const hosts = { list: vi.fn().mockResolvedValue([]), identities: vi.fn(), save: vi.fn(), saveRedacted: vi.fn(), duplicate: vi.fn(), setFavorite: vi.fn(), remove: vi.fn(), importOpenSSHConfig: vi.fn(), loadWithStatus: vi.fn() }
  const forwardingProfiles = {
    list: vi.fn(async (_hostId?: string) => [] as ForwardingProfile[]),
    get: vi.fn(async (_id: string) => undefined as ForwardingProfile | undefined),
    save: vi.fn(),
    remove: vi.fn(),
    replace: vi.fn(),
    flush: vi.fn()
  }
  const currentOwnerForWebContents = vi.fn((id: number) => id === owner21.webContentsId ? owner21 : id === owner22.webContentsId ? owner22 : undefined)
  const windowForWebContents = vi.fn((id: number) => id === 21 ? owner : id === 22 ? other : undefined)
  const sendToOwner = vi.fn((targetOwner: RuntimeOwner, channel: string, ...args: unknown[]): boolean => {
    const currentOwner = currentOwnerForWebContents(targetOwner.webContentsId)
    if (!currentOwner || !sameRuntimeOwner(currentOwner, targetOwner)) return false
    const target = windowForWebContents(targetOwner.webContentsId)
    if (!target || target.isDestroyed()) return false
    target.webContents.send(channel, ...args)
    return true
  })
  const windows = {
    ownerWebContentsIds: () => [21, 22],
    currentOwnerForWebContents,
    waitForCurrentOwner: vi.fn<(id: number) => Promise<RuntimeOwner>>(),
    windowForWebContents,
    sendToOwner,
    workspaceForWebContents: vi.fn(),
    saveWorkspace: vi.fn(),
    loadWorkspace: vi.fn(),
    loadWorkspaceWithStatus: vi.fn()
  }
  const forwarding = { assertProfileOwner: vi.fn(), start: vi.fn(), stop: vi.fn(), stopProfile: vi.fn(), forgetProfileResult: vi.fn(), list: vi.fn(() => [] as ForwardingInfo[]), get: vi.fn(), resume: vi.fn(), ownerForForwarding: vi.fn(), releaseOwner: vi.fn(), onEvent: vi.fn(() => vi.fn()), startProfile: vi.fn() }
  const sftp = {
    dismissTransfer: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
    rename: vi.fn(),
    move: vi.fn(),
    copyRemote: vi.fn(),
    selectUpload: vi.fn(),
    selectDownload: vi.fn(),
    onEvent: vi.fn(() => vi.fn())
  }
  const dependencies = {
    hostChanges: { run: (_files: string[], operation: () => Promise<void>) => operation() },
    hosts,
    credentials,
    hostKeys,
    sessions,
    connections,
    ports: { scan: vi.fn(), openWorkspace: vi.fn(), closeWorkspace: vi.fn(), scanWorkspace: vi.fn(), releaseHost: vi.fn() },
    forwarding,
    sftp,
    forwardingProfiles,
    history,
    settings,
    diagnostics,
    mutations,
    configuration,
    createConfigurationExportSnapshot,
    diagnosticsAppVersion: "0.3.1",
    diagnosticsBuildChannel: "release",
    diagnosticsRuntimeMode: "packaged",
    snapshots: { load: vi.fn(), saveWindow: vi.fn(), removeWindow: vi.fn(), flush: vi.fn() },
    windows,
    createDuplicateWindow: vi.fn()
  } as unknown as IpcDependencies
  return {
    dependencies,
    hosts,
    forwardingProfiles,
    forwarding,
    sftp,
    windows,
    owner,
    other,
    sessions,
    connections,
    settings,
    history,
    credentials,
    hostKeys,
    diagnostics,
    mutations,
    configuration,
    createConfigurationExportSnapshot,
    ports: dependencies.ports,
    emitSession(event: unknown): void {
      if (!sessionListener) throw new Error("Session listener was not registered")
      sessionListener(event)
    }
  }
}

function configurationSnapshot() {
  return {
    createdAt: "2026-09-08T00:00:00.000Z",
    hosts: [{
      id: "host-a",
      name: "Host A",
      host: "server.example",
      port: 22,
      username: "root",
      authMethod: "password",
      favorite: false,
      notes: ""
    }],
    settings: settingsSnapshot(),
    hostKeys: [],
    credentials: [{ hostId: "host-a", kind: "password", value: "password-value" }]
  }
}

function settingsSnapshot(): AppSettings {
  return {
    locale: "en",
    sidebarWidth: 220,
    terminalFont: "JetBrains Mono",
    terminalFontSize: 13,
    scrollback: 10000,
    cursorStyle: "bar",
    cursorBlink: true,
    terminalBell: true,
    connectionTimeout: 15,
    autoReconnect: true,
    reconnectMode: "limited",
    restorePreviousWorkspace: true,
    confirmMultilinePaste: true,
    bindAddress: "127.0.0.1"
  }
}

function testForwardingProfile(): ForwardingProfile {
  return {
    id: "profile-1",
    hostId: "host-a",
    name: "Web console",
    description: "Console",
    localAddress: "127.0.0.1",
    localPort: 18080,
    remoteAddress: "127.0.0.1",
    remotePort: 8080,
    autoStart: false,
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z"
  }
}

function createWindow(id: number) {
  return {
    isDestroyed: vi.fn(() => false),
    webContents: { id, send: vi.fn() }
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}
