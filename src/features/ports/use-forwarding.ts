import { useCallback, useEffect, useRef, useState } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { DiscoveredPort, ForwardingProfileView } from "../../../electron/ports/types"

export function message(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason)
}

// One subscription per window. A refresh triggered by an event supersedes any older read.
export function useForwarding(bridge: RockerBridge, enabled: boolean, visible: boolean) {
  const [rows, setRows] = useState<ForwardingProfileView[]>([])
  const [running, setRunning] = useState(0)
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(true)
  const pending = useRef(new Set<string>())
  const [busy, setBusy] = useState(new Set<string>())
  const [logs, setLogs] = useState(new Map<string, string>())
  const revision = useRef(0)
  const activeHosts = useRef<Set<string> | undefined>(undefined)
  const hasForwarding = useCallback((hostId: string) => activeHosts.current?.has(hostId), [])
  const refresh = useCallback(async () => {
    const request = ++revision.current
    try {
      const [profiles, instances] = await Promise.all([bridge.ports.listOverview(), bridge.ports.list()])
      if (request !== revision.current) return
      const live = new Set(instances.filter(item => !item.profileId && item.status === "forwarding").map(item => item.id))
      for (const { runtime } of profiles) if (runtime?.status === "forwarding") live.add(runtime.id)
      const hosts = new Set<string>()
      const active = (status: string) => ["forwarding", "starting", "suspended"].includes(status)
      for (const item of instances) if (item.hostId && active(item.status)) hosts.add(item.hostId)
      for (const { profile, runtime } of profiles) if (runtime && active(runtime.status)) hosts.add(profile.hostId)
      activeHosts.current = hosts
      setRows(profiles)
      setRunning(live.size)
      setError(undefined)
    } catch (reason) {
      if (request === revision.current) {
        activeHosts.current = undefined
        setError(message(reason))
      }
    } finally {
      if (request === revision.current) setLoading(false)
    }
  }, [bridge])

  useEffect(() => {
    if (!enabled) return
    const unsubscribe = bridge.events.onForwardingEvent(refresh)
    window.addEventListener("focus", refresh)
    return () => {
      revision.current++
      unsubscribe()
      window.removeEventListener("focus", refresh)
    }
  }, [bridge, enabled, refresh])
  useEffect(() => { if (enabled) void refresh() }, [enabled, visible, refresh])
  // Operations can outlive a detail page. Never issue a second request on re-entry.
  async function perform(id: string, action: () => Promise<unknown>) {
    if (pending.current.has(id)) return false
    pending.current.add(id)
    setBusy(new Set(pending.current))
    try {
      await action()
      setLogs(current => {
        if (!current.has(id)) return current
        const next = new Map(current)
        next.delete(id)
        return next
      })
      return true
    } catch (reason) {
      setLogs(current => new Map(current).set(id, message(reason)))
      return false
    } finally {
      await refresh()
      pending.current.delete(id)
      setBusy(new Set(pending.current))
    }
  }
  return { rows, running, error, loading, refresh, busy, logs, perform, hasForwarding }
}

type Target = { hostId: string; restored?: boolean }
interface Discovery {
  target: Target
  services: DiscoveredPort[]
  busy?: "connecting" | "scanning"
  error?: string
}

// Owned by the window's navigation, not by a rendered row, tab, or terminal.
export function usePortDiscovery(bridge: RockerBridge, target?: Target) {
  const [state, setState] = useState<Discovery>()
  const scan = useRef<() => void>(() => undefined)
  useEffect(() => {
    if (!target) {
      setState(undefined)
      return
    }
    const workspaceId = crypto.randomUUID()
    let active = true
    let busy = false
    let opened = false
    let requested = false
    const release = () => void bridge.ports.closeWorkspace(workspaceId).catch(() => undefined)
    const run = async (discover: boolean) => {
      if (!active || busy) return
      busy = true
      requested = true
      setState({ target, services: [], busy: discover ? "scanning" : "connecting" })
      try {
        if (!opened) {
          await bridge.ports.openWorkspace(workspaceId, target.hostId)
          if (!active) return release()
          opened = true
        }
        const services = discover ? await bridge.ports.scan({ workspaceId }) : []
        if (active) setState({ target, services })
      } catch (reason) {
        if (active) setState({ target, services: [], error: message(reason) })
      } finally {
        busy = false
      }
    }
    scan.current = () => void run(true)
    // Reading a legacy PF snapshot must not silently authenticate.
    if (!target.restored) void run(false)
    return () => {
      active = false
      scan.current = () => undefined
      if (requested) release()
    }
  }, [bridge, target])
  const current = state?.target === target ? state : undefined
  return { services: current?.services ?? [], busy: current?.busy, error: current?.error, scan: () => scan.current() }
}
