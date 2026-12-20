import { useCallback, useReducer, useRef } from "react"
import {
  attachFiles, closeSession, createTerminalWorkspaceState, isPortForwardingSession, isSftpSession, isSshSession,
  type TerminalWorkspaceState, type WorkspaceSession
} from "../../features/terminal/session-state"

export type NavKey = "hosts" | "sftp" | "port-forwarding" | "connections" | "settings"
export type WorkspaceNavKey = NavKey | "terminal" | "host-sftp" | "session-sftp" | "host-port-forwarding"
type WorkspaceUpdate = (current: TerminalWorkspaceState) => TerminalWorkspaceState

interface NavigationState {
  workspace: TerminalWorkspaceState
  // Only workspace.activeSessionId identifies a session. Never store a second route ID or kind.
  destination: NavKey | "session" | "files" | { hostId: string; restored?: boolean }
}

type NavigationAction =
  | { type: "navigate"; destination: NavKey }
  | { type: "forwarding"; hostId: string }
  | { type: "files"; ownerId: string; id: string; path: string }
  | { type: "closeFiles"; ownerId: string; id: string }
  | { type: "update" | "showSession"; update: WorkspaceUpdate }
  | { type: "restore"; workspace: TerminalWorkspaceState; forwardingHostId?: string }
  | { type: "close" | "missingHost"; id: string }

export function sessionRoute(session: WorkspaceSession): WorkspaceNavKey {
  if (isSftpSession(session)) return session.detached ? "session-sftp" : "host-sftp"
  if (isPortForwardingSession(session)) return "host-port-forwarding"
  return "terminal"
}

function selectedSession(workspace: TerminalWorkspaceState) {
  return workspace.sessions.find(session => session.id === workspace.activeSessionId)
}

export function resolveNavigation({ workspace, destination }: NavigationState) {
  const activeSession = selectedSession(workspace)
  const activeNav: WorkspaceNavKey = typeof destination === "object" ? "host-port-forwarding"
    : destination === "files" ? "session-sftp"
    : destination === "session" ? (activeSession ? sessionRoute(activeSession) : "hosts") : destination
  return { activeSession, activeNav, forwardingTarget: typeof destination === "object" ? destination : undefined }
}

export function navigationReducer(state: NavigationState, action: NavigationAction): NavigationState {
  switch (action.type) {
    case "navigate":
      return { ...state, destination: action.destination }
    case "files": {
      const workspace = attachFiles(state.workspace, action.ownerId, action.id, action.path)
      return workspace === state.workspace ? state : { workspace, destination: "files" }
    }
    case "closeFiles": {
      const owner = state.workspace.sessions.find(session => session.id === action.ownerId)
      if (!isSshSession(owner) || owner.files?.id !== action.id) return state
      const sessions = state.workspace.sessions.map(session => session === owner ? { ...owner, files: undefined } : session)
      const visible = state.destination === "files" && state.workspace.activeSessionId === owner.id
      return { workspace: { ...state.workspace, sessions }, destination: visible ? "session" : state.destination }
    }
    case "forwarding":
      return typeof state.destination === "object" && state.destination.hostId === action.hostId
        ? state : { ...state, destination: { hostId: action.hostId } }
    case "update":
    case "showSession": {
      const workspace = action.update(state.workspace)
      const destination = action.type === "showSession" ? "session" : state.destination
      return workspace === state.workspace && destination === state.destination ? state : { workspace, destination }
    }
    case "restore": {
      if (action.forwardingHostId) return { workspace: action.workspace, destination: { hostId: action.forwardingHostId, restored: true } }
      const session = selectedSession(action.workspace)
      const unavailable = !session || (isSshSession(session) && session.reason === "configuration")
      return { workspace: action.workspace, destination: unavailable ? "hosts" : "session" }
    }
    case "missingHost":
      return state.destination === "session" && state.workspace.activeSessionId === action.id
        ? { ...state, destination: "hosts" } : state
    case "close": {
      // A transfer confirmation may resolve after the user has switched pages.
      const owner = state.workspace.sessions.find(session => session.id === action.id)
      const files = isSshSession(owner) && owner.files
      const workspace = closeSession(state.workspace, action.id)
      if (files) {
        // Keep the same workspace key, subscription, pending dialogs and tasks alive.
        const labels = new Set(workspace.sessions.filter(isSftpSession).map(session => session.label))
        let label = owner.label
        for (let n = 1; labels.has(label); n++) label = `${owner.label} (${n})`
        const sessions = state.workspace.sessions.map(session => session === owner ? { ...files, label, detached: true } : session)
        const current = state.workspace.activeSessionId === action.id
        return { workspace: { ...workspace, sessions, activeSessionId: current ? files.id : workspace.activeSessionId },
          destination: current && state.destination === "files" ? "session" : state.destination }
      }
      if (state.destination !== "session" || state.workspace.activeSessionId !== action.id) return { ...state, workspace }
      if (isSftpSession(owner) && !owner.detached) return { workspace, destination: "sftp" }
      if (isPortForwardingSession(selectedSession(state.workspace))) return { workspace, destination: "port-forwarding" }
      return { workspace, destination: workspace.activeSessionId ? "session" : "hosts" }
    }
  }
}

export type WorkspaceNavigation = ReturnType<typeof useWorkspaceNavigation>

export function useWorkspaceNavigation() {
  const [state, dispatch] = useReducer(navigationReducer, undefined, (): NavigationState => ({
    workspace: createTerminalWorkspaceState(), destination: "hosts"
  }))
  const setWorkspace = useCallback((update: WorkspaceUpdate) => dispatch({ type: "update", update }), [])
  const showSession = useCallback((update: WorkspaceUpdate) => dispatch({ type: "showSession", update }), [])
  const selection = resolveNavigation(state)
  const workspaceRef = useRef(state.workspace)
  const activeNavigationRef = useRef(selection.activeNav)
  workspaceRef.current = state.workspace
  activeNavigationRef.current = selection.activeNav
  return { ...selection, workspace: state.workspace, workspaceRef, activeNavigationRef, setWorkspace, showSession, dispatch }
}
