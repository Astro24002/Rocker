import { useCallback, useEffect, useRef } from "react"
import type { CommandPaletteFocusRequest } from "../../features/commands/CommandPalette"
import { isSshSession } from "../../features/terminal/session-state"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"

export function useWorkspaceFocus({ workspaceRef, activeNavigationRef }: WorkspaceNavigation, focusTerminal: (id: string) => boolean) {
  const workspaceStageRef = useRef<HTMLDivElement>(null)
  const focusRestoreTimer = useRef<number | undefined>(undefined)
  const cancelFocusRestore = useCallback(() => {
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

  return { workspaceStageRef, cancelFocusRestore, restorePaletteFocus, restoreSidebarFocus, restoreCurrentFocus }
}
