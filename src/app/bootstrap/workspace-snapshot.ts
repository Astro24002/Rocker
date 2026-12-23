import { removeSessionFromLayout, visibleSessionIds, type TerminalLayout } from "../../features/terminal/layout"
import {
  activateSession, applyTerminalState, createTerminalWorkspaceState,
  isSftpSession, isSshSession, openSession, type TerminalWorkspaceState
} from "../../features/terminal/session-state"
import type { HostProfile, StoredWorkspaceSession, StoredWorkspaceWindow } from "../types"

interface RestoredWorkspace {
  workspace: TerminalWorkspaceState
  pending: Array<{ sessionId: string; hostId: string; restorePriority: "active" | "background" }>
  restoreActiveSessionId?: string
  forwardingHostId?: string
}

export function restoreWorkspace(snapshot: StoredWorkspaceWindow, hosts: readonly Pick<HostProfile, "id">[], hostsKnown = true): RestoredWorkspace {
  const availableHostIds = new Set(hosts.map((host) => host.id))
  const seenSessionIds = new Set<string>()
  const fileHosts = new Set<string>()
  const restorableSessionIds: string[] = []
  let workspace = createTerminalWorkspaceState()
  let forwardingHostId: string | undefined

  for (const stored of snapshot.sessions) {
    if (seenSessionIds.has(stored.sessionId)) continue
    seenSessionIds.add(stored.sessionId)
    const kind = stored.kind ?? "ssh"
    if (kind === "sftp") {
      // Older snapshots can have multiple file pages for a host. Keep extras reachable separately.
      workspace = openSession(workspace, { id: stored.sessionId, hostId: stored.hostId, label: stored.label,
        kind, path: stored.path ?? "/", detached: fileHosts.has(stored.hostId) })
      fileHosts.add(stored.hostId)
      continue
    }
    if (kind === "pf") {
      if (stored.sessionId === snapshot.activeSessionId) forwardingHostId = stored.hostId
      continue
    }
    workspace = openSession(workspace, {
      id: stored.sessionId,
      hostId: stored.hostId,
      label: stored.label,
      dimensions: validDimensions(stored.cols, stored.rows) ? { cols: stored.cols!, rows: stored.rows! } : undefined
    })
    const isAvailable = !hostsKnown || availableHostIds.has(stored.hostId)
    workspace = applyTerminalState(workspace, {
      kind: "state",
      sessionId: stored.sessionId,
      channelGeneration: 0,
      state: isAvailable ? "restoring" : "error",
      reason: isAvailable ? undefined : "configuration"
    })
    if (isAvailable) restorableSessionIds.push(stored.sessionId)
  }

  if (snapshot.activeSessionId && !forwardingHostId) workspace = activateSession(workspace, snapshot.activeSessionId)
  const restoreActiveSessionId = restorableSessionIds.includes(workspace.activeSessionId ?? "")
    ? workspace.activeSessionId
    : restorableSessionIds[0]
  const pending = restorableSessionIds.map((sessionId) => ({
    sessionId,
    hostId: workspace.sessions.find((session) => session.id === sessionId)!.hostId,
    restorePriority: sessionId === restoreActiveSessionId ? "active" as const : "background" as const
  }))
  const layout = normalizeLayout(snapshot.layout, new Set(workspace.sessions.map((session) => session.id)))

  return { workspace: { ...workspace, layout }, pending, restoreActiveSessionId, forwardingHostId }
}

function normalizeLayout(layout: TerminalLayout | undefined, sessionIds: Set<string>): TerminalLayout | undefined {
  let normalized = layout
  for (const sessionId of layout ? visibleSessionIds(layout) : []) {
    if (!sessionIds.has(sessionId)) normalized = normalized ? removeSessionFromLayout(normalized, sessionId) : undefined
  }
  return normalized
}

export function serializeWorkspace(workspace: TerminalWorkspaceState, unsaved?: ReadonlySet<string>): {
  activeSessionId?: string
  sessions: StoredWorkspaceSession[]
  layout?: TerminalLayout
} {
  const sessions: StoredWorkspaceSession[] = []
  for (const session of workspace.sessions) {
    if (unsaved?.has(session.id)) continue
    if (isSshSession(session)) {
      if (session.dimensions && validDimensions(session.dimensions.cols, session.dimensions.rows)) {
        sessions.push({ sessionId: session.id, hostId: session.hostId, label: session.label, cols: session.dimensions.cols, rows: session.dimensions.rows })
      }
    } else if (isSftpSession(session)) {
      sessions.push({ sessionId: session.id, hostId: session.hostId, label: session.label, kind: "sftp", path: session.browser.path })
    }
  }
  const sessionIds = new Set(sessions.map((session) => session.sessionId))
  return {
    activeSessionId: workspace.activeSessionId && sessionIds.has(workspace.activeSessionId) ? workspace.activeSessionId : undefined,
    sessions,
    layout: normalizeLayout(workspace.layout, sessionIds)
  }
}

function validDimensions(cols: unknown, rows: unknown): boolean {
  return typeof cols === "number" && Number.isInteger(cols) && cols >= 1 && cols <= 1_000 && typeof rows === "number" && Number.isInteger(rows) && rows >= 1 && rows <= 1_000
}
