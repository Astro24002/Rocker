import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ExternalLink, Network, Pencil, X } from "lucide-react"
import { RecoveryBanner } from "../components/RecoveryBanner"
import { Sidebar } from "../components/Sidebar"
import { WorkspaceResizeHandle } from "../components/WorkspaceResizeHandle"
import { WindowChrome } from "../components/WindowChrome"
import { sessionViewAction } from "../components/session-view-action"
import { HostEditor } from "../features/hosts/HostEditor"
import { HostList } from "../features/hosts/HostList"
import { directLabel, hostForSshTarget, matchingHosts, parseSshCommand, upsertHost } from "../features/hosts/host-state"
import { HistoryView } from "../features/history/HistoryView"
import { PortsView } from "../features/ports/PortsView"
import { useForwarding, usePortDiscovery } from "../features/ports/use-forwarding"
import { SettingsView } from "../features/settings/SettingsView"
import { useSettingsWindow } from "../features/settings/use-settings-window"
import { TrustView } from "../features/trust/TrustView"
import { useWorkspaceNavigation } from "./navigation/workspace-navigation"
import { useTerminalControllers } from "./terminal/use-terminal-controllers"
import { useSessionActions } from "./sessions/use-session-actions"
import { useWorkspaceCommands } from "./commands/use-workspace-commands"
import { useAppBootstrap } from "./bootstrap/use-app-bootstrap"
import { terminalPreferencesForSettings } from "./preferences"
import { ContentStage } from "./workspace/ContentStage"
import { CommandPalette } from "../features/commands/CommandPalette"
import { isCommandEnabled, type NavigationCommand } from "../features/commands/command-registry"
import { TerminalConnectionOverlay } from "../features/terminal/TerminalConnectionOverlay"
import { TerminalContextMenu } from "../features/terminal/TerminalContextMenu"
import { TerminalSearchOverlay } from "../features/terminal/TerminalSearchOverlay"
import { isSshSession } from "../features/terminal/session-state"
import { TerminalWorkspace } from "../features/terminal/TerminalWorkspace"
import { I18nProvider, useI18n } from "../i18n"
import { desktopBridgeUnavailable, getRockerBridge } from "./bridge"
import { AuthenticationDialog } from "../features/hosts/AuthenticationDialog"
import { toRendererHost, type HostKeyInventoryEntry, type HostSaveProfile, type RockerBridge } from "../../electron/ipc/bridge-contract"
import type { HostProfile } from "./types"

export default function App() {
  return <I18nProvider><RendererEntry /></I18nProvider>
}

function RendererEntry() {
  const { t } = useI18n()
  if (!desktopBridgeUnavailable()) {
    const bridge = getRockerBridge()
    return bridge.app.settingsPage ? <SettingsWindow bridge={bridge} /> : <Workspace />
  }
  return (
    <main className="renderer-startup-error">
      <div className="window-drag-region renderer-startup-drag-region" aria-hidden="true" />
      <section role="alert" aria-labelledby="renderer-startup-title">
        <h1 id="renderer-startup-title">{t("bootstrap.desktopUnavailable")}</h1>
        <p>{t("bootstrap.desktopUnavailableDetail")}</p>
        <button className="secondary-command" type="button" onClick={() => window.location.reload()}>{t("bootstrap.reloadWindow")}</button>
      </section>
    </main>
  )
}

function SettingsWindow({ bridge }: { bridge: RockerBridge }) {
  const { t } = useI18n()
  const navigation = useWorkspaceNavigation()
  const bootstrap = useAppBootstrap(bridge, navigation)
  const [trust, setTrust] = useState(bridge.app.settingsPage === "trust")
  useEffect(() => bridge.app.onShowTrust?.(() => setTrust(true)), [bridge])
  useEffect(() => { document.title = `${t("settings.title")} — Rocker` }, [t])
  return <main className="app-shell settings-window" data-theme={bootstrap.settings.globalThemeId ?? "forest"} data-ui-style="modern-professional">
    <WindowChrome />
    <RecoveryBanner state={bootstrap.bootstrapState} onRetry={bootstrap.retryBootstrap} onExportDiagnostics={() => bridge.diagnostics.export()} />
    {bootstrap.bootstrapState.phase !== "loading" && <SettingsContent bridge={bridge} bootstrap={bootstrap} showTrust={trust} onTrustChange={setTrust} />}
  </main>
}

function SettingsContent({ bridge, bootstrap, showTrust, onTrustChange }: {
  bridge: RockerBridge
  bootstrap: ReturnType<typeof useAppBootstrap>
  showTrust: boolean
  onTrustChange(show: boolean): void
}) {
  const { locale, setLocale } = useI18n()
  const { hosts, hostKeyInventory, hostKeysAvailable, hostKeyLoading, hostKeyLoadError, refreshHostKeys,
    settings, capabilities, settingsPersistenceFailed, refreshConfigurationAfterImport, updateSettings } = bootstrap
  const removeHostKey = async (entry: HostKeyInventoryEntry): Promise<void> => {
    if (!hostKeysAvailable) throw new Error("Host Key storage is unavailable")
    await bridge.hostKeys.remove(entry)
    await refreshHostKeys()
  }
  return <SettingsView showTrust={showTrust} onTrustChange={onTrustChange}
    identities={bridge.identities} chooseIdentityFile={bridge.hosts.chooseIdentityFile}
    trust={<TrustView entries={hostKeyInventory.entries} history={hostKeyInventory.history} hosts={hosts} disabled={!hostKeysAvailable} loading={hostKeyLoading} error={hostKeyLoadError} onRemove={removeHostKey} />}
    locale={locale} settings={settings} hosts={hosts} bridge={hasDataProtectionBridge(bridge) ? bridge : undefined}
    onConfigurationImported={refreshConfigurationAfterImport} disabled={!capabilities.settingsWritable} terminalAppearanceDisabled={false}
    persistenceUnavailable={!capabilities.settingsWritable || settingsPersistenceFailed} onLocaleChange={next => {
      if (!capabilities.settingsWritable) return
      setLocale(next)
      updateSettings({ locale: next })
    }} onUpdate={updateSettings} onExportDiagnostics={() => bridge.diagnostics.export()} />
}

function Workspace() {
  const bridge = useMemo(() => getRockerBridge(), [])
  const { t } = useI18n()
  const refreshVisibleHistory = useRef<() => void>(() => undefined)
  const [editor, setEditor] = useState<{ open: boolean; profile?: HostProfile; connectOnSave?: boolean }>({ open: false })
  const [lastDirectHost, setLastDirectHost] = useState<{id:string}>()
  const navigation = useWorkspaceNavigation()
  const { workspace, activeNav, activeSession, forwardingTarget, dispatch: navigate } = navigation
  const bootstrap = useAppBootstrap(bridge, navigation)
  const {
    hosts, setHosts, history, setHistory, historyReadVersion, bootstrapState, capabilities, retryBootstrap, workspaceHydrated, opens,
    settings, settingsRef, settingsPersistenceFailed, sidebarWidth, changeSidebarWidth, updateSettings
  } = bootstrap
  const settingsMutationsAvailable = capabilities.settingsWritable
  const terminalPreferences = useMemo(() => terminalPreferencesForSettings(settings), [
    settings.terminalFont,
    settings.terminalFontSize,
    settings.scrollback,
    settings.cursorStyle,
    settings.cursorBlink,
    settings.terminalBell
  ])
  const themeForHost = useCallback((hostId: string): string => settings.hostThemeOverrides?.[hostId] ?? settings.globalThemeId ?? "forest", [settings.globalThemeId, settings.hostThemeOverrides])

  const { applyPreferences, forget, surfaceFor, focusTerminal, directoryFor, activeSearchController, bindings } = useTerminalControllers(
    bridge, navigation, terminalPreferences, refreshVisibleHistory
  )
  const { handleTerminalResize } = opens
  useEffect(() => applyPreferences(terminalPreferences), [applyPreferences, terminalPreferences])
  const pfVisible = activeNav === "port-forwarding" || activeNav === "host-port-forwarding"
  const forwarding = useForwarding(bridge, workspaceHydrated, activeNav === "port-forwarding" ? "overview" : pfVisible ? "detail" : "hidden")
  const {
    actions: sessionActions, recentSessionState, activateExistingSession, closeTerminalSession, openSftpSession,
    openHostForwardingFromHost, openNewHostSession, patchWorkspaceSession, firstLogin, cancelFirstLogin
  } = useSessionActions({ bridge, navigation, hosts, sshAvailable: capabilities.sshAvailable, workspaceHydrated, opens, forget, directoryFor, hasForwarding: forwarding.hasForwarding })
  const pfHost = forwardingTarget ? hosts.find(host => host.id === forwardingTarget.hostId) : undefined
  const discovery = usePortDiscovery(bridge, pfHost && capabilities.sshAvailable ? forwardingTarget : undefined)
  const [missingPfHost, setMissingPfHost] = useState(false)
  useEffect(() => {
    if (workspaceHydrated && forwardingTarget && !pfHost) {
      setMissingPfHost(true)
      navigate({ type: "navigate", destination: "port-forwarding" })
    } else if (!pfVisible || pfHost) setMissingPfHost(false)
  }, [workspaceHydrated, forwardingTarget, pfHost, pfVisible, navigate])

  useEffect(() => {
    if (activeNav !== "history") return

    let cancelled = false
    let inFlight = false
    const refreshHistory = async (): Promise<void> => {
      if (cancelled || document.hidden || inFlight) return
      inFlight = true
      const version = historyReadVersion.current
      try {
        const items = await bridge.history.list()
        if (!cancelled && version === historyReadVersion.current) setHistory(items)
      } catch {
        // Keep the last readable history while the store is temporarily unavailable.
      } finally {
        inFlight = false
      }
    }
    const refreshWhenVisible = (): void => { void refreshHistory() }
    refreshVisibleHistory.current = refreshWhenVisible
    void refreshHistory()
    const timer = window.setInterval(refreshWhenVisible, 1_500)
    document.addEventListener("visibilitychange", refreshWhenVisible)
    return () => {
      cancelled = true
      refreshVisibleHistory.current = () => undefined
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", refreshWhenVisible)
    }
  }, [activeNav, bridge])

  const connectSshCommand = (command: string): void => {
    if (!capabilities.hostMutationsAvailable) return
    const target = parseSshCommand(command)
    if (!target) return
    const saved = hostForSshTarget(hosts, target)
    if (saved) {
      setLastDirectHost({ id: saved.id })
      openNewHostSession(saved)
      return
    }
    setEditor({
      open: true,
      connectOnSave: true,
      profile: {
        id: crypto.randomUUID(),
        name: directLabel(hosts, target),
        host: target.host,
        port: target.port,
        username: target.username ?? "",
        authMethod: "password",
        favorite: false,
        notes: ""
      }
    })
  }

  const settingsWindow = useSettingsWindow(bridge)
  const { open: openSettings } = settingsWindow
  const navigateWorkspace = useCallback((destination: NavigationCommand): void => {
    if (destination === "settings" || destination === "trust") return openSettings(destination)
    navigate({ type: "navigate", destination })
  }, [navigate, openSettings])

  const {
    workspaceStageRef, restorePaletteFocus, restoreSidebarFocus, restoreCurrentFocus,
    paletteOpen, setPaletteOpen, searchOpen, setSearchOpen, contextMenuOwner, handleContextMenuOwnerChange,
    commandContext, invokeSessionCommand, terminalContextMenu, terminalMenuSession, terminalMenuContext,
    openTerminalContextMenu, closeTerminalContextMenu
  } = useWorkspaceCommands({
    bridge, navigation, sessionActions, activateExistingSession, recentSessionState, navigateWorkspace,
    surfaceFor, focusTerminal, settingsRef, settingsMutationsAvailable, updateSettings
  })

  const saveHost = async (profile: HostSaveProfile, credentials: { password?: string; passphrase?: string }, themeOverride?: import("./types").ThemeId | ""): Promise<void> => {
    if (!capabilities.hostMutationsAvailable) throw new Error("Host mutations are unavailable")
    if (editor.connectOnSave) {
      const matches = matchingHosts(hosts, profile)
      if (matches.length > 1) throw new Error('Ambiguous SSH target')
      if (matches.length === 1) {
        setEditor({ open: false })
        setLastDirectHost({ id: matches[0].id })
        openNewHostSession(matches[0])
        return
      }
      await firstLogin({ profile, credentials })
      setLastDirectHost({ id: profile.id })
    } else await bridge.hosts.save({ profile, credentials })
    if (themeOverride !== undefined && settingsMutationsAvailable) {
      const overrides = { ...(settingsRef.current.hostThemeOverrides ?? {}) }
      if (themeOverride) overrides[profile.id] = themeOverride
      else delete overrides[profile.id]
      updateSettings({ hostThemeOverrides: overrides })
    }
    const visibleHost = toRendererHost(profile)
    setHosts((current) => upsertHost(current, visibleHost))
    setEditor({ open: false })
  }

  const duplicateHost = async (host: HostProfile): Promise<HostProfile> => {
    if (!capabilities.hostMutationsAvailable) throw new Error("Host mutations are unavailable")
    const duplicate = await bridge.hosts.duplicate(host.id)
    setHosts((current) => upsertHost(current, duplicate))
    return duplicate
  }

  const toggleHostFavorite = async (host: HostProfile): Promise<HostProfile> => {
    if (!capabilities.hostMutationsAvailable) throw new Error("Host mutations are unavailable")
    const updated = await bridge.hosts.setFavorite(host.id, !host.favorite)
    setHosts((current) => upsertHost(current, updated))
    return updated
  }

  const removeHost = async (host: HostProfile): Promise<void> => {
    if (!capabilities.hostMutationsAvailable) throw new Error("Host mutations are unavailable")
    await bridge.hosts.remove(host.id)
    setHosts((current) => current.filter((candidate) => candidate.id !== host.id))
  }

  const hostList = (
    <HostList
      hosts={hosts}
      directSelection={lastDirectHost}
      disabled={!capabilities.hostMutationsAvailable}
      onConnect={openNewHostSession}
      onOpenSftp={openSftpSession}
      onOpenForwarding={openHostForwardingFromHost}
      onConnectCommand={connectSshCommand}
      onAdd={() => setEditor({ open: true })}
      onEdit={(profile) => setEditor({ open: true, profile })}
      onDuplicate={duplicateHost}
      onToggleFavorite={toggleHostFavorite}
      onRemove={removeHost}
      history={history}
      sort={settings.hostSort ?? "name-asc"}
      favoritesOnly={settings.hostFavoritesOnly === true}
      onPreferencesChange={(update) => updateSettings({
        ...(update.sort ? { hostSort: update.sort } : {}),
        ...(update.favoritesOnly !== undefined ? { hostFavoritesOnly: update.favoritesOnly } : {})
      })}
      onImport={() => {
        if (!capabilities.hostMutationsAvailable) return
        void bridge.hosts.importSshConfig().then(() => bridge.hosts.list()).then(setHosts).catch(() => undefined)
      }}
    />
  )

  const viewAction = activeNav === "terminal" || activeNav === "session-sftp"
    ? sessionViewAction(activeSession, activeNav === "session-sftp") : undefined
  const sftpVisible = activeNav === "sftp" || activeNav === "host-sftp" || activeNav === "session-sftp"
  const leftPage = navigation.panes.left === "local" ? navigation.panes.right : navigation.panes.left
  const edgeHost = activeNav === "host-sftp" && typeof leftPage === "object"
    ? workspace.sessions.find(session => session.id === leftPage.id)?.hostId : undefined

  return (
    <div className="app-shell" data-theme={settings.globalThemeId ?? "forest"} data-ui-style="modern-professional"
      data-sidebar-size={settings.sidebarFontSize ?? 14}>
      {bridge.authentication && <AuthenticationDialog api={bridge.authentication} />}
      <Sidebar
        width={sidebarWidth}
        activeNav={activeNav}
        sftpTheme={edgeHost ? themeForHost(edgeHost) : undefined}
        forwardingCount={forwarding.running}
        sessions={workspace.sessions}
        activeSessionId={workspace.activeSessionId}
        themeForHost={themeForHost}
        commandPaletteOpen={paletteOpen}
        contextMenuOwner={contextMenuOwner}
        onNavigate={navigateWorkspace}
        onSessionActivate={activateExistingSession}
        onSessionCommand={invokeSessionCommand}
        onContextMenuOwnerChange={handleContextMenuOwnerChange}
        onRestoreFocus={restoreSidebarFocus}
        commandContext={commandContext}
      />
      <main className="workspace" data-active-view={sftpVisible ? "sftp" : activeNav}>
          <WorkspaceResizeHandle width={sidebarWidth} onWidthChange={changeSidebarWidth} />
          <WindowChrome themeId={activeSession && viewAction ? themeForHost(activeSession.hostId) : undefined}>
            {activeSession && viewAction && <>
              <button type="button" aria-label={t(viewAction.label)} title={t(viewAction.label)}
                disabled={!isCommandEnabled(viewAction.id, commandContext)} onClick={() => invokeSessionCommand(viewAction.id, activeSession)}>
                <viewAction.icon aria-hidden="true" size={17} fill={viewAction.fill} />
              </button>
              <button type="button" aria-label={t("hosts.action.openForwarding")} title={t("hosts.action.openForwarding")}
                disabled={!isCommandEnabled("session.port-forwarding", commandContext) || !hosts.some(host => host.id === activeSession.hostId)}
                onClick={() => invokeSessionCommand("session.port-forwarding", activeSession)}>
                <Network aria-hidden="true" size={17} />
              </button>
            </>}
          </WindowChrome>
          <RecoveryBanner state={bootstrapState} onRetry={retryBootstrap} onExportDiagnostics={() => bridge.diagnostics.export()} />
          {settingsWindow.blocked && <p className="settings-persistence-status" role="alert">{t("settings.windowBlocked")}</p>}
          {settingsPersistenceFailed && !settingsWindow.visible && <p className="settings-persistence-status" role="status">{t("settings.persistenceUnavailable")}</p>}
          {(activeNav === "sftp" || activeNav === "host-sftp") && (
            <header className="feature-heading sftp-heading"><h1>{t("nav.sftp")}</h1></header>
          )}
          <ContentStage
            stageRef={workspaceStageRef}
            activeNav={activeNav}
            workspace={workspace}
            hosts={capabilities.sshAvailable ? hosts : []}
            bridge={bridge}
            themeForHost={themeForHost}
            panes={navigation.panes}
            onFocusPane={activateExistingSession}
            onChooseSource={(side, source) => {
              if (typeof source !== "string" && !capabilities.sshAvailable) return
              navigate({ type: "sftpPane", side,
                source: typeof source === "string" ? source : { id: crypto.randomUUID(), hostId: source.id, label: source.name } })
            }}
            sftpActions={session => ([
              ["session.duplicate-window", "commands.duplicateWindow", ExternalLink],
              ["session.rename", "sidebar.rename", Pencil],
              ["session.close", "commands.closeSftp", X]
            ] as const).map(([id, label, Icon]) => (
              <button key={id} type="button" className="sftp-pane-control" title={t(label)} aria-label={t(label)}
                disabled={!isCommandEnabled(id, { ...commandContext, activeSession: session, connectionState: session.state })} onClick={() => invokeSessionCommand(id, session)}>
                <Icon aria-hidden="true" size={16} />
              </button>
            ))}
            onPatch={patchWorkspaceSession}
            hostList={hostList}
            terminal={
              <TerminalWorkspace
                workspace={workspace}
                workspaceVisible={activeNav === "terminal"}
                themeForHost={themeForHost}
                overlay={<>
                  <TerminalConnectionOverlay
                    session={isSshSession(activeSession) ? activeSession : undefined}
                    onCancel={() => { if (activeSession) void bridge.sessions.cancelReconnect(activeSession.id).catch(() => undefined) }}
                    reconnectDisabled={!capabilities.sshAvailable}
                    onReconnectNow={() => { if (activeSession && capabilities.sshAvailable) void bridge.sessions.reconnect(activeSession.id).catch(() => undefined) }}
                    onClose={() => { if (activeSession) closeTerminalSession(activeSession) }}
                  />
                  <TerminalSearchOverlay controller={activeSearchController} open={searchOpen} onClose={() => setSearchOpen(false)} onRestoreFocus={restoreCurrentFocus} />
                </>}
                preferences={terminalPreferences}
                confirmMultilinePaste={settings.confirmMultilinePaste}
                multilinePasteConfirmation={t("terminal.multilinePasteConfirmation")}
                {...bindings}
                onResize={handleTerminalResize}
                onContextMenu={openTerminalContextMenu}
              />
            }
          >
          {activeNav === "history" ? (
            <HistoryView items={history} hosts={hosts} disabled={!capabilities.historyWritable} reconnectDisabled={!capabilities.sshAvailable} onReconnect={openNewHostSession} onClear={() => {
                if (!capabilities.historyWritable) return
                historyReadVersion.current += 1
                void bridge.history.clear().then(() => {
                  historyReadVersion.current += 1
                  setHistory([])
                }).catch(() => refreshVisibleHistory.current())
              }} />
          ) : pfVisible ? (
            <PortsView bridge={bridge} hosts={hosts} host={pfHost} forwarding={forwarding} discovery={discovery} sshAvailable={capabilities.sshAvailable}
              missingHost={missingPfHost} bindAddress={settings.bindAddress} onHost={openHostForwardingFromHost}
              onBack={() => navigateWorkspace("port-forwarding")} />
          ) : null}
          </ContentStage>
      </main>
      {settingsWindow.render(
        <SettingsContent bridge={bridge} bootstrap={bootstrap} showTrust={settingsWindow.showTrust} onTrustChange={settingsWindow.setShowTrust} />,
        settings.globalThemeId ?? "forest"
      )}
      <HostEditor open={editor.open} identities={bridge.identities} profile={editor.profile} connectOnSave={editor.connectOnSave} hosts={hosts} themeOverride={editor.profile ? settings.hostThemeOverrides?.[editor.profile.id] ?? "" : ""} themeDisabled={!settingsMutationsAvailable} onClose={() => { cancelFirstLogin(); setEditor({ open: false }) }} onSave={saveHost} onChooseIdentityFile={bridge.hosts.chooseIdentityFile} />
      <CommandPalette open={paletteOpen} context={commandContext} onClose={() => setPaletteOpen(false)} onRestoreFocus={restorePaletteFocus} />
      {!paletteOpen && terminalContextMenu && terminalMenuSession && <TerminalContextMenu open x={terminalContextMenu.x} y={terminalContextMenu.y} context={terminalMenuContext} onClose={closeTerminalContextMenu} onRestoreFocus={(request) => {
        if (request === "terminal.focus") return
        restorePaletteFocus(request)
      }} />}
    </div>
  )
}

function hasDataProtectionBridge(bridge: { configuration?: unknown; credentials?: unknown }): bridge is typeof bridge & {
  configuration: NonNullable<typeof bridge.configuration>
  credentials: NonNullable<typeof bridge.credentials>
} {
  return bridge.configuration !== undefined && bridge.credentials !== undefined
}
