import { useCallback, useReducer, useRef } from "react"
import {
  activateSession, attachFiles, closeSession, createTerminalWorkspaceState, isPortForwardingSession, isSftpSession, isSshSession, openSession,
  type TerminalWorkspaceState, type WorkspaceSession
} from "../../features/terminal/session-state"

export type NavKey = "hosts" | "sftp" | "port-forwarding" | "connections" | "settings"
export type WorkspaceNavKey = NavKey | "terminal" | "host-sftp" | "session-sftp" | "host-port-forwarding"
type WorkspaceUpdate = (current: TerminalWorkspaceState) => TerminalWorkspaceState
export type PaneSide = "left" | "right"
export type PaneSource = "local" | "hosts" | { id: string }
export type SftpPanes = Record<PaneSide, PaneSource>
const initialPanes: SftpPanes = { left: "local", right: "hosts" }

interface NavigationState {
  workspace: TerminalWorkspaceState
  panes?: SftpPanes
  // Only workspace.activeSessionId identifies a session. Never store a second route ID or kind.
  destination: NavKey | "session" | "files" | { hostId: string; restored?: boolean }
}

type NavigationAction =
  | { type: "navigate"; destination: NavKey }
  | { type: "forwarding"; hostId: string }
  | { type: "sftpPane"; side?: PaneSide; source: "local" | "hosts" | { id: string; hostId: string; label: string; path?: string } }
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

function visiblePanes(state: NavigationState): SftpPanes {
  if (state.destination === "sftp") return state.panes ?? initialPanes
  const session = selectedSession(state.workspace)
  if (state.destination !== "session" || !isSftpSession(session) || session.detached) return initialPanes
  const panes = state.panes
  if (panes && Object.values(panes).some(source => typeof source === "object" && source.id === session.id)) return panes
  return { left: "local", right: { id: session.id } }
}

function selectPane(state: NavigationState, action: Extract<NavigationAction, { type: "sftpPane" }>): NavigationState {
  const side = action.side ?? "right"
  const other = side === "left" ? "right" : "left"
  const panes = action.side ? visiblePanes(state) : initialPanes
  const peer = panes[other]
  let workspace = state.workspace
  const input = action.source
  let source: PaneSource
  if (typeof input === "object") {
    const page = workspace.sessions.find(entry => isSftpSession(entry) && !entry.detached && entry.hostId === input.hostId)
    if (!page) workspace = openSession(workspace, { ...input, kind: "sftp" })
    source = { id: page?.id ?? input.id }
  } else source = input
  // A window has one local browser and one independent page per host. Re-selecting
  // the opposite endpoint swaps the panes without opening a second connection.
  const swap = source === "local" && peer === "local" || typeof source === "object" && typeof peer === "object" && peer.id === source.id
  const next = { ...panes, [side]: source, [other]: swap ? panes[side] : peer }
  const selected = typeof source === "object" ? source : next[other]
  if (typeof selected === "object") return { workspace: activateSession(workspace, selected.id), panes: next, destination: "session" }
  return { workspace, panes: next, destination: "sftp" }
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
    case "navigate": {
      if (action.destination !== "sftp") return { ...state, destination: action.destination }
      // Preserve a custom two-pane arrangement when returning from another tool.
      if (state.panes && state.panes.left !== "local") {
        const sources = Object.values(state.panes)
        const page = sources.find(source => typeof source === "object" && source.id === state.workspace.activeSessionId)
          ?? sources.find(source => typeof source === "object")
        if (typeof page === "object") return { ...state, workspace: activateSession(state.workspace, page.id), destination: "session" }
        return { ...state, destination: "sftp" }
      }
      return { ...state, panes: undefined, destination: "sftp" }
    }
    case "sftpPane":
      return selectPane(state, action)
    case "files": {
      const workspace = attachFiles(state.workspace, action.ownerId, action.id, action.path)
      return workspace === state.workspace ? state : { ...state, workspace, destination: "files" }
    }
    case "closeFiles": {
      const owner = state.workspace.sessions.find(session => session.id === action.ownerId)
      if (!isSshSession(owner) || owner.files?.id !== action.id) return state
      const sessions = state.workspace.sessions.map(session => session === owner ? { ...owner, files: undefined } : session)
      const visible = state.destination === "files" && state.workspace.activeSessionId === owner.id
      return { ...state, workspace: { ...state.workspace, sessions }, destination: visible ? "session" : state.destination }
    }
    case "forwarding":
      return typeof state.destination === "object" && state.destination.hostId === action.hostId
        ? state : { ...state, destination: { hostId: action.hostId } }
    case "update":
    case "showSession": {
      const workspace = action.update(state.workspace)
      const destination = action.type === "showSession" ? "session" : state.destination
      return workspace === state.workspace && destination === state.destination ? state : { ...state, workspace, destination }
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
        return { ...state, workspace: { ...workspace, sessions, activeSessionId: current ? files.id : workspace.activeSessionId },
          destination: current && state.destination === "files" ? "session" : state.destination }
      }
      if (state.panes && isSftpSession(owner) && !owner.detached) {
        const panes = state.panes
        const side = (["left", "right"] as const).find(key => {
          const source = panes[key]
          return typeof source === "object" && source.id === action.id
        })
        if (side) {
          const peer = panes[side === "left" ? "right" : "left"]
          const remaining = { ...panes, [side]: "hosts" as const }
          if (state.destination !== "session" || state.workspace.activeSessionId !== action.id) return { ...state, workspace, panes: remaining }
          return typeof peer === "object" ? { workspace: activateSession(workspace, peer.id), panes: remaining, destination: "session" }
            : { workspace, panes: remaining, destination: "sftp" }
        }
      }
      if (state.destination !== "session" || state.workspace.activeSessionId !== action.id) return { ...state, workspace }
      if (isSftpSession(owner) && !owner.detached) return { workspace, destination: "sftp" }
      if (isPortForwardingSession(selectedSession(state.workspace))) return { workspace, destination: "port-forwarding" }
      return { ...state, workspace, destination: workspace.activeSessionId ? "session" : "hosts" }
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
  return { ...selection, panes: visiblePanes(state), workspace: state.workspace, workspaceRef, activeNavigationRef, setWorkspace, showSession, dispatch }
}
