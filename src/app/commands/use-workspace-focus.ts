import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import type { CommandPaletteFocusRequest } from "../../features/commands/CommandPalette"
import { isSshSession } from "../../features/terminal/session-state"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"

export function useWorkspaceFocus({ workspace, activeNav, workspaceRef, activeNavigationRef }: WorkspaceNavigation, focusTerminal: (id: string) => boolean) {
  const workspaceStageRef = useRef<HTMLDivElement>(null)
  const focusRestoreTimer = useRef<number | undefined>(undefined)
  const clickedSession = useRef<{ id: string; generation: number; trigger: HTMLButtonElement } | undefined>(undefined)
  const cancelFocusRestore = useCallback(() => {
    clickedSession.current = undefined
    if (focusRestoreTimer.current !== undefined) {
      window.clearTimeout(focusRestoreTimer.current)
      focusRestoreTimer.current = undefined
    }
  }, [])
  useEffect(() => cancelFocusRestore, [cancelFocusRestore])

  const focusCurrentTerminal = useCallback((): boolean => {
    if (activeNavigationRef.current !== "terminal") return false
    const sessionId = workspaceRef.current.activeSessionId
    const current = workspaceRef.current.sessions.find((session) => session.id === sessionId)
    return isSshSession(current) && focusTerminal(current.id)
  }, [activeNavigationRef, workspaceRef, focusTerminal])

  const restoreCurrentFocus = useCallback((): void => {
    if (focusCurrentTerminal()) return
    workspaceStageRef.current?.focus()
  }, [focusCurrentTerminal])

  const scheduleFocusRestore = useCallback((restore: () => void): void => {
    if (focusRestoreTimer.current !== undefined) window.clearTimeout(focusRestoreTimer.current)
    focusRestoreTimer.current = window.setTimeout(() => {
      focusRestoreTimer.current = undefined
      restore()
    }, 0)
  }, [])

  const focusClickedSession = useCallback((id: string, trigger: HTMLButtonElement): void => {
    cancelFocusRestore()
    const session = workspaceRef.current.sessions.find(candidate => candidate.id === id)
    if (!isSshSession(session) || session.state !== "connected") return
    clickedSession.current = { id, generation: session.channelGeneration, trigger }
  }, [workspaceRef, cancelFocusRestore])

  // Consume the click in the commit that reveals xterm, before the next key event.
  useLayoutEffect(() => {
    const click = clickedSession.current
    if (!click) return
    clickedSession.current = undefined
    if (activeNav !== "terminal" || workspace.activeSessionId !== click.id || document.activeElement !== click.trigger) return
    const current = workspace.sessions.find(candidate => candidate.id === click.id)
    if (!isSshSession(current) || current.state !== "connected" || current.channelGeneration !== click.generation) return
    if (document.querySelector('[aria-modal="true"], dialog[open], [role="menu"], .terminal-search-overlay')) return
    focusTerminal(click.id)
  }, [workspace, activeNav, focusTerminal])

  const restorePaletteFocus = useCallback((request?: CommandPaletteFocusRequest): void => {
    if (!request) {
      restoreCurrentFocus()
      return
    }
    scheduleFocusRestore(() => {
      if (request === "terminal.search") {
        const searchInput = document.querySelector<HTMLInputElement>(".terminal-search-overlay input")
        if (searchInput) {
          searchInput.focus()
          return
        }
      }
      restoreCurrentFocus()
    })
  }, [restoreCurrentFocus, scheduleFocusRestore])

  const restoreSidebarFocus = useCallback((closedSessionId: string): void => {
    scheduleFocusRestore(() => {
      if (focusCurrentTerminal()) return
      const remainingSessionIds = new Set(workspaceRef.current.sessions.filter((session) => session.id !== closedSessionId).map((session) => session.id))
      const remainingSessionButton = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-session-id]")).find((button) => button.dataset.sessionId && remainingSessionIds.has(button.dataset.sessionId))
      if (remainingSessionButton?.isConnected) {
        remainingSessionButton.focus()
        return
      }
      workspaceStageRef.current?.focus()
    })
  }, [focusCurrentTerminal, scheduleFocusRestore, workspaceRef])

  return { workspaceStageRef, cancelFocusRestore, focusClickedSession, restorePaletteFocus, restoreSidebarFocus, restoreCurrentFocus }
}
