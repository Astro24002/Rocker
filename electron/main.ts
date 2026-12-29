import { app, BrowserWindow, dialog, powerMonitor, screen } from "electron"
import { join } from "node:path"
import { DiagnosticLogger } from "./diagnostics/diagnostic-logger"
import { bootstrapPrimaryInstance } from "./application/single-instance"
import { prepareStartupWorkspace } from "./application/startup-workspace"
import { readStartupSettings, reportStartupFailure, type StartupFailureContext } from "./application/startup-failure"
import { diagnosticFileName, writeDiagnosticExport } from "./diagnostics/diagnostic-export"
import { releaseResources, type CleanupFailureReason } from "./application/release-resources"
import { finishShutdown } from "./application/shutdown"
import { quitConfirmation } from "./application/quit-confirmation"
import { registerIpcHandlers, type IpcDependencies } from "./ipc/register"
import { ipcChannels } from "./ipc/bridge-contract"
import { AuthPrompts } from "./ssh/auth-prompts"
import { ForwardingManager, type ForwardingEvent } from "./ports/forwarding-manager"
import { PortService } from "./ports/port-service"
import { CredentialVault } from "./storage/credentials"
import { HostMutationJournal } from "./storage/host-mutation-journal"
import { JsonCredentialValueStore, JsonVaultStore } from "./storage/credential-store"
import { ConfigBundleService, credentialsForHosts, hostKeysForHosts } from "./storage/config-bundle"
import { ConfigImportJournalStore } from "./storage/config-import-journal"
import { HistoryStore } from "./storage/history-store"
import { SessionHistoryRecorder } from "./ssh/session-history-recorder"
import { ForwardingProfileStore } from "./storage/forwarding-profile-store"
import { createHostStore } from "./storage/host-store"
import { createSafeStorageCipher } from "./storage/safe-storage"
import { defaultSettings, SettingsStore } from "./storage/settings-store"
import { SerializedOperationQueue } from "./storage/operation-queue"
import { StorageBlockedError, type StorageDiagnosticEvent, type StorageDiagnosticSink } from "./storage/storage-result"
import type { AppSettings } from "./storage/types"
import { productUserDataDirectory } from "./storage/user-data-directory"
import { WorkspaceSnapshotStore } from "./storage/workspace-store"
import { SshConnectionManager, type ConnectionEvent, type HostKeyPromptRequest } from "./ssh/connection-manager"
import { createConnectionResolver } from "./ssh/connection-resolver"
import { JsonHostKeyStore } from "./ssh/host-key-store"
import { TerminalSessionManager } from "./ssh/terminal-session-manager"
import type { OwnedTerminalSessionEvent } from "./ssh/types"
import { SftpManager } from "./sftp/sftp-manager"
import {
  WorkspaceWindowManager,
  type WindowLifecycleEvent,
  type WorkspaceWindowOptions
} from "./windows/workspace-window-manager"
import { WorkAreaMaximizer } from "./windows/work-area-maximizer"
import { loadWindowRenderer } from "./windows/renderer-loader"

interface ApplicationRuntime {
  hosts: ReturnType<typeof createHostStore>
  settings: SettingsStore
  connections: SshConnectionManager
  sessions: TerminalSessionManager
  forwarding: ForwardingManager
  sftp: SftpManager
  snapshots: WorkspaceSnapshotStore
  windows: WorkspaceWindowManager
  diagnostics: DiagnosticLogger
  forwardingProfiles: ForwardingProfileStore
  history: SessionHistoryRecorder
  ports: PortService
}

let runtime: ApplicationRuntime | undefined
let quitApproved = false
let quitPrompt: Promise<void> | undefined
let pendingFocus = false
const startupFailureContext: StartupFailureContext = { phase: "data-directory" }
const windowMaximizer = process.platform === "win32"
  ? new WorkAreaMaximizer({
      getAllDisplays: () => screen.getAllDisplays(),
      getDisplayMatching: bounds => screen.getDisplayMatching(bounds),
      getDisplayNearestPoint: point => screen.getDisplayNearestPoint(point),
      getCursorScreenPoint: () => screen.getCursorScreenPoint()
    })
  : undefined

app.setName("Rocker")

function createNativeWindow(options: WorkspaceWindowOptions, diagnostics: DiagnosticLogger): BrowserWindow {
  const settingsPage = options.settingsPage
  const window = new BrowserWindow({
    minWidth: settingsPage ? 660 : 1040,
    minHeight: settingsPage ? 480 : 680,
    width: settingsPage ? 900 : options.width ?? 1440,
    height: settingsPage ? 720 : options.height ?? 900,
    skipTaskbar: false,
    ...(options.x === undefined ? {} : { x: options.x }),
    ...(options.y === undefined ? {} : { y: options.y }),
    backgroundColor: "#0A0E0C",
    frame: false,
    titleBarStyle: "hidden",
    webPreferences: {
      additionalArguments: settingsPage ? [`--rocker-settings=${settingsPage}`] : [],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, "../preload/index.cjs")
    }
  })
  window.webContents.on("preload-error", () => {
    diagnostics.record({ category: "window", action: "preload-error", reason: "configuration", details: { webContentsId: window.webContents.id } })
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  let loadFailed = false
  window.on("close", event => {
    if (!runtime || quitApproved || loadFailed || settingsPage) return
    // The last window otherwise releases its resources before Electron emits before-quit.
    if (quitPrompt || (process.platform !== "darwin" && runtime.windows.isLastWorkspace(window.webContents.id))) {
      event.preventDefault()
      requestQuit(runtime)
    }
  })
  windowMaximizer?.track(window)
  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  void loadWindowRenderer({
    webContentsId: window.webContents.id,
    load: () => rendererUrl ? window.loadURL(rendererUrl) : window.loadFile(join(__dirname, "../renderer/index.html")),
    isDestroyed: () => window.isDestroyed(), close: () => { loadFailed = true; window.close() },
    readSettings: () => readStartupSettings(join(app.getPath("userData"), "settings.json")),
    record: (event) => diagnostics.record(event),
    showFailure: async (presentation) => {
      const result = await dialog.showMessageBox(window, {
        type: "error", title: presentation.title, message: presentation.message, detail: presentation.detail,
        buttons: [presentation.reloadLabel, presentation.saveLabel, presentation.closeLabel],
        defaultId: 0, cancelId: 2, noLink: true
      })
      return result.response === 0 ? "reload" : result.response === 1 ? "save" : "close"
    },
    chooseExport: async (presentation) => {
      const result = await dialog.showSaveDialog(window, {
        title: presentation.saveLabel, defaultPath: diagnosticFileName(),
        filters: [{ name: "JSON files", extensions: ["json"] }]
      })
      return result.canceled ? undefined : result.filePath
    },
    exportDiagnostics: (path, settings) => writeDiagnosticExport(path, {
      logger: diagnostics, settings, appVersion: app.getVersion(), platform: process.platform, arch: process.arch,
      buildChannel: app.isPackaged ? "release" : "development", runtimeMode: app.isPackaged ? "packaged" : "development"
    }),
    warn: (code) => { process.stderr.write(`Rocker renderer loading: ${code}.\n`) }
  })
  return window
}

async function startApplication(): Promise<void> {
  const appDataPath = app.getPath("appData")
  app.setPath("userData", productUserDataDirectory(appDataPath))
  const resolvedUserDataPath = app.getPath("userData")
  const diagnostics = new DiagnosticLogger(resolvedUserDataPath)
  startupFailureContext.diagnostics = diagnostics
  const onStorageDiagnostic: StorageDiagnosticSink = (event) => recordStorageDiagnostic(diagnostics, event)
  const hostChanges = new HostMutationJournal(resolvedUserDataPath)
  await hostChanges.recover()
  const mutations = new SerializedOperationQueue(() => hostChanges.assertReady())
  const hosts = createHostStore(resolvedUserDataPath, onStorageDiagnostic)
  const forwardingProfiles = new ForwardingProfileStore(join(resolvedUserDataPath, "forwarding.json"), onStorageDiagnostic)
  const historyStore = new HistoryStore(join(resolvedUserDataPath, "history.json"), onStorageDiagnostic)
  const credentials = new CredentialVault(
    new JsonCredentialValueStore(join(resolvedUserDataPath, "credentials.json"), onStorageDiagnostic),
    createSafeStorageCipher(),
    new JsonVaultStore(join(resolvedUserDataPath, "vault.json"), onStorageDiagnostic)
  )
  const settings = new SettingsStore(join(resolvedUserDataPath, "settings.json"), onStorageDiagnostic)
  startupFailureContext.readSettings = () => readStartupSettings(join(resolvedUserDataPath, "settings.json"))
  const hostKeys = new JsonHostKeyStore(join(resolvedUserDataPath, "host-keys.json"), onStorageDiagnostic)
  const importJournal = new ConfigImportJournalStore(join(resolvedUserDataPath, "config-import.json"), onStorageDiagnostic)
  startupFailureContext.phase = "import-recovery"
  await importJournal.recover({
    listHosts: () => hosts.list(),
    saveHost: (profile) => hosts.save(profile),
    removeHost: (id) => hosts.remove(id),
    getSettings: () => settings.get(),
    updateSettings: (nextSettings) => settings.update(nextSettings).then(() => undefined),
    getHostKey: (host, port) => hostKeys.get(host, port),
    replaceHostKey: (host, port, expected, replacement) => hostKeys.replace(host, port, expected, replacement),
    removeHostKey: (host, port, expected) => hostKeys.remove(host, port, expected),
    listForwardingProfiles: () => forwardingProfiles.list(),
    replaceForwardingProfiles: (profiles) => forwardingProfiles.replace(profiles)
  })
  startupFailureContext.phase = "services"
  const initialSettingsResult = await loadInitialSettings(settings, (error) => {
    recordUnexpectedStorageFailure(diagnostics, "settings", "startup-load", error)
  })
  const initialSettings = initialSettingsResult.status === "blocked" ? defaultSettings : initialSettingsResult.value
  const snapshots = new WorkspaceSnapshotStore(join(resolvedUserDataPath, "workspace.json"), undefined, onStorageDiagnostic)
  const initialWorkspaceResult = await prepareStartupWorkspace(snapshots, (phase, error) => {
    recordUnexpectedStorageFailure(diagnostics, "workspace", phase, error)
  }, (count) => {
    diagnostics.record({ category: "system", action: "startup-sessions-discarded", details: { count } })
  })
  let windows: WorkspaceWindowManager
  const authPrompts = new AuthPrompts((owner, event) => windows.sendToOwner(owner, ipcChannels.authPrompt, event))
  const history = new SessionHistoryRecorder(historyStore, {
    onError: (error) => recordUnexpectedStorageFailure(diagnostics, "history", "session-recorder", error)
  })
  const resolveConnection = createConnectionResolver({ hosts, credentials, settings, hostKeys, serialize: read => mutations.run(read) })
  const connections = new SshConnectionManager({
    onLifecycle: (id, hostId, state) => history.recordConnection(id, hostId, state),
    promptForAuth: authPrompts.ask,
    // Resolve a consistent host/credential pair; never queue the SSH handshake or prompts.
    resolve: request => mutations.run(() => resolveConnection(request)),
    hostKeys,
    maxRetryAttempts: retryLimit(initialSettings),
    promptForHostKey: async (request) => promptForHostKey(windows, request),
    onEvent: (event) => recordConnectionDiagnostic(diagnostics, event)
  })
  const sessions = new TerminalSessionManager({
    readPreferences: () => settings.get(),
    connections,
    async savePassword(owner, { profile, previous, password }, current) {
      const assertActive = () => {
        if (!windows.windowForOwner(owner) || !current()) throw new Error('Login no longer active')
      }
      try {
        await mutations.run(async () => {
          assertActive()
          const host = (await hosts.list()).find(h => h.id === profile.id)
          if (JSON.stringify(host) !== JSON.stringify(profile) || await credentials.get(profile.id, 'password') !== previous) {
            throw new Error('Host or credential changed')
          }
          const protection = await credentials.prepareHostChange(profile.id, true)
          try {
            await hostChanges.run([protection.file], async () => {
              assertActive()
              await credentials.set(profile.id, 'password', password)
              assertActive()
            })
          } catch (error) { protection.rollback(); throw error }
        })
      } catch {
        const window = windows.windowForOwner(owner)
        if (window && current()) void dialog.showMessageBox(window as unknown as BrowserWindow, {
          type: 'warning', message: 'Signed in, but the new password could not be saved.'
        }).catch(() => undefined)
      }
    },
    onEvent: (event) => recordSessionDiagnostic(diagnostics, event)
  })
  try {
    await history.recoverInterrupted()
  } catch (error) {
    recordUnexpectedStorageFailure(diagnostics, "history", "startup-recovery", error)
  }
  sessions.onEvent(({ owner, event }) => {
    if (event.kind === "state") history.recordSessionEvent({ owner, event }, sessions.hostIdForSession(event.sessionId), sessions.firstLoginName(event.sessionId))
  })
  const forwarding = new ForwardingManager(connections, {
    onEvent: (event) => recordForwardingDiagnostic(diagnostics, event)
  })
  forwarding.onEvent(({ kind, forwardingId, profileId, hostId }) => {
    if ((kind !== "started" && kind !== "resumed") || !profileId || !hostId || !forwardingId) return
    if (forwarding.get(forwardingId)?.status !== "forwarding") return
    const at = new Date().toISOString()
    void mutations.run(() => forwardingProfiles.recordForwarded(profileId, hostId, at))
      .catch(error => recordUnexpectedStorageFailure(diagnostics, "forwarding", "record-forwarded", error))
  })
  const sftp = new SftpManager(connections, (lease, hostId, open) => history.recordWorkspace("sftp", lease.id, lease.connectionId, hostId, open))
  const configuration = new ConfigBundleService({
    listHosts: () => hosts.list(),
    saveHost: (profile) => hosts.save(profile),
    removeHost: (id) => hosts.remove(id),
    getSettings: () => settings.get(),
    updateSettings: async (nextSettings) => {
      const applied = await settings.update(nextSettings)
      connections.updateRetryPolicy(applied)
    },
    getHostKey: (host, port) => hostKeys.get(host, port),
    trustHostKey: (host, port, fingerprint) => hostKeys.trust(host, port, fingerprint),
    replaceHostKey: (host, port, expected, replacement) => hostKeys.replace(host, port, expected, replacement),
    removeHostKey: (host, port, expected) => hostKeys.remove(host, port, expected),
    listForwardingProfiles: () => forwardingProfiles.list(),
    replaceForwardingProfiles: (profiles) => forwardingProfiles.replace(profiles),
    assertCredentialsWritable: () => credentials.assertWritable(),
    importCredentials: (values) => credentials.importValues(values),
    journal: importJournal
  })
  const ports = new PortService(connections, (lease, hostId, open) => history.recordWorkspace("pf", lease.id, lease.connectionId, hostId, open))
  windows = new WorkspaceWindowManager({
    snapshots,
    createWindow: (options) => createNativeWindow(options ?? {}, diagnostics),
    windowPlacement: windowMaximizer && {
      maximize: (window) => windowMaximizer.maximize(window as BrowserWindow),
      isMaximized: (window) => windowMaximizer.isMaximized(window as BrowserWindow),
      boundsToSave: (window) => windowMaximizer.boundsToSave(window as BrowserWindow)
    },
    preserveLastWindowWorkspace: process.platform !== "darwin",
    workspacePersistenceBlocked: initialWorkspaceResult.status === "blocked",
    onWindowClosed: async (ownerWebContentsId) => {
      await releaseWebContentsResources({ ports, sftp, forwarding, sessions, connections }, ownerWebContentsId, diagnostics)
    },
    onRendererReleased: async (owner) => {
      await releaseResources([
        { name: "ports", release: () => ports.releaseOwner(owner) },
        { name: "sftp", release: () => sftp.releaseOwner(owner) },
        { name: "forwarding", release: () => forwarding.releaseOwner(owner) },
        { name: "sessions", release: () => sessions.releaseOwner(owner) },
        { name: "connections", release: () => connections.releaseOwner(owner) }
      ], (service, reason) => recordCleanupFailure(diagnostics, "renderer", service, reason, { connections, sessions, forwarding, sftp }))
    },
    onLifecycle: (event) => recordWindowDiagnostic(diagnostics, event)
  })
  const dependencies: IpcDependencies = {
    authPrompts,
    hostChanges,
    hosts,
    credentials,
    hostKeys,
    sessions,
    connections,
    ports,
    forwarding,
    sftp,
    forwardingProfiles,
    history,
    settings,
    diagnostics,
    mutations,
    configuration,
    createConfigurationExportSnapshot: (includeCredentials) => mutations.run(async () => {
      const [profiles, currentSettings, forwardingProfilesSnapshot] = await Promise.all([hosts.list(), settings.get(), forwardingProfiles.list()])
      if (!includeCredentials) {
        return { hosts: profiles, settings: currentSettings, profiles: forwardingProfilesSnapshot }
      }
      const [hostKeyEntries, credentialValues] = await Promise.all([
        hostKeys.entries(),
        credentials.exportValues()
      ])
      return {
        hosts: profiles,
        settings: currentSettings,
        profiles: forwardingProfilesSnapshot,
        hostKeys: hostKeysForHosts(profiles, hostKeyEntries),
        credentials: credentialsForHosts(profiles, credentialValues)
      }
    }),
    diagnosticsAppVersion: app.getVersion(),
    diagnosticsBuildChannel: app.isPackaged ? "release" : "development",
    diagnosticsRuntimeMode: app.isPackaged ? "packaged" : "development",
    windows,
    windowMaximizer
  }
  if (windowMaximizer) {
    screen.on("display-metrics-changed", (_event, _display, metrics) => {
      if (metrics.includes("workArea") || metrics.includes("bounds") || metrics.includes("scaleFactor")) windowMaximizer.refreshWorkAreas()
    })
    screen.on("display-removed", () => windowMaximizer.refreshWorkAreas())
  }
  dependencies.createDuplicateWindow = async (request) => {
    const target = windows.createNew()
    target.webContents.once("did-finish-load", () => {
      const owner = windows.currentOwnerForWebContents(target.webContents.id)
      if (owner) windows.sendToOwner(owner, ipcChannels.sessionLaunch, request)
    })
  }
  registerIpcHandlers(dependencies)

  startupFailureContext.phase = "windows"
  const restored = initialSettings.restorePreviousWorkspace && initialWorkspaceResult.status !== "blocked"
    ? await windows.restoreWindows()
    : []
  if (restored.length === 0) windows.createNew()
  powerMonitor.on("resume", () => sessions.retryAfterResume())
  app.on("activate", () => {
    if (windows.ownerWebContentsIds().length === 0) windows.createNew()
  })
  runtime = { hosts, settings, connections, sessions, forwarding, sftp, snapshots, windows, diagnostics, forwardingProfiles, history, ports }
  if (pendingFocus) {
    pendingFocus = false
    windows.focusMostRecentOrCreate()
  }
}

async function loadInitialSettings(
  settings: SettingsStore,
  onFailure?: (error: unknown) => void
): Promise<Awaited<ReturnType<SettingsStore["loadWithStatus"]>>> {
  try {
    return await settings.loadWithStatus()
  } catch (error) {
    onFailure?.(error)
    return {
      status: "blocked",
      issue: {
        store: "settings",
        reason: "unavailable",
        message: "Stored data is unavailable."
      }
    }
  }
}

function retryLimit(settings: AppSettings): number {
  if (!settings.autoReconnect) return 0
  return settings.reconnectMode === "continuous" ? Number.POSITIVE_INFINITY : 8
}

async function promptForHostKey(windows: WorkspaceWindowManager, request: HostKeyPromptRequest): Promise<boolean> {
  const target = windows.windowForOwner(request.owner)
  if (!target || target.isDestroyed()) return false
  const changed = request.inspection.status === "changed"
  const detail = request.inspection.status === "changed"
    ? `Expected SHA256:${request.inspection.storedFingerprint}\nReceived SHA256:${request.inspection.receivedFingerprint}`
    : `SHA256:${request.inspection.fingerprint}`
  const result = await dialog.showMessageBox(target as unknown as BrowserWindow, {
    type: "warning",
    title: changed ? "Host Key Changed" : "Unknown Host Key",
    message: changed
      ? `The host key for ${request.host}:${request.port} changed.`
      : `Trust the host key for ${request.host}:${request.port}?`,
    detail,
    buttons: ["Cancel", changed ? "Replace and Trust" : "Trust"],
    defaultId: 0,
    cancelId: 0
  })
  return result.response === 1
}

async function shutdownApplication(applicationRuntime: ApplicationRuntime): Promise<void> {
  applicationRuntime.windows.beginQuit()
  applicationRuntime.windows.flushWindowBounds()
  await finishShutdown({
    flushWorkspace: () => applicationRuntime.snapshots.flush(),
    discardSessions: () => applicationRuntime.snapshots.discardSessionRecords(),
    flushForwardingProfiles: () => applicationRuntime.forwardingProfiles.flush(),
    releaseWindows: async () => {
      await Promise.all(applicationRuntime.windows.ownerWebContentsIds().map((ownerWebContentsId) =>
        releaseWebContentsResources(applicationRuntime, ownerWebContentsId, applicationRuntime.diagnostics)
      ))
    },
    flushHistory: () => applicationRuntime.history.flush(),
    closeDiagnostics: () => applicationRuntime.diagnostics.close()
  }, (phase, reason) => {
    if (phase === "diagnostics-close") {
      console.warn("Rocker diagnostics could not be closed during shutdown.")
      return
    }
    applicationRuntime.diagnostics.record({
      category: "system",
      action: "shutdown-step-failed",
      reason: reason === "timeout" ? "timeout" : "unknown",
      details: { phase }
    })
  })
}

async function releaseWebContentsResources(
  resources: Pick<ApplicationRuntime, "ports" | "sftp" | "forwarding" | "sessions" | "connections">,
  webContentsId: number,
  diagnostics: DiagnosticLogger
): Promise<void> {
  await releaseResources([
    { name: "ports", release: () => resources.ports.releaseWebContents(webContentsId) },
    { name: "sftp", release: () => resources.sftp.releaseWebContents(webContentsId) },
    { name: "forwarding", release: () => resources.forwarding.releaseWebContents(webContentsId) },
    { name: "sessions", release: () => resources.sessions.releaseWebContents(webContentsId) },
    { name: "connections", release: () => resources.connections.releaseWebContents(webContentsId) }
  ], (service, reason) => recordCleanupFailure(diagnostics, "window", service, reason, resources))
}

function recordCleanupFailure(
  logger: DiagnosticLogger,
  scope: string,
  service: string,
  reason: CleanupFailureReason,
  resources: Pick<ApplicationRuntime, "connections" | "sessions" | "forwarding" | "sftp">
): void {
  const connection = resources.connections.resourceSnapshot()
  const terminal = resources.sessions.resourceSnapshot()
  const forwarding = resources.forwarding.resourceSnapshot()
  const sftp = resources.sftp.resourceSnapshot()
  logger.record({
    category: "system",
    action: "resource-cleanup-failed",
    reason: reason === "timeout" ? "timeout" : "unknown",
    details: {
      scope, service, countsAreGlobal: true,
      connections: connection.connections, leases: connection.leases,
      terminalSessions: terminal.sessions, forwards: forwarding.forwards, listeners: forwarding.listeners,
      sftpWorkspaces: sftp.workspaces, sftpTransfers: sftp.transfers, sftpActiveTransfers: sftp.activeTransfers
    }
  })
}

function recordConnectionDiagnostic(logger: DiagnosticLogger, event: ConnectionEvent): void {
  logger.record({
    category: "connection",
    action: event.kind,
    connectionId: event.connectionId,
    reason: "reason" in event ? event.reason : undefined,
    attempt: "attempt" in event ? event.attempt : undefined,
    details: "transportGeneration" in event
      ? { transportGeneration: event.transportGeneration }
      : "nextRetryAt" in event
        ? { nextRetryAt: event.nextRetryAt }
        : undefined
  })
}

function recordSessionDiagnostic(logger: DiagnosticLogger, ownedEvent: OwnedTerminalSessionEvent): void {
  const event = ownedEvent.event
  if (event.kind !== "state") return
  logger.record({
    category: "session",
    action: "state",
    state: event.state,
    sessionId: event.sessionId,
    connectionId: event.connectionId,
    reason: event.reason,
    attempt: event.attempt,
    details: event.notice
      ? { notice: event.notice }
      : event.nextRetryAt
        ? { nextRetryAt: event.nextRetryAt }
        : undefined
  })
}

function recordForwardingDiagnostic(logger: DiagnosticLogger, event: ForwardingEvent): void {
  logger.record({
    category: "forwarding",
    action: event.kind,
    connectionId: event.connectionId,
    reason: event.reason
  })
}

function recordWindowDiagnostic(logger: DiagnosticLogger, event: WindowLifecycleEvent): void {
  if (event.kind === "window-closed") {
    logger.record({ category: "window", action: event.kind, details: { webContentsId: event.webContentsId } })
    return
  }
  logger.record({
    category: "window",
    action: event.kind,
    details: {
      webContentsId: event.owner.webContentsId,
      rendererGeneration: event.owner.rendererGeneration
    }
  })
}

function recordStorageDiagnostic(logger: DiagnosticLogger, event: StorageDiagnosticEvent): void {
  logger.record({
    category: "storage",
    action: event.action,
    reason: event.reason,
    details: {
      store: event.store,
      phase: event.phase,
      ...(event.code ? { code: event.code } : {})
    }
  })
}

function recordUnexpectedStorageFailure(
  logger: DiagnosticLogger,
  store: StorageDiagnosticEvent["store"],
  phase: string,
  error: unknown
): void {
  const issue = error instanceof StorageBlockedError ? error.issue : undefined
  const code = storageErrorCode(error)
  const action = issue?.reason === "recovery-failed" ? "recovery-failed" : "read-failed"
  recordStorageDiagnostic(logger, {
    store: issue?.store ?? store,
    action,
    phase,
    reason: issue?.reason ?? "unavailable",
    ...(code ? { code } : {})
  })
}

function storageErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}

bootstrapPrimaryInstance(app, {
  start: startApplication,
  focusExisting: () => {
    if (!runtime) {
      pendingFocus = true
      return
    }
    runtime.windows.focusMostRecentOrCreate()
  },
  onStartError: (error) => {
    void reportStartupFailure(startupFailureContext, error, {
      showFailure: async (presentation) => {
        if (!app.isReady()) {
          dialog.showErrorBox(presentation.title, `${presentation.message}\n\n${presentation.detail}`)
          return "close"
        }
        const result = await dialog.showMessageBox({
          type: "error", title: presentation.title, message: presentation.message, detail: presentation.detail,
          buttons: presentation.canExport ? [presentation.saveLabel, presentation.closeLabel] : [presentation.closeLabel],
          defaultId: 0, cancelId: presentation.canExport ? 1 : 0, noLink: true
        })
        return presentation.canExport && result.response === 0 ? "save" : "close"
      },
      chooseExport: async (presentation) => {
        const result = await dialog.showSaveDialog({
          title: presentation.saveLabel, defaultPath: diagnosticFileName(),
          filters: [{ name: "JSON files", extensions: ["json"] }]
        })
        return result.canceled ? undefined : result.filePath
      },
      exportDiagnostics: async (path, settings) => {
        if (!startupFailureContext.diagnostics) throw new Error("Startup diagnostics are unavailable")
        await writeDiagnosticExport(path, {
          logger: startupFailureContext.diagnostics, settings,
          appVersion: app.getVersion(), platform: process.platform, arch: process.arch,
          buildChannel: app.isPackaged ? "release" : "development",
          runtimeMode: app.isPackaged ? "packaged" : "development"
        })
      },
      warn: (code) => { process.stderr.write(`Rocker startup reporting: ${code}.\n`) },
      quit: () => app.quit()
    })
  }
})

function requestQuit(current: ApplicationRuntime): void {
  if (quitPrompt || quitApproved) return
  quitPrompt = confirmQuit(current).catch(() => undefined).finally(() => { quitPrompt = undefined })
}

async function confirmQuit(current: ApplicationRuntime): Promise<void> {
  const [hosts, settings] = await Promise.all([current.hosts.list().catch(() => []), current.settings.get().catch(() => defaultSettings)])
  const options = quitConfirmation(settings.locale === "zh-CN", {
    hosts, terminals: current.sessions.activeSessions(), forwards: current.forwarding.list(), transfers: current.sftp.activeTransfers()
  })
  const result = await dialog.showMessageBox(options)
  if (result.response !== 1) return
  await exitApplication(current)
}

async function exitApplication(current: ApplicationRuntime): Promise<void> {
  try {
    await shutdownApplication(current)
  } finally {
    quitApproved = true
    app.quit()
  }
}

app.on("before-quit", (event) => {
  if (quitApproved || !runtime) return
  event.preventDefault()
  requestQuit(runtime)
})

app.on("window-all-closed", () => {
  if (process.platform === "darwin" || quitApproved || quitPrompt) return
  // The ordinary last-window close was intercepted while it was still cancellable.
  // A failed renderer already had its own explicit Close dialog.
  if (runtime) quitPrompt = exitApplication(runtime)
  else app.quit()
})
