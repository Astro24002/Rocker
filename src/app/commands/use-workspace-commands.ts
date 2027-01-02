import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { ContextMenuOwner, SessionCommandId } from "../../components/Sidebar"
import { executeCommand, isCommandEnabled, type NavigationCommand, type CommandActions, type CommandContext, type TerminalCommandSurface } from "../../features/commands/command-registry"
import { matchGlobalShortcut, shouldIgnoreGlobalShortcutTarget } from "../../features/commands/command-shortcuts"
import { recentSessionIds, type RecentSessionState } from "../../features/sessions/recent-sessions"
import { sessionKind, type WorkspaceSession } from "../../features/terminal/session-state"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"
import type { AppSettings } from "../types"
import { clampTerminalFontSize, defaultSettings } from "../preferences"
import { useWorkspaceFocus } from "./use-workspace-focus"

interface Options {
  bridge: RockerBridge
  navigation: WorkspaceNavigation
  sessionActions: CommandActions["session"]
  activateExistingSession: (session: WorkspaceSession | string) => void
  recentSessionState: RecentSessionState
  navigateWorkspace: (destination: NavigationCommand) => void
  surfaceFor: (id: string) => TerminalCommandSurface | undefined
  focusTerminal: (id: string) => boolean
  settingsRef: RefObject<AppSettings>
  settingsMutationsAvailable: boolean
  updateSettings: (update: Partial<AppSettings>) => void
}

export function useWorkspaceCommands({
  bridge, navigation, sessionActions, activateExistingSession, recentSessionState, navigateWorkspace,
  surfaceFor, focusTerminal, settingsRef, settingsMutationsAvailable, updateSettings
}: Options) {
  const { workspace, workspaceRef, activeNav } = navigation
  // A host picker or PF view has no session command target.
  const activeSession = activeNav === "sftp" || activeNav === "port-forwarding" || activeNav === "host-port-forwarding" ? undefined : navigation.activeSession
  const { workspaceStageRef, cancelFocusRestore, focusClickedSession, restorePaletteFocus, restoreSidebarFocus, restoreCurrentFocus } = useWorkspaceFocus(navigation, focusTerminal)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [contextMenuOwner, setContextMenuOwner] = useState<ContextMenuOwner>()
  const [terminalContextMenu, setTerminalContextMenu] = useState<{ sessionId: string; x: number; y: number }>()
  const commandContextRef = useRef<CommandContext | undefined>(undefined)
  const pendingSearchSessionId = useRef<string | undefined>(undefined)
  const activeTerminalSurface = activeSession && activeNav !== "session-sftp" ? surfaceFor(activeSession.id) : undefined

  const openSearchForSession = useCallback((sessionOrId: WorkspaceSession | string): void => {
    const sessionId = typeof sessionOrId === "string" ? sessionOrId : sessionOrId.id
    if (!workspaceRef.current.sessions.some((session) => session.id === sessionId)) return
    pendingSearchSessionId.current = sessionId
    activateExistingSession(sessionId)
    setSearchOpen(true)
  }, [activateExistingSession, workspaceRef])

  const openCommandPalette = useCallback((): void => {
    cancelFocusRestore()
    setContextMenuOwner(undefined)
    setTerminalContextMenu(undefined)
    setPaletteOpen(true)
  }, [cancelFocusRestore])

  const commandActions: CommandActions = {
    terminal: {
      search: () => {
        if (activeSession) openSearchForSession(activeSession)
      },
      copy: () => activeTerminalSurface?.copy(),
      paste: () => activeTerminalSurface?.paste(),
      selectAll: () => activeTerminalSurface?.selectAll(),
      clear: () => activeTerminalSurface?.clear(),
      focus: restoreCurrentFocus,
      increaseFont: () => updateSettings({ terminalFontSize: clampTerminalFontSize(settingsRef.current.terminalFontSize + 1) }),
      decreaseFont: () => updateSettings({ terminalFontSize: clampTerminalFontSize(settingsRef.current.terminalFontSize - 1) }),
      resetFont: () => updateSettings({ terminalFontSize: defaultSettings.terminalFontSize })
    },
    session: sessionActions,
    navigation: {
      navigate: (destination) => navigateWorkspace(destination)
    },
    palette: { open: openCommandPalette }
  }
  const recentSessionCommands = recentSessionIds(recentSessionState, workspace.sessions).flatMap((sessionId) => {
    const session = workspace.sessions.find((candidate) => candidate.id === sessionId)
    const lastFocusedAt = recentSessionState[sessionId]
    return session && lastFocusedAt !== undefined ? [{ id: session.id, label: session.label, session, lastFocusedAt }] : []
  })
  const commandContext: CommandContext = {
    activeSession,
    connectionState: activeSession?.state,
    terminalBufferAvailable: activeNav !== "session-sftp" && activeSession !== undefined && sessionKind(activeSession) === "ssh",
    terminal: activeTerminalSurface,
    selection: { hasSelection: activeTerminalSurface?.hasSelection() ?? false },
    clipboard: { canPaste: activeSession?.state === "connected" },
    activeNavigation: activeNav,
    settingsAvailable: true,
    settingsPersistenceAvailable: settingsMutationsAvailable,
    recentSessions: recentSessionCommands,
    actions: commandActions
  }
  commandContextRef.current = commandContext

  const invokeSessionCommand = (commandId: SessionCommandId, session: WorkspaceSession): void => {
    const context = commandContextRef.current
    if (!context) return
    const surface = surfaceFor(session.id)
    const sessionContext: CommandContext = {
      ...context,
      activeSession: session,
      connectionState: session.state,
      terminalBufferAvailable: surface !== undefined && sessionKind(session) === "ssh",
      terminal: surface,
      selection: { hasSelection: surface?.hasSelection() ?? false },
      clipboard: { canPaste: session.state === "connected" }
    }
    if (!isCommandEnabled(commandId, sessionContext)) return
    void executeCommand(commandId, sessionContext)
  }

  const handleContextMenuOwnerChange = useCallback((owner: ContextMenuOwner | undefined): void => {
    setContextMenuOwner(owner)
    if (owner !== "terminal") setTerminalContextMenu(undefined)
  }, [])

  const closeTerminalContextMenu = useCallback((): void => {
    setTerminalContextMenu(undefined)
    setContextMenuOwner((owner) => owner === "terminal" ? undefined : owner)
  }, [])
  const openTerminalContextMenu = useCallback((sessionId: string, event: MouseEvent): void => {
    if (paletteOpen) return
    event.preventDefault()
    event.stopPropagation()
    cancelFocusRestore()
    if (!workspaceRef.current.sessions.some((session) => session.id === sessionId)) return
    if (workspaceRef.current.activeSessionId !== sessionId) activateExistingSession(sessionId)
    setContextMenuOwner("terminal")
    setTerminalContextMenu({ sessionId, x: event.clientX, y: event.clientY })
  }, [activateExistingSession, cancelFocusRestore, paletteOpen, workspaceRef])

  const terminalMenuSession = terminalContextMenu
    ? workspace.sessions.find((session) => session.id === terminalContextMenu.sessionId)
    : undefined
  const terminalMenuSurface = terminalMenuSession ? surfaceFor(terminalMenuSession.id) : undefined
  const terminalMenuActions: CommandActions | undefined = terminalMenuSession
    ? {
        ...commandContext.actions,
        terminal: {
          ...commandContext.actions.terminal,
          search: () => {
            openSearchForSession(terminalMenuSession)
          },
          copy: () => surfaceFor(terminalMenuSession.id)?.copy(),
          paste: () => surfaceFor(terminalMenuSession.id)?.paste(),
          selectAll: () => surfaceFor(terminalMenuSession.id)?.selectAll(),
          clear: () => surfaceFor(terminalMenuSession.id)?.clear(),
          focus: () => surfaceFor(terminalMenuSession.id)?.focus()
        }
      }
    : undefined
  const terminalMenuContext: CommandContext = terminalMenuSession
    ? {
        ...commandContext,
        activeSession: terminalMenuSession,
        connectionState: terminalMenuSession.state,
        terminalBufferAvailable: terminalMenuSurface !== undefined && sessionKind(terminalMenuSession) === "ssh",
        terminal: terminalMenuSurface,
        selection: { hasSelection: terminalMenuSurface?.hasSelection() ?? false },
        clipboard: { canPaste: terminalMenuSession.state === "connected" },
        actions: terminalMenuActions!
      }
    : commandContext

  useEffect(() => {
    if (!terminalContextMenu) return
    if (activeNav === "terminal" && terminalMenuSession && terminalMenuSurface) return
    setTerminalContextMenu(undefined)
    setContextMenuOwner((owner) => owner === "terminal" ? undefined : owner)
    restorePaletteFocus()
  }, [activeNav, restorePaletteFocus, terminalContextMenu, terminalMenuSession, terminalMenuSurface])

  useEffect(() => {
    const listener = (event: KeyboardEvent): void => {
      if (shouldIgnoreGlobalShortcutTarget(event.target)) return
      const commandId = matchGlobalShortcut(event, bridge.app.platform)
      const context = commandContextRef.current
      if (!commandId || !context || !isCommandEnabled(commandId, context)) return
      event.preventDefault()
      void executeCommand(commandId, context)
    }
    window.addEventListener("keydown", listener)
    return () => window.removeEventListener("keydown", listener)
  }, [bridge])

  useEffect(() => {
    if (activeNav !== "terminal") {
      pendingSearchSessionId.current = undefined
      setSearchOpen(false)
      return
    }
    if (pendingSearchSessionId.current === activeSession?.id) {
      pendingSearchSessionId.current = undefined
      return
    }
    pendingSearchSessionId.current = undefined
    setSearchOpen(false)
  }, [activeNav, activeSession?.id])

  return {
    workspaceStageRef, focusClickedSession, restorePaletteFocus, restoreSidebarFocus, restoreCurrentFocus,
    paletteOpen, setPaletteOpen, searchOpen, setSearchOpen, contextMenuOwner, handleContextMenuOwnerChange,
    commandContext, invokeSessionCommand, terminalContextMenu, terminalMenuSession, terminalMenuContext,
    openTerminalContextMenu, closeTerminalContextMenu
  }
}
