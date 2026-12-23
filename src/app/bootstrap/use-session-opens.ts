import { useCallback, useRef } from "react"
import type { HostSaveRequest, RockerBridge } from "../../../electron/ipc/bridge-contract"
import { applyTerminalState, attachChannel, isSshSession, type TerminalWorkspaceState } from "../../features/terminal/session-state"
import type { HostProfile, StoredWorkspaceWindow, TerminalDimensions, TerminalFailureReason, TerminalStateEvent } from "../types"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"
import { failureReasonFor } from "../failure-reason"
import { restoreWorkspace } from "./workspace-snapshot"

interface PendingTerminalOpen {
  firstLogin?: { request: HostSaveRequest; resolve(): void; reject(reason: unknown): void }
  hostId: string
  forceNewConnection?: boolean
  restorePriority?: "active" | "background"
}

interface RestoreAdmission {
  pendingSessionIds: Set<string>
}

interface RestoreRequest {
  snapshot: StoredWorkspaceWindow
  hosts: HostProfile[]
  hostsKnown: boolean
  sshAvailable: boolean
  isActive: () => boolean
}

export function useSessionOpens(bridge: RockerBridge, navigation: WorkspaceNavigation, sshAvailable: boolean, onConnected: () => void) {
  const { workspaceRef, dispatch: navigate, setWorkspace } = navigation
  const initialWorkspace = useRef(workspaceRef.current)
  const pendingOpens = useRef(new Map<string, PendingTerminalOpen>())
  const openingSessionIds = useRef(new Set<string>())
  const unsavedSessions = useRef(new Set<string>())
  const restoreAdmission = useRef<RestoreAdmission | undefined>(undefined)

  const enqueue = useCallback((sessionId: string, pending: PendingTerminalOpen) => {
    if (pending.firstLogin) unsavedSessions.current.add(sessionId)
    pendingOpens.current.set(sessionId, pending)
  }, [])

  const markSessionState = useCallback((sessionId: string, state: TerminalStateEvent["state"], reason?: TerminalFailureReason): void => {
    setWorkspace((current) => {
      const session = current.sessions.find((candidate) => candidate.id === sessionId)
      return isSshSession(session)
        ? applyTerminalState(current, {
            kind: "state",
            sessionId,
            channelGeneration: session.channelGeneration,
            state,
            reason
          })
        : current
    })
  }, [setWorkspace])

  const releaseRestoreAdmission = useCallback((sessionId: string): void => {
    const admission = restoreAdmission.current
    if (!admission || !admission.pendingSessionIds.delete(sessionId) || admission.pendingSessionIds.size > 0) return
    restoreAdmission.current = undefined
    void bridge.sessions.completeRestore().catch(() => undefined)
  }, [bridge])

  const openPendingSession = useCallback(async (sessionId: string, dimensions: TerminalDimensions, bypassCapabilityCheck = false): Promise<void> => {
    const pending = pendingOpens.current.get(sessionId)
    if (!pending || openingSessionIds.current.has(sessionId) || (!sshAvailable && !bypassCapabilityCheck)) return

    pendingOpens.current.delete(sessionId)
    openingSessionIds.current.add(sessionId)
    markSessionState(sessionId, pending.restorePriority ? "restoring" : "connecting")

    try {
      const request = bridge.sessions.open({
        ...(pending.firstLogin ? { firstLogin: pending.firstLogin.request } : {}),
        sessionId,
        hostId: pending.hostId,
        cols: dimensions.cols,
        rows: dimensions.rows,
        forceNewConnection: pending.forceNewConnection,
        restorePriority: pending.restorePriority
      })
      releaseRestoreAdmission(sessionId)
      const info = await request
      unsavedSessions.current.delete(sessionId)
      pending.firstLogin?.resolve()
      setWorkspace((current) => attachChannel(current, info))
      onConnected()
    } catch (error) {
      releaseRestoreAdmission(sessionId)
      if (pending.firstLogin) pending.firstLogin.reject(error)
      else markSessionState(sessionId, "error", failureReasonFor(error))
    } finally {
      openingSessionIds.current.delete(sessionId)
    }
  }, [bridge, sshAvailable, onConnected, setWorkspace, markSessionState, releaseRestoreAdmission])

  const handleTerminalResize = useCallback((sessionId: string, channelGeneration: number, dimensions: TerminalDimensions): void => {
    setWorkspace((current) => {
      const session = current.sessions.find((candidate) => candidate.id === sessionId)
      if (!isSshSession(session) || sameDimensions(session.dimensions, dimensions)) return current
      return {
        ...current,
        sessions: current.sessions.map((candidate) => candidate.id === sessionId ? { ...candidate, dimensions } : candidate)
      }
    })

    if (pendingOpens.current.has(sessionId)) {
      void openPendingSession(sessionId, dimensions)
      return
    }
    if (channelGeneration > 0) {
      void bridge.sessions.resize(sessionId, channelGeneration, dimensions.cols, dimensions.rows).catch(() => undefined)
    }
  }, [bridge, openPendingSession, setWorkspace])

  const discard = useCallback((sessionId: string) => {
    unsavedSessions.current.delete(sessionId)
    pendingOpens.current.get(sessionId)?.firstLogin?.reject(new Error("Cancelled"))
    pendingOpens.current.delete(sessionId)
    releaseRestoreAdmission(sessionId)
  }, [releaseRestoreAdmission])

  const beginAdmission = useCallback(async (sessionId: string): Promise<boolean> => {
    try {
      await bridge.sessions.beginRestore(sessionId)
      return true
    } catch {
      // Individual opens still carry active/background priority.
      return false
    }
  }, [bridge])

  const hydrate = useCallback(async ({ snapshot, hosts, hostsKnown, sshAvailable, isActive }: RestoreRequest) => {
    if (workspaceRef.current !== initialWorkspace.current) return
    const restored = restoreWorkspace(snapshot, hosts, hostsKnown)
    const admitted = sshAvailable && restored.restoreActiveSessionId && await beginAdmission(restored.restoreActiveSessionId)
    // A late response must never replace a new local session or open one after window teardown.
    if (!isActive() || workspaceRef.current !== initialWorkspace.current) {
      if (admitted) void bridge.sessions.completeRestore().catch(() => undefined)
      return
    }
    for (const { sessionId, hostId, restorePriority } of restored.pending) enqueue(sessionId, { hostId, restorePriority })
    if (admitted) restoreAdmission.current = { pendingSessionIds: new Set(restored.pending.map(entry => entry.sessionId)) }
    navigate({ type: "restore", workspace: restored.workspace, forwardingHostId: restored.forwardingHostId })
    return restored.workspace
  }, [beginAdmission, bridge, enqueue, navigate, workspaceRef])

  const resume = useCallback(async (restored: TerminalWorkspaceState | undefined, hosts: HostProfile[], isActive: () => boolean) => {
    const source = restored ?? workspaceRef.current
    const availableHostIds = new Set(hosts.map(host => host.id))
    for (const [sessionId, pending] of pendingOpens.current) {
      if (!pending.restorePriority || availableHostIds.has(pending.hostId)) continue
      discard(sessionId)
      markSessionState(sessionId, "error", "configuration")
      navigate({ type: "missingHost", id: sessionId })
    }
    const ids = [...pendingOpens.current.keys()]
    if (!ids.length) return
    if (!restoreAdmission.current) {
      const activeId = source.activeSessionId && ids.includes(source.activeSessionId) ? source.activeSessionId : ids[0]
      const admitted = await beginAdmission(activeId)
      // Sessions can close while the main process is admitting the batch.
      const remaining = new Set(ids.filter(id => pendingOpens.current.has(id)))
      if (!isActive() || !remaining.size) {
        if (admitted) void bridge.sessions.completeRestore().catch(() => undefined)
        return
      }
      if (admitted) restoreAdmission.current = { pendingSessionIds: remaining }
    }
    for (const id of ids) {
      const session = source.sessions.find(candidate => candidate.id === id)
      const dimensions = isSshSession(session) ? session.dimensions : undefined
      void openPendingSession(id, dimensions ?? { cols: 120, rows: 40 }, true)
    }
  }, [beginAdmission, bridge, discard, markSessionState, navigate, openPendingSession, workspaceRef])

  return { enqueue, discard, hydrate, resume, handleTerminalResize, unsavedSessions }
}

function sameDimensions(left: TerminalDimensions | undefined, right: TerminalDimensions): boolean {
  return left?.cols === right.cols && left.rows === right.rows
}
