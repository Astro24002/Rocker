import { useCallback, useEffect, useRef, useState } from "react"
import type { HostSaveRequest, RockerBridge, SessionLaunchRequest } from "../../../electron/ipc/bridge-contract"
import type { CommandActions } from "../../features/commands/command-registry"
import { insertHorizontalSplit } from "../../features/terminal/layout"
import {
  activateSession, isSftpSession, isSshSession,
  openSession, patchSession, sessionKind, type TerminalWorkspaceState, type WorkspaceSession, type WorkspaceSessionPatch
} from "../../features/terminal/session-state"
import { recentSessionIds, recordSessionFocus, removeRecentSession, type RecentSessionState } from "../../features/sessions/recent-sessions"
import { useI18n } from "../../i18n"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"
import type { HostProfile } from "../types"
import type { useSessionOpens } from "../bootstrap/use-session-opens"

interface Options {
  bridge: RockerBridge
  navigation: WorkspaceNavigation
  hosts: HostProfile[]
  sshAvailable: boolean
  workspaceHydrated: boolean
  opens: Pick<ReturnType<typeof useSessionOpens>, "enqueue" | "discard">
  forget: (id: string) => void
  directoryFor(id: string, host: string, generation: number): string | undefined
  hasForwarding(hostId: string): boolean | undefined
}

export function useSessionActions({ bridge, navigation, hosts, sshAvailable, workspaceHydrated, opens, forget, directoryFor, hasForwarding }: Options) {
  const { workspaceRef, showSession, setWorkspace, dispatch: navigate } = navigation
  const { enqueue, discard } = opens
  const { t } = useI18n()
  const [sessionLaunches, setSessionLaunches] = useState<SessionLaunchRequest[]>([])
  const [recentSessionState, setRecentSessionState] = useState<RecentSessionState>({})
  const checkingClose = useRef(new Set<string>())
  const firstLoginId = useRef<string | undefined>(undefined)

  const cancelFirstLogin = () => {
    const id = firstLoginId.current
    if (!id) return
    firstLoginId.current = undefined
    discard(id)
    forget(id)
    void bridge.sessions.close(id).catch(() => undefined)
    navigate({ type: "close", id })
  }

  const firstLogin = async (request: HostSaveRequest) => {
    if (!sshAvailable || firstLoginId.current) throw new Error("SSH unavailable")
    const id = crypto.randomUUID()
    firstLoginId.current = id
    const { profile } = request
    try {
      await new Promise<void>((resolve, reject) => {
        enqueue(id, { hostId: profile.id, firstLogin: { request, resolve, reject } })
        showSession(current => openSession(current, { id, hostId: profile.id, label: profile.name, kind: "ssh" }))
      })
      if (firstLoginId.current === id) firstLoginId.current = undefined
    } catch (reason) {
      if (firstLoginId.current === id) {
        firstLoginId.current = undefined
        discard(id)
        forget(id)
        navigate({ type: "close", id })
        navigate({ type: "navigate", destination: "hosts" })
      }
      throw reason
    }
  }

  const activateExistingSession = useCallback((sessionOrId: WorkspaceSession | string): void => {
    const sessionId = typeof sessionOrId === "string" ? sessionOrId : sessionOrId.id
    const session = workspaceRef.current.sessions.find((candidate) => candidate.id === sessionId)
    if (!session) return
    showSession((current) => activateSession(current, sessionId))
    setRecentSessionState((current) => recordSessionFocus(current, sessionId))
  }, [showSession, workspaceRef])

  const queueSessionOpen = useCallback((host: HostProfile, label: string | ((current: TerminalWorkspaceState) => string), options: { forceNewConnection?: boolean } = {}): void => {
    if (!sshAvailable) return
    const sessionId = crypto.randomUUID()
    enqueue(sessionId, { hostId: host.id, forceNewConnection: options.forceNewConnection })
    showSession((current) => openSession(current, { id: sessionId, hostId: host.id, label: typeof label === "string" ? label : label(current), kind: "ssh" }))
  }, [sshAvailable, enqueue, showSession])

  const openSftpSession = useCallback((host: HostProfile, initial: { label?: string; path?: string } = {}): void => {
    navigate({ type: "sftpPane", source: { id: crypto.randomUUID(), hostId: host.id, label: initial.label ?? host.name, path: initial.path } })
  }, [navigate])

  const openHostForwardingFromHost = useCallback((host: HostProfile): void => {
    navigate({ type: "forwarding", hostId: host.id })
  }, [navigate])

  const patchWorkspaceSession = useCallback((sessionId: string, patch: WorkspaceSessionPatch): void => {
    setWorkspace((current) => patchSession(current, sessionId, patch))
  }, [setWorkspace])

  useEffect(() => {
    let active = true
    const unsubscribeLaunch = bridge.events.onSessionLaunch((request) => {
      if (active) setSessionLaunches((current) => [...current, { ...request }])
    })
    return () => { active = false; unsubscribeLaunch() }
  }, [bridge])

  useEffect(() => {
    if (!workspaceHydrated || sessionLaunches.length === 0) return
    const request = sessionLaunches[0]
    if (request.kind === "pf") {
      navigate({ type: "forwarding", hostId: request.hostId })
      setSessionLaunches(current => current[0] === request ? current.slice(1) : current)
      return
    }
    if (!sshAvailable) return
    let cancelled = false
    void (async () => {
      try {
        const availableHosts = await bridge.hosts.list()
        if (cancelled) return
        const host = availableHosts.find((candidate) => candidate.id === request.hostId)
        if (!host) return
        if (request.kind === "sftp") {
          openSftpSession(host, { label: request.label, path: request.path })
          return
        }
        queueSessionOpen(host, request.label ?? host.name, { forceNewConnection: true })
      } catch {
        // A failed launch must not start an unconfigured connection or block later requests.
      } finally {
        if (!cancelled) setSessionLaunches((current) => current[0] === request ? current.slice(1) : current)
      }
    })()
    return () => { cancelled = true }
  }, [bridge, sshAvailable, workspaceHydrated, sessionLaunches, navigate, openSftpSession, queueSessionOpen])

  const connectHost = (host: HostProfile): void => {
    if (!sshAvailable) return
    const existing = recentSessionIds(recentSessionState, workspaceRef.current.sessions)
      .map((sessionId) => workspaceRef.current.sessions.find((session) => session.id === sessionId))
      .find((session) => isSshSession(session) && session.hostId === host.id && session.state !== "closing")
      ?? workspaceRef.current.sessions.find((session) => isSshSession(session) && session.hostId === host.id && session.state !== "closing")
    if (existing) {
      activateExistingSession(existing.id)
      return
    }
    queueSessionOpen(host, host.name)
  }

  const openNewHostSession = (host: HostProfile): void => {
    queueSessionOpen(host, (current) => {
      const labels = new Set(current.sessions.filter((session) => isSshSession(session) && session.hostId === host.id).map((session) => session.label))
      if (!labels.has(host.name)) return host.name
      let suffix = 1
      while (labels.has(`${host.name}(${suffix})`)) suffix += 1
      return `${host.name}(${suffix})`
    })
  }

  const openHostForwarding = useCallback((session: WorkspaceSession): void => {
    if (!workspaceRef.current.sessions.some((candidate) => candidate.id === session.id)) return
    const host = hosts.find((candidate) => candidate.id === session.hostId)
    if (host) openHostForwardingFromHost(host)
  }, [hosts, openHostForwardingFromHost, workspaceRef])

  const duplicateSession = (session: WorkspaceSession, forceNewConnection = false, split = false): void => {
    if (!sshAvailable || sessionKind(session) !== "ssh") return
    const host = hosts.find((candidate) => candidate.id === session.hostId)
    if (!host) return
    const sessionId = crypto.randomUUID()
    enqueue(sessionId, { hostId: host.id, forceNewConnection })
    showSession((current) => {
      const match = /^(.*?) ?\((\d+)\)$/.exec(session.label)
      const baseLabel = match?.[1] ?? session.label
      let suffix = match ? Number(match[2]) + 1 : 1
      const labels = new Set(current.sessions.filter((candidate) => isSshSession(candidate) && candidate.hostId === session.hostId).map((candidate) => candidate.label))
      while (labels.has(`${baseLabel} (${suffix})`) || labels.has(`${baseLabel}(${suffix})`)) suffix += 1
      const opened = openSession(current, {
        id: sessionId,
        hostId: session.hostId,
        label: split ? `${session.label} split` : `${baseLabel} (${suffix})`,
        kind: "ssh"
      })
      if (!split) return opened
      const layout = current.layout ?? { kind: "leaf" as const, sessionId: current.activeSessionId ?? session.id }
      return { ...opened, layout: insertHorizontalSplit(layout, session.id, sessionId) }
    })
  }

  const renameTerminalSession = (session: WorkspaceSession): void => {
    const label = window.prompt("Rename session", session.label)?.trim()
    if (!label) return
    setWorkspace((current) => ({
      ...current,
      sessions: current.sessions.map((candidate) => candidate.id === session.id ? { ...candidate, label } : candidate)
    }))
  }

  const closeTerminalSession = async (session: WorkspaceSession): Promise<void> => {
    if (checkingClose.current.has(session.id)) return
    if (isSshSession(session)) {
      checkingClose.current.add(session.id)
      try {
        // A queued SSH open must be discarded synchronously when it has no file view.
        const tasks = session.files ? await bridge.sftp.listTransfers(session.files.id).catch(() => undefined) : []
        const latest = workspaceRef.current.sessions.find(item => item.id === session.id)
        if (!isSshSession(latest) || latest.files?.id !== session.files?.id || latest.channelGeneration !== session.channelGeneration) return
        const active = tasks?.some(task => task.status === "running" || task.status === "queued") || latest.files?.activeTransferCount
        const forwarding = hasForwarding(latest.hostId)
        const warnings = [active && t("sidebar.keepFiles"), forwarding && t("sidebar.keepForwarding"),
          (!tasks || forwarding === undefined) && t("sidebar.activityUnavailable")].filter(Boolean)
        if (warnings.length && !window.confirm([t("sidebar.closeTerminal").replace("{name}", latest.label), ...warnings].join("\n"))) return
      } finally {
        checkingClose.current.delete(session.id)
      }
    }
    const kind = sessionKind(session)
    if (kind === "sftp") {
      const transfers = await bridge.sftp.listTransfers(session.id).catch(() => [])
      const activeTransfers = transfers.filter((transfer) => transfer.status === "queued" || transfer.status === "running")
      if (activeTransfers.length > 0) {
        const continueInBackground = window.confirm(
          t("session.sftp.closeWithTransfersPrompt").replace("{count}", String(activeTransfers.length))
        )
        if (!continueInBackground) {
          await Promise.allSettled(activeTransfers.map((transfer) => bridge.sftp.cancelTransfer(transfer.id)))
        }
      }
    }
    discard(session.id)
    forget(session.id)
    setRecentSessionState((current) => removeRecentSession(current, session.id))
    if (kind === "ssh") void bridge.sessions.close(session.id).catch(() => undefined)
    if (kind === "sftp") void bridge.sftp.close(session.id).catch(() => undefined)
    navigate({ type: "close", id: session.id })
  }

  const actions: CommandActions["session"] = {
    activate: activateExistingSession,
    reconnect: (session) => sshAvailable && sessionKind(session) === "ssh" ? bridge.sessions.reconnect(session.id) : undefined,
    rename: renameTerminalSession,
    duplicate: (session) => duplicateSession(session),
    duplicateWindow: (session) => sshAvailable ? bridge.sessions.duplicateInNewWindow({
      hostId: session.hostId,
      kind: session.kind ?? "ssh",
      label: session.label,
      ...(isSftpSession(session) ? { path: session.browser.path } : {})
    }) : undefined,
    splitHorizontal: (session) => duplicateSession(session, false, true),
    close: closeTerminalSession,
    sftp: (session) => {
      const owner = workspaceRef.current.sessions.find(item => item.id === session.id)
      if (!isSshSession(owner) || owner.state === "closing") return
      const host = hosts.find(candidate => candidate.id === owner.hostId)
      if (!host) return
      const path = owner.files?.browser.path ?? (owner.state === "connected" ? directoryFor(owner.id, host.host, owner.channelGeneration) : undefined)
      navigate({ type: "files", ownerId: owner.id, id: owner.files?.id ?? crypto.randomUUID(), path: path ?? "." })
    },
    closeSftp: async (session) => {
      if (!isSshSession(session) || !session.files || checkingClose.current.has(session.id)) return
      const id = session.files.id
      checkingClose.current.add(session.id)
      try {
        const tasks = await bridge.sftp.listTransfers(id).catch(() => undefined)
        const latest = workspaceRef.current.sessions.find(item => item.id === session.id)
        if (!isSshSession(latest) || latest.files?.id !== id) return
        const busy = latest.files.activeTransferCount || tasks?.some(task => task.status === "running" || task.status === "queued")
        if ((!tasks || busy) && !window.confirm(t("session.sftp.closeViewPrompt"))) return
        void bridge.sftp.close(id).catch(() => undefined)
        navigate({ type: "closeFiles", ownerId: session.id, id })
      } finally {
        checkingClose.current.delete(session.id)
      }
    },
    portForwarding: openHostForwarding
  }
  return {
    actions, recentSessionState, activateExistingSession, closeTerminalSession, openSftpSession,
    openHostForwardingFromHost, openNewHostSession, connectHost, patchWorkspaceSession, firstLogin, cancelFirstLogin
  }
}
