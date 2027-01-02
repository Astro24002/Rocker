import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHostStore } from "../storage/host-store"
import { ConfigImportJournalStore } from "../storage/config-import-journal"
import { SettingsStore } from "../storage/settings-store"
import type { HostProfile } from "../storage/types"
import { ipcChannels } from "../ipc/bridge-contract"
import { createSshTestServer, TEST_PASSWORD, TEST_USERNAME } from "../ssh/test-fixtures/ssh-server"
import type { TerminalSessionEvent } from "../ssh/types"

const native = vi.hoisted(() => ({
  app: {
    setName: vi.fn(),
    getPath: vi.fn<(name: string) => string>(),
    setPath: vi.fn<(name: string, value: string) => void>(),
    getVersion: vi.fn(() => "0.8.1-rc.4"),
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: vi.fn(async () => undefined),
    isReady: vi.fn(() => true),
    on: vi.fn(),
    quit: vi.fn(),
    isPackaged: false
  },
  dialog: { showMessageBox: vi.fn(), showSaveDialog: vi.fn(), showErrorBox: vi.fn() },
  BrowserWindow: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  powerMonitor: { on: vi.fn() },
  screen: { on: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

vi.mock("electron", () => native)

let directory: string
let userData: string

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  native.safeStorage.isEncryptionAvailable.mockReturnValue(false)
  native.BrowserWindow.mockReset()
  directory = await mkdtemp(join(tmpdir(), "rocker-startup-main-"))
  userData = join(directory, "Rocker")
  native.app.getPath.mockImplementation((name) => name === "appData" ? directory : userData)
  native.app.setPath.mockImplementation((_name, value) => { userData = value })
  native.dialog.showMessageBox.mockResolvedValue({ response: 1 })
  native.dialog.showSaveDialog.mockResolvedValue({ canceled: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

function createWindowHarness(id = 21) {
  let destroyed = false
  const events = new EventEmitter()
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    id, send: vi.fn(),
    mainFrame: { processId: 123, routingId: id, frameToken: `frame-${id}`, detached: false, isDestroyed: () => destroyed }
  })
  const window = {
    webContents: contents, on: events.on.bind(events), once: events.once.bind(events),
    isDestroyed: () => destroyed, isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    isMaximized: () => false, maximize: vi.fn(),
    loadFile: vi.fn(async () => { queueMicrotask(() => contents.emit("did-finish-load")) }),
    loadURL: vi.fn(async () => { queueMicrotask(() => contents.emit("did-finish-load")) }),
    close: vi.fn(() => {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
      events.emit("close", event)
      if (event.defaultPrevented) return
      destroyed = true
      events.emit("closed")
    })
  }
  return window
}

function rejectedNativeLoad(): Promise<void> {
  const loading = Promise.reject(new Error("/private/renderer/index.html password=secret"))
  // Electron attaches its own noop handler; emulate that without handling the result for main.
  void loading.catch(() => undefined)
  return loading
}

async function quitMain(): Promise<void> {
  native.dialog.showMessageBox.mockResolvedValue({ response: 1 })
  const beforeQuit = native.app.on.mock.calls.find(([event]) => event === "before-quit")?.[1]
  beforeQuit({ preventDefault: vi.fn() })
  await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())
}

describe("host writes across stores", () => {
  const profile: HostProfile = { id: 'host-a', name: 'A', host: '127.0.0.1', port: 22, username: 'test', authMethod: 'password', favorite: false, notes: '' }
  async function start() {
    vi.stubGlobal('__dirname', directory)
    const window = createWindowHarness()
    native.BrowserWindow.mockImplementation(function () { return window })
    await import('../main')
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    return (name: string, ...args: unknown[]) => native.ipcMain.handle.mock.calls.find(([channel]) => channel === name)![1]({ sender: window.webContents }, ...args)
  }

  it('keeps offline saves available, but rejects new and edited profiles when credential protection is unavailable', async () => {
    const invoke = await start()
    try {
      const credentials = { password: 'fixture' }
      await expect(invoke(ipcChannels.hostsSave, { profile, credentials })).rejects.toThrow()
      expect(await createHostStore(userData).list()).toEqual([])
      await invoke(ipcChannels.hostsSave, { profile })
      await expect(invoke(ipcChannels.hostsSave, { profile: { ...profile, port: 2222 }, credentials })).rejects.toThrow()
      expect(await createHostStore(userData).list()).toMatchObject([{ port: 22 }])
    } finally { await quitMain() }
  })

  it('does not connect after closing during host lookup and allows a fresh PTY with the same id', async () => {
    native.safeStorage.isEncryptionAvailable.mockReturnValue(true)
    const fixture = await createSshTestServer()
    const { HostStore } = await import('../storage/host-store')
    const { TerminalSessionManager } = await import('../ssh/terminal-session-manager')
    const invoke = await start()
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const request = { sessionId, hostId: profile.id, cols: 80, rows: 24 }
    try {
      const saved = { ...profile, port: fixture.port, username: TEST_USERNAME }
      await invoke(ipcChannels.hostsSave, { profile: saved, credentials: { password: TEST_PASSWORD } })
      const open = vi.spyOn(TerminalSessionManager.prototype, 'open')
      let finish!: () => void
      const lookup = vi.spyOn(HostStore.prototype, 'list').mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([saved]) }))
      const opening = invoke(ipcChannels.sessionOpen, request)
      expect(lookup).toHaveBeenCalledOnce()
      await invoke(ipcChannels.sessionClose, sessionId)
      await expect(opening).rejects.toMatchObject({ reason: 'cancelled' })
      finish()
      expect(await invoke(ipcChannels.historyList)).toEqual([])
      expect(open).not.toHaveBeenCalled()
      expect(fixture.connectionCount).toBe(0)
      await expect(invoke(ipcChannels.sessionOpen, request)).resolves.toMatchObject({ state: 'connected' })
      expect(open).toHaveBeenCalledOnce()
      expect(fixture.connectionCount).toBe(1)
      await invoke(ipcChannels.sessionClose, sessionId)
      await vi.waitFor(() => expect(fixture.resourceSnapshot().shells).toBe(0))
    } finally {
      try { await quitMain() } finally { await fixture.close() }
    }
  }, 10000)

  it('rolls back a rejected first-login save and closes only that PTY', async () => {
    native.safeStorage.isEncryptionAvailable.mockReturnValue(true)
    const fixture = await createSshTestServer()
    const { HostStore } = await import('../storage/host-store')
    const { JsonCredentialValueStore } = await import('../storage/credential-store')
    const invoke = await start()
    const hostId = '11111111-1111-4111-8111-111111111111'
    const login = { profile: { ...profile, id: hostId, port: fixture.port, username: TEST_USERNAME }, credentials: { password: TEST_PASSWORD } }
    try {
      vi.spyOn(HostStore.prototype, 'save').mockRejectedValueOnce(new Error('host write failed'))
      await expect(invoke(ipcChannels.sessionOpen, {
        sessionId: '22222222-2222-4222-8222-222222222222', hostId, cols: 80, rows: 24, firstLogin: login
      })).rejects.toThrow('host write failed')
      await vi.waitFor(() => expect(fixture.resourceSnapshot().shells).toBe(0))
      expect(await createHostStore(userData).list()).toEqual([])
      expect(await new JsonCredentialValueStore(join(userData, 'credentials.json')).entries()).toEqual({})
    } finally {
      try { await quitMain() } finally { await fixture.close() }
    }
  }, 10000)

  it('rolls back an unlocked Vault in memory and on disk and refuses deletion while locked', async () => {
    const { HostStore } = await import('../storage/host-store')
    const { CredentialVault } = await import('../storage/credentials')
    const get = vi.spyOn(CredentialVault.prototype, 'prepareHostChange')
    const invoke = await start()
    try {
      await invoke(ipcChannels.credentialVaultEnable, 'fixture-vault')
      await invoke(ipcChannels.hostsSave, { profile, credentials: { password: 'before' } })
      const vault = get.mock.instances[0]
      if (!(vault instanceof CredentialVault)) throw new Error('Missing active credential vault')
      const save = HostStore.prototype.save
      vi.spyOn(HostStore.prototype, 'save').mockImplementationOnce(async function (this: InstanceType<typeof HostStore>, value) {
        await save.call(this, value)
        throw new Error('after host write')
      })
      const failed = invoke(ipcChannels.hostsSave, { profile: { ...profile, port: 2222 }, credentials: { password: 'after' } })
      const concurrent = invoke(ipcChannels.hostsList)
      await expect(failed).rejects.toThrow('after host write')
      await expect(concurrent).resolves.toMatchObject([{ port: 22 }])
      expect(await vault.get(profile.id, 'password')).toBe('before')
      await invoke(ipcChannels.credentialVaultLock)
      await expect(invoke(ipcChannels.hostsRemove, profile.id)).rejects.toThrow('locked')
      expect(await createHostStore(userData).list()).toMatchObject([{ port: 22 }])
      await invoke(ipcChannels.credentialVaultUnlock, 'fixture-vault')
      expect(await vault.get(profile.id, 'password')).toBe('before')
    } finally { await quitMain() }
  })

  it('restores the original host, both credentials and forwarding profiles after partial writes', async () => {
    native.safeStorage.isEncryptionAvailable.mockReturnValue(true)
    const { CredentialVault } = await import('../storage/credentials')
    const { JsonCredentialValueStore } = await import('../storage/credential-store')
    const { ForwardingProfileStore } = await import('../storage/forwarding-profile-store')
    const invoke = await start()
    const rules = () => new ForwardingProfileStore(join(userData, 'forwarding.json'))
    const secrets = () => new JsonCredentialValueStore(join(userData, 'credentials.json')).entries()
    try {
      await invoke(ipcChannels.hostsSave, { profile, credentials: { password: 'one', passphrase: 'two' } })
      const now = new Date().toISOString()
      await rules().save({ id: 'p', hostId: profile.id, name: 'Fixture', description: '', localAddress: '127.0.0.1', localPort: 19001, remoteAddress: '127.0.0.1', remotePort: 9001, autoStart: false, createdAt: now, updatedAt: now })
      const previous = await secrets()
      const original = CredentialVault.prototype.clear
      vi.spyOn(CredentialVault.prototype, 'clear').mockImplementationOnce(original).mockRejectedValueOnce(new Error('second clear failed'))
      await expect(invoke(ipcChannels.hostsRemove, profile.id)).rejects.toThrow('second clear failed')
      expect(await createHostStore(userData).list()).toMatchObject([{ id: profile.id }])
      expect(await rules().list()).toMatchObject([{ id: 'p' }])
      expect(await secrets()).toEqual(previous)
      const { HostStore } = await import('../storage/host-store')
      vi.spyOn(HostStore.prototype, 'remove').mockRejectedValueOnce(new Error('host remove failed'))
      await expect(invoke(ipcChannels.hostsRemove, profile.id)).rejects.toThrow('host remove failed')
      expect(await rules().list()).toMatchObject([{ id: 'p' }])
      expect(await secrets()).toEqual(previous)
      await invoke(ipcChannels.hostsRemove, profile.id)
      expect(await createHostStore(userData).list()).toEqual([])
      expect(await rules().list()).toEqual([])
      expect(await secrets()).toEqual({})
    } finally { await quitMain() }
  })
})

describe("main startup failure", () => {
  it.each(['first', 'saved', 'changed', 'cancelled'])('commits confirmed replacement passwords after PTY only: %s', async scenario => {
    native.safeStorage.isEncryptionAvailable.mockReturnValue(true)
    vi.stubGlobal('__dirname', directory)
    const fixture = await createSshTestServer({advertisePassword:true})
    const window = createWindowHarness()
    native.BrowserWindow.mockImplementation(function () { return window })
    await import('../main')
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    const invoke = (name: string, ...args: unknown[]) => native.ipcMain.handle.mock.calls.find(([channel]) => channel === name)![1]({ sender:window.webContents }, ...args)
    const profile = { id:'11111111-1111-4111-8111-111111111111', name:'Fallback', host:'127.0.0.1', port:fixture.port, username:TEST_USERNAME, authMethod:'privateKey', identityFile:join(directory,'missing'), favorite:false, notes:'' }
    const input = { profile, credentials:{password:'obsolete', passphrase:'fixture'} }
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const prompts: string[] = []
    window.webContents.send.mockImplementation((channel,event) => {
      if (channel !== ipcChannels.authPrompt || !event.question) return
      prompts.push(event.question.purpose)
      void invoke(ipcChannels.authAnswer,event.id,event.question.prompts.length ? [TEST_PASSWORD] : [])
    })
    try {
      const first = scenario === 'first'
      if (!first) await invoke(ipcChannels.hostsSave, input)
      const { CredentialVault } = await import('../storage/credentials')
      const writes = vi.spyOn(CredentialVault.prototype,'set')
      fixture.holdNextShell()
      const pending = invoke(ipcChannels.sessionOpen,{ sessionId, hostId:profile.id, cols:80, rows:24, ...(first?{firstLogin:input}:{}) }).catch(() => null)
      await vi.waitFor(() => expect(fixture.pendingShellCount).toBe(1),{timeout:4000})
      expect(prompts).toEqual(['confirm-password','replace-password'])
      expect(writes).not.toHaveBeenCalled()
      if (scenario === 'changed') await invoke(ipcChannels.hostsSave,{profile:{...profile,name:'Edited'}})
      if (scenario === 'cancelled') await invoke(ipcChannels.sessionClose,sessionId)
      fixture.releaseNextShell()
      const result = await pending
      if (scenario === 'cancelled') expect(result).toBeNull()
      else expect(result).toMatchObject({state:'connected'})
      if (scenario === 'changed' || scenario === 'cancelled') expect(writes).not.toHaveBeenCalled()
      else expect(writes).toHaveBeenCalledWith(profile.id,'password',TEST_PASSWORD)
      if (first) expect(writes).toHaveBeenCalledWith(profile.id,'passphrase','fixture')
    } finally { try { await quitMain() } finally { await fixture.close() } }
  })

  it("persists a direct login only after a real PTY opens, and keeps unsuccessful attempts in history only", async () => {
    native.safeStorage.isEncryptionAvailable.mockReturnValue(true)
    vi.stubGlobal("__dirname", directory)
    const fixture = await createSshTestServer()
    const { CredentialVault } = await import("../storage/credentials")
    const saved = vi.spyOn(CredentialVault.prototype, "set").mockResolvedValue(undefined)
    const window = createWindowHarness()
    native.BrowserWindow.mockImplementation(function () { return window })
    await import("../main")
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    const invoke = (name: string, ...args: unknown[]) => native.ipcMain.handle.mock.calls.find(([channel]) => channel === name)?.[1]({ sender: window.webContents }, ...args)
    const hostId = "11111111-1111-4111-8111-111111111111"
    const sessionId = "22222222-2222-4222-8222-222222222222"
    const profile = { id: hostId, name: "Direct", host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, authMethod: "password", favorite: false, notes: "private notes" }
    const open = (password: string) => invoke(ipcChannels.sessionOpen, { sessionId, hostId, cols: 80, rows: 24, firstLogin: { profile, credentials: { password } } })
    try {
      await expect(open("wrong-password")).rejects.toThrow()
      expect(await invoke(ipcChannels.hostsList)).toEqual([])
      expect(saved).not.toHaveBeenCalled()
      const history = await invoke(ipcChannels.historyList)
      expect(history).toEqual([expect.objectContaining({ hostId, attemptName: "Direct", outcome: "failed", kind: "ssh" })])
      expect(JSON.stringify(history)).not.toMatch(/wrong-password|private notes/)
      fixture.holdNextShell()
      const cancelled = open(TEST_PASSWORD).catch(() => "cancelled")
      await vi.waitFor(() => expect(fixture.pendingShellCount).toBe(1), { timeout: 4000 })
      await invoke(ipcChannels.sessionClose, sessionId)
      fixture.releaseNextShell()
      expect(await cancelled).toBe("cancelled")
      expect(saved).not.toHaveBeenCalled()
      expect(await invoke(ipcChannels.hostsList)).toEqual([])
      fixture.holdNextShell()
      const login = open(TEST_PASSWORD)
      await vi.waitFor(() => expect(fixture.pendingShellCount).toBe(1), { timeout: 4000 })
      expect(saved).not.toHaveBeenCalled()
      expect(await invoke(ipcChannels.hostsList)).toEqual([])
      fixture.releaseNextShell()
      expect(await login).toMatchObject({ state: "connected" })
      expect(saved).toHaveBeenCalledExactlyOnceWith(hostId, "password", TEST_PASSWORD)
      expect(await invoke(ipcChannels.hostsList)).toMatchObject([{ id: hostId, name: "Direct" }])
      expect(fixture.connectionCount).toBe(3)
      expect(fixture.resourceSnapshot().shells).toBe(1)
      native.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
      native.app.on.mock.calls.find(([event]) => event === "before-quit")?.[1]({ preventDefault: vi.fn() })
      await vi.waitFor(() => expect(native.dialog.showMessageBox.mock.calls.at(-1)?.[0].detail).toContain("SSH (1)\nDirect"))
      expect(fixture.resourceSnapshot().shells).toBe(1)
      expect(native.app.quit).not.toHaveBeenCalled()
    } finally {
      try { await quitMain() } finally { await fixture.close() }
    }
  }, 15000)
  it("guards the last workspace before cleanup, cancels safely and coalesces repeated quit requests", async () => {
    if (process.platform === "darwin") return
    vi.stubGlobal("__dirname", directory)
    const window = createWindowHarness()
    native.BrowserWindow.mockImplementation(function () { return window })
    await import("../main")
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    native.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
    window.close()
    window.close()
    await vi.waitFor(() => expect(native.dialog.showMessageBox).toHaveBeenCalledOnce())
    expect(native.dialog.showMessageBox.mock.calls[0][0]).toMatchObject({ message: "Quit Rocker?", detail: "", cancelId: 0, defaultId: 0 })
    expect(native.app.quit).not.toHaveBeenCalled()
    expect(window.isDestroyed()).toBe(false)
    await quitMain()
    expect(native.dialog.showMessageBox).toHaveBeenCalledTimes(2)
  })
  it("waits for a reloaded renderer's own generation before retrying bootstrap", async () => {
    vi.stubGlobal("__dirname", directory)
    const window = createWindowHarness()
    native.BrowserWindow.mockImplementation(function () { return window })
    await import("../main")
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    try {
      window.webContents.emit("did-start-loading")
      window.webContents.mainFrame = { ...window.webContents.mainFrame, frameToken: "reloaded-frame" }
      const retry = native.ipcMain.handle.mock.calls.find(([name]) => name === ipcChannels.bootstrapRetry)?.[1]
      let settled = false
      const loading = Promise.resolve(retry({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ["hosts"])).finally(() => { settled = true })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      window.webContents.emit("did-finish-load")
      expect((await loading).hosts.value).toEqual([])
      expect(native.dialog.showMessageBox).not.toHaveBeenCalled()
    } finally {
      await quitMain()
    }
  })

  it("delivers a duplicate-window launch while its early bootstrap waits for readiness", async () => {
    vi.stubGlobal("__dirname", directory)
    const healthy = createWindowHarness(21)
    const target = createWindowHarness(22)
    let finishLoad!: () => void
    let finished = false
    target.loadFile.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishLoad = () => { if (finished) return; finished = true; target.webContents.emit("did-finish-load"); resolve() }
    }))
    const windows = [healthy, target]
    native.BrowserWindow.mockImplementation(function () { return windows.shift() })
    await import("../main")
    await vi.waitFor(() => expect(healthy.loadFile).toHaveBeenCalledOnce())
    try {
      const handler = (name: string) => native.ipcMain.handle.mock.calls.find(([channel]) => channel === name)?.[1]
      const request = { hostId: "host-a", kind: "sftp", label: "G11 files", path: "/etc" }
      await handler(ipcChannels.sessionDuplicateWindow)({ sender: { id: 21 } }, request)
      const loading = Promise.resolve(handler(ipcChannels.bootstrapLoad)({ sender: target.webContents, senderFrame: target.webContents.mainFrame }))
      expect(target.webContents.send).not.toHaveBeenCalled()
      finishLoad()
      expect((await loading).hosts.value).toEqual([])
      expect(target.webContents.send).toHaveBeenCalledWith(ipcChannels.sessionLaunch, request)
      expect(healthy.close).not.toHaveBeenCalled()
      expect(native.app.quit).not.toHaveBeenCalled()
    } finally {
      finishLoad?.()
      await quitMain()
    }
  })

  it.each(["load", "retry"] as const)("waits for the initial renderer owner before bootstrap %s", async (operation) => {
    vi.stubGlobal("__dirname", directory)
    const window = createWindowHarness()
    let finishLoad!: () => void
    let finished = false
    window.loadFile.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishLoad = () => { if (finished) return; finished = true; window.webContents.emit("did-finish-load"); resolve() }
    }))
    native.BrowserWindow.mockImplementation(function () { return window })
    await import("../main")
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    try {
      const channel = operation === "load" ? ipcChannels.bootstrapLoad : ipcChannels.bootstrapRetry
      const bootstrap = native.ipcMain.handle.mock.calls.find(([name]) => name === channel)?.[1]
      let settled = false
      const loading = Promise.resolve(bootstrap({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ["hosts"])).then(
        value => ({ value, error: undefined }), error => ({ value: undefined, error })
      ).finally(() => { settled = true })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      finishLoad()
      const result = await loading
      expect(result.error).toBeUndefined()
      expect(result.value.hosts.value).toEqual([])
      if (operation === "load") expect(result.value.workspace.value?.sessions ?? []).toEqual([])
      expect(native.dialog.showMessageBox).not.toHaveBeenCalled()
    } finally {
      finishLoad()
      await quitMain()
    }
  })

  it.each(["file", "url"] as const)("retries the configured renderer %s after a failed load", async (source) => {
    vi.stubGlobal("__dirname", directory)
    vi.stubEnv("ELECTRON_RENDERER_URL", source === "url" ? "http://127.0.0.1:5181/" : "")
    const window = createWindowHarness()
    const load = source === "url" ? window.loadURL : window.loadFile
    load.mockImplementationOnce(rejectedNativeLoad)
    native.BrowserWindow.mockImplementation(function () { return window })
    native.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
    await import("../main")
    try {
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      expect(load.mock.calls[1]).toEqual(load.mock.calls[0])
      const bootstrap = native.ipcMain.handle.mock.calls.find(([channel]) => channel === ipcChannels.bootstrapLoad)?.[1]
      expect((await bootstrap({ sender: { id: 21 } })).hosts.value).toEqual([])
      expect(window.close).not.toHaveBeenCalled()
      expect(native.app.quit).not.toHaveBeenCalled()
    } finally {
      await quitMain()
    }
  })

  it("saves renderer failure diagnostics using the existing writer before retrying the same window", async () => {
    vi.stubGlobal("__dirname", directory)
    const window = createWindowHarness()
    window.loadFile.mockImplementationOnce(rejectedNativeLoad)
    const output = join(directory, "renderer-diagnostics.json")
    native.BrowserWindow.mockImplementation(function () { return window })
    native.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 })
    native.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: output })
    await import("../main")
    try {
      await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledTimes(2))
      expect(native.dialog.showSaveDialog.mock.calls[0][0]).toBe(window)
      expect(native.dialog.showMessageBox.mock.calls[1][1].detail).toContain("Diagnostics saved.")
      const content = await readFile(output, "utf8")
      expect(JSON.parse(content).events).toEqual(expect.arrayContaining([expect.objectContaining({ action: "renderer-load-failed", details: { webContentsId: 21 } })]))
      expect(content).not.toMatch(/private|secret/)
      expect(content).not.toContain(directory)
      expect(native.app.quit).not.toHaveBeenCalled()
    } finally {
      await quitMain()
    }
  })

  it("keeps an existing window's actual SSH PTY usable when a new window cannot load", async () => {
    vi.stubGlobal("__dirname", directory)
    const fixture = await createSshTestServer()
    const { CredentialVault } = await import("../storage/credentials")
    vi.spyOn(CredentialVault.prototype, "get").mockResolvedValue(TEST_PASSWORD)
    const { SshConnectionManager } = await import("../ssh/connection-manager")
    const released = vi.spyOn(SshConnectionManager.prototype, "releaseWebContents")
    const healthy = createWindowHarness(21)
    const failed = createWindowHarness(22)
    failed.loadFile.mockImplementationOnce(rejectedNativeLoad)
    const windows = [healthy, failed]
    native.BrowserWindow.mockImplementation(function () { return windows.shift() })
    await createHostStore(userData).save({ id: "host-a", name: "Test", host: "127.0.0.1", port: fixture.port, username: TEST_USERNAME, authMethod: "password", favorite: false, notes: "" })
    let started = false
    try {
      await import("../main")
      await vi.waitFor(() => expect(healthy.loadFile).toHaveBeenCalledOnce())
      started = true
      const handler = (name: string) => native.ipcMain.handle.mock.calls.find(([channel]) => channel === name)?.[1]
      const sessionId = "11111111-1111-4111-8111-111111111111"
      const session = await handler(ipcChannels.sessionOpen)({ sender: { id: 21 } }, { sessionId, hostId: "host-a", cols: 80, rows: 24 })
      expect(session.state).toBe("connected")
      expect(fixture.ptyRequests).toHaveLength(1)

      native.dialog.showMessageBox.mockResolvedValue({ response: 2 })
      await handler(ipcChannels.sessionDuplicateWindow)({ sender: { id: 21 } }, { hostId: "host-a", kind: "ssh" })
      await vi.waitFor(() => expect(failed.close).toHaveBeenCalledOnce())
      await vi.waitFor(() => expect(released).toHaveBeenCalledWith(22))
      await released.mock.results[0].value
      expect(released).not.toHaveBeenCalledWith(21)
      expect(healthy.close).not.toHaveBeenCalled()
      expect(native.app.quit).not.toHaveBeenCalled()
      expect((await handler(ipcChannels.bootstrapLoad)({ sender: { id: 21 } })).hosts.value).toHaveLength(1)

      await handler(ipcChannels.sessionWrite)({ sender: { id: 21 } }, sessionId, session.channelGeneration, "after renderer failure\n")
      await vi.waitFor(() => {
        const output = healthy.webContents.send.mock.calls.map(([, value]) => value as TerminalSessionEvent).filter(event => event.kind === "output").map(event => new TextDecoder().decode(event.packet.bytes)).join("")
        expect(output).toContain("echo: after renderer failure")
      })
      expect(fixture.connectionCount).toBe(1)
      expect(fixture.resourceSnapshot()).toMatchObject({ clients: 1, shells: 1 })
    } finally {
      try { if (started) await quitMain() } finally { await fixture.close() }
    }
  }, 15_000)

  it.each(["en", "zh-CN"] as const)("reports a renderer load failure only for its own window (%s)", async (locale) => {
    await new SettingsStore(join(userData, "settings.json")).update({ locale })
    vi.stubGlobal("__dirname", directory)
    const window = createWindowHarness()
    window.loadFile.mockImplementationOnce(rejectedNativeLoad)
    native.BrowserWindow.mockImplementation(function () { return window })
    native.dialog.showMessageBox.mockResolvedValue({ response: 2 })
    await import("../main")
    try {
      await vi.waitFor(() => expect(native.dialog.showMessageBox).toHaveBeenCalledOnce())
      expect(native.dialog.showMessageBox.mock.calls[0][0]).toBe(window)
      const presentation = native.dialog.showMessageBox.mock.calls[0][1]
      expect(presentation.title).toBe(locale === "en" ? "Workspace could not load" : "\u5de5\u4f5c\u533a\u52a0\u8f7d\u5931\u8d25")
      expect(JSON.stringify(presentation)).not.toMatch(/private|secret/)
      await vi.waitFor(() => expect(window.close).toHaveBeenCalledOnce())
      expect(native.app.quit).not.toHaveBeenCalled()
    } finally {
      await quitMain()
    }
    const log = await readFile(join(userData, "diagnostics.jsonl"), "utf8")
    expect(log).toContain('"action":"renderer-load-failed"')
    expect(log).not.toMatch(/private|secret/)
  })

  it.each(["en", "zh-CN"] as const)("keeps a normal empty-Hosts startup out of the failure flow (%s)", async (locale) => {
    if (locale === "zh-CN") await new SettingsStore(join(userData, "settings.json")).update({ locale })
    vi.stubGlobal("__dirname", directory)
    const contentsListeners = new Map<string, () => void>()
    const window = {
      webContents: {
        setWindowOpenHandler: vi.fn(),
        id: 21, send: vi.fn(), once: vi.fn(),
        on: vi.fn((event: string, listener: () => void) => { contentsListeners.set(event, listener) })
      },
      on: vi.fn(), once: vi.fn(), isDestroyed: () => false, isMinimized: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      isMaximized: () => false, maximize: vi.fn(),
      loadFile: vi.fn(async () => { queueMicrotask(() => contentsListeners.get("did-finish-load")?.()) })
    }
    native.BrowserWindow.mockImplementation(function () { return window })
    await import("../main")
    await vi.waitFor(() => expect(window.loadFile).toHaveBeenCalledOnce())
    const bootstrap = native.ipcMain.handle.mock.calls.find(([channel]) => channel === ipcChannels.bootstrapLoad)?.[1]
    expect(bootstrap).toBeTypeOf("function")
    const snapshot = await bootstrap({ sender: { id: 21 } })
    expect(snapshot).toMatchObject({ hosts: { value: [] }, settings: { value: { locale } } })
    expect(snapshot.workspace.value?.sessions ?? []).toEqual([])
    expect(native.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(native.app.quit).not.toHaveBeenCalled()

    const beforeQuit = native.app.on.mock.calls.find(([event]) => event === "before-quit")?.[1]
    beforeQuit({ preventDefault: vi.fn() })
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())
    const log = await readFile(join(userData, "diagnostics.jsonl"), "utf8")
    expect(log).not.toContain('"action":"startup-failed"')
    expect(log).toContain('"action":"bootstrap-ready"')
    expect(log).toContain('"hostCount":0')
    expect(log).toContain('"sessionCount":0')
    expect(log).not.toContain('"action":"open-requested"')
    expect(log).not.toContain('"category":"connection"')
  })

  it("handles an early data-directory failure without exposing the raw exception or offering export", async () => {
    native.app.getPath.mockImplementation(() => { throw new Error("/private/data password=secret") })
    await import("../main")
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())
    const options = native.dialog.showMessageBox.mock.calls[0][0]
    expect(options).toMatchObject({ buttons: ["Close Rocker"] })
    expect(JSON.stringify(options)).not.toMatch(/private|secret/)
    expect(native.dialog.showSaveDialog).not.toHaveBeenCalled()
    expect(native.BrowserWindow).not.toHaveBeenCalled()
  })

  it("reports readiness rejection through the pre-ready native error fallback", async () => {
    native.app.whenReady.mockRejectedValueOnce(new Error("private readiness error"))
    native.app.isReady.mockReturnValueOnce(false)
    await import("../main")
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())
    expect(native.dialog.showErrorBox).toHaveBeenCalledOnce()
    expect(JSON.stringify(native.dialog.showErrorBox.mock.calls)).not.toContain("private readiness error")
    expect(native.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it("records a window-initialization failure after service setup", async () => {
    const { WorkspaceWindowManager } = await import("../windows/workspace-window-manager")
    vi.spyOn(WorkspaceWindowManager.prototype, "restoreWindows").mockRejectedValueOnce(new Error("/private/window detail"))
    await import("../main")
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())
    const log = await readFile(join(userData, "diagnostics.jsonl"), "utf8")
    expect(log).toContain('"state":"windows"')
    expect(log).not.toContain("/private/window")
    expect(native.dialog.showMessageBox).toHaveBeenCalledOnce()
  })

  it("exports sanitized startup diagnostics without bootstrap or credential access", async () => {
    await new SettingsStore(join(userData, "settings.json")).update({ locale: "zh-CN", terminalFont: "/private/font.ttf" })
    await mkdir(join(userData, "config-import.json"))
    const output = join(directory, "diagnostic-export.json")
    native.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
    native.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: output })
    await import("../main")
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())

    const serialized = await readFile(output, "utf8")
    const exported = JSON.parse(serialized)
    expect(exported).toMatchObject({ schemaVersion: 1, appVersion: "0.8.1-rc.4", settings: { locale: "zh-CN" } })
    expect(exported.events).toEqual(expect.arrayContaining([expect.objectContaining({ action: "startup-failed", state: "import-recovery" })]))
    expect(serialized).not.toContain(directory)
    expect(serialized).not.toContain("/private/font.ttf")
    expect(native.dialog.showMessageBox.mock.calls[1][0].detail).toContain("\u8bca\u65ad\u4fe1\u606f\u5df2\u4fdd\u5b58")
    expect(native.BrowserWindow).not.toHaveBeenCalled()
    expect(native.ipcMain.handle).not.toHaveBeenCalled()
  })

  it("does not repair or quarantine unrelated Settings while reporting a fatal import error", async () => {
    await new SettingsStore(join(userData, "settings.json")).update({ locale: "zh-CN" })
    const invalidSettings = '{"private":"unclosed'
    await writeFile(join(userData, "settings.json"), invalidSettings)
    await mkdir(join(userData, "config-import.json"))

    await import("../main")
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())

    expect(native.dialog.showMessageBox.mock.calls[0][0]).toMatchObject({ title: "Rocker could not start" })
    expect(await readFile(join(userData, "settings.json"), "utf8")).toBe(invalidSettings)
    expect((await stat(join(userData, "config-import.json"))).isDirectory()).toBe(true)
  })

  it.each(["en", "zh-CN"] as const)("reports an interrupted import conflict before quitting and retains its data (%s)", async (locale) => {
    const hosts = createHostStore(userData)
    const imported: HostProfile = {
      id: "host-a", name: "Imported", host: "private.example.test", port: 22,
      username: "private-user", authMethod: "privateKey", identityFile: "/private/keys/id_ed25519",
      favorite: false, notes: "private-note"
    }
    await hosts.save({ ...imported, name: "Changed after import" })
    await new SettingsStore(join(userData, "settings.json")).update({ locale })
    const journal = new ConfigImportJournalStore(join(userData, "config-import.json"))
    await journal.begin({
      version: 1, state: "pending", hostKeys: [],
      hosts: [{ kind: "restore-replaced", expected: imported, restore: { ...imported, name: "Before import" } }]
    })
    const beforeHosts = await readFile(join(userData, "rocker.json"), "utf8")
    const beforeJournal = await readFile(join(userData, "config-import.json"), "utf8")

    await import("../main")
    await vi.waitFor(() => expect(native.app.quit).toHaveBeenCalledOnce())

    expect(native.dialog.showMessageBox).toHaveBeenCalledOnce()
    expect(native.dialog.showMessageBox.mock.calls[0][0]).toMatchObject({
      type: "error", title: locale === "en" ? "Rocker could not start" : "Rocker \u65e0\u6cd5\u542f\u52a8"
    })
    const diagnostic = await readFile(join(userData, "diagnostics.jsonl"), "utf8")
    expect(diagnostic).toContain('"action":"startup-failed"')
    expect(diagnostic).toContain('"state":"import-recovery"')
    for (const secret of ["private.example.test", "private-user", "/private/keys", "private-note", directory]) {
      expect(diagnostic).not.toContain(secret)
      expect(JSON.stringify(native.dialog.showMessageBox.mock.calls)).not.toContain(secret)
    }
    expect(await readFile(join(userData, "rocker.json"), "utf8")).toBe(beforeHosts)
    expect(await readFile(join(userData, "config-import.json"), "utf8")).toBe(beforeJournal)
    expect(native.BrowserWindow).not.toHaveBeenCalled()
    expect(native.ipcMain.handle).not.toHaveBeenCalled()
  })
})
