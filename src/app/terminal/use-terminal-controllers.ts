import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { TerminalCommandSurface } from "../../features/commands/command-registry"
import { visibleSessionIds } from "../../features/terminal/layout"
import { applyTerminalState, isSshSession, patchSession } from "../../features/terminal/session-state"
import type { TerminalController, TerminalPreferences } from "../../features/terminal/terminal-controller"
import type { TerminalSearchController } from "../../features/terminal/terminal-search"
import { useI18n } from "../../i18n"
import type { TerminalSessionEvent } from "../types"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"

export function useTerminalControllers(
  bridge: RockerBridge, navigation: WorkspaceNavigation, preferences: TerminalPreferences, refreshVisibleHistory: RefObject<() => void>
) {
  const { workspace, activeNav, activeSession, workspaceRef, activeNavigationRef, setWorkspace } = navigation
  const { t } = useI18n()
  const translation = useRef(t)
  translation.current = t
  const preferencesRef = useRef(preferences)
  preferencesRef.current = preferences
  const [, setCommandContextVersion] = useState(0)
  const controllers = useRef(new Map<string, TerminalController>())
  const searchControllers = useRef(new Map<string, TerminalSearchController>())
  const terminalSurfaces = useRef(new Map<string, TerminalCommandSurface>())

  const handleTerminalInput = useCallback((sessionId: string, channelGeneration: number, data: string): void => {
    void bridge.sessions.write(sessionId, channelGeneration, data).catch(() => undefined)
  }, [bridge])

  const handleTerminalAck = useCallback((sessionId: string, channelGeneration: number, sequence: number): void => {
    void bridge.sessions.ackOutput(sessionId, channelGeneration, sequence).catch(() => undefined)
  }, [bridge])

  const handleTerminalController = useCallback((sessionId: string, controller: TerminalController | undefined): void => {
    if (controller) {
      controllers.current.set(sessionId, controller)
      controller.applyPreferences(preferencesRef.current)
    } else {
      controllers.current.delete(sessionId)
    }
  }, [])

  const handleSearchController = useCallback((sessionId: string, controller: TerminalSearchController | undefined): void => {
    if (controller) searchControllers.current.set(sessionId, controller)
    else searchControllers.current.delete(sessionId)
    setCommandContextVersion((current) => current + 1)
  }, [])

  const handleTerminalCommandSurface = useCallback((sessionId: string, surface: TerminalCommandSurface | undefined): void => {
    if (surface) terminalSurfaces.current.set(sessionId, surface)
    else terminalSurfaces.current.delete(sessionId)
    setCommandContextVersion((current) => current + 1)
  }, [])

  const handleSessionEvent = useCallback((event: TerminalSessionEvent): void => {
    if (event.kind === 'platform') {
      setWorkspace(current => ({...current, sessions:current.sessions.map(session =>
        isSshSession(session) && session.id === event.sessionId && session.channelGeneration === event.channelGeneration
          ? {...session, detectedPlatform:event.platform} : session)}))
      return
    }
    if (event.kind === "output") {
      const accepted = controllers.current.get(event.packet.sessionId)?.acceptOutput(event.packet)
      if (accepted === false || event.packet.bytes.byteLength === 0) return
      const { layout, activeSessionId } = workspaceRef.current
      const isVisible = activeNavigationRef.current === "terminal" && (layout
        ? visibleSessionIds(layout).includes(event.packet.sessionId) : activeSessionId === event.packet.sessionId)
      if (!isVisible) {
        setWorkspace((current) => {
          const session = current.sessions.find((candidate) => candidate.id === event.packet.sessionId)
          if (!isSshSession(session) || event.packet.channelGeneration < session.channelGeneration) return current
          return patchSession(current, event.packet.sessionId, { kind: "ssh", hasUnreadActivity: true })
        })
      }
      return
    }

    const controller = controllers.current.get(event.sessionId)
    controller?.setChannelGeneration(event.channelGeneration)
    controller?.setConnected(event.state === "connected")
    if (event.notice) {
      controller?.writeLocalNotice(
        event.notice,
        event.notice === "reconnected" ? translation.current("terminal.noticeReconnected") : translation.current("terminal.noticeRestored")
      )
    }
    setWorkspace((current) => applyTerminalState(current, event))
    refreshVisibleHistory.current()
  }, [activeNavigationRef, refreshVisibleHistory, setWorkspace, workspaceRef])

  useEffect(() => {
    const unsubscribeSession = bridge.events.onSessionEvent(handleSessionEvent)
    return unsubscribeSession
  }, [bridge, handleSessionEvent])

  useEffect(() => {
    const sessionId = workspace.activeSessionId
    if (activeNav !== "terminal" || !sessionId) return
    setWorkspace(current => (current.layout ? visibleSessionIds(current.layout) : [sessionId]).reduce(
      (state, id) => patchSession(state, id, { kind: "ssh", hasUnreadActivity: false }), current))
  }, [activeNav, workspace.activeSessionId, workspace.layout, setWorkspace])

  const applyPreferences = useCallback((next: TerminalPreferences) => {
    preferencesRef.current = next
    for (const controller of controllers.current.values()) controller.applyPreferences(next)
  }, [])
  const forget = useCallback((sessionId: string) => {
    controllers.current.delete(sessionId)
    searchControllers.current.delete(sessionId)
    terminalSurfaces.current.delete(sessionId)
  }, [])
  const surfaceFor = useCallback((id: string) => terminalSurfaces.current.get(id), [])
  const directoryFor = useCallback((id: string, host: string, generation: number) =>
    controllers.current.get(id)?.remoteDirectory(host, generation), [])
  const focusTerminal = useCallback((id: string) => {
    const target = surfaceFor(id) ?? controllers.current.get(id)
    target?.focus()
    return !!target
  }, [surfaceFor])

  return {
    applyPreferences, forget, surfaceFor, focusTerminal, directoryFor,
    activeSearchController: activeSession ? searchControllers.current.get(activeSession.id) : undefined,
    bindings: {
      onInput: handleTerminalInput, onAck: handleTerminalAck, onController: handleTerminalController,
      onSearchController: handleSearchController, onCommandSurface: handleTerminalCommandSurface
    }
  }
}
