import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import type { BootstrapResourceName, HostKeyInventorySnapshot, RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { TerminalWorkspaceState } from "../../features/terminal/session-state"
import { bootstrapReducer, createBootstrapState, deriveBootstrapCapabilities, retryableBootstrapResources } from "../bootstrap-state"
import type { WorkspaceNavigation } from "../navigation/workspace-navigation"
import { defaultSettings } from "../preferences"
import type { ConnectionHistoryItem, HostProfile } from "../types"
import { useSessionOpens } from "./use-session-opens"
import { serializeWorkspace } from "./workspace-snapshot"
import { useSettingsPersistence } from "./use-settings-persistence"

export function useAppBootstrap(bridge: RockerBridge, navigation: WorkspaceNavigation) {
  const { workspace } = navigation
  const [hosts, setHosts] = useState<HostProfile[]>([])
  const [history, setHistory] = useState<ConnectionHistoryItem[]>([])
  const historyReadVersion = useRef(0)
  const [hostKeyInventory, setHostKeyInventory] = useState<HostKeyInventorySnapshot>({ entries: [], history: [] })
  const [hostKeyLoading, setHostKeyLoading] = useState(false)
  const [hostKeyLoadError, setHostKeyLoadError] = useState(false)
  const [bootstrapState, dispatchBootstrap] = useReducer(bootstrapReducer, undefined, createBootstrapState)
  const [workspaceHydrated, setWorkspaceHydrated] = useState(false)
  const workspaceWritable = useRef(false)
  const lastWorkspaceSnapshot = useRef<string | undefined>(undefined)
  const bootstrapMounted = useRef(true)
  const retryInFlight = useRef(false)
  const retryGeneration = useRef(0)
  const capabilities = useMemo(() => deriveBootstrapCapabilities(bootstrapState), [bootstrapState])
  const hostKeysAvailable = bootstrapState.phase !== "error" && bootstrapState.resources.hostKeys?.health.status !== undefined && bootstrapState.resources.hostKeys.health.status !== "blocked"

  useEffect(() => {
    bootstrapMounted.current = true
    retryGeneration.current += 1
    return () => {
      bootstrapMounted.current = false
      retryGeneration.current += 1
    }
  }, [])

  const refreshHostKeys = useCallback(async (): Promise<void> => {
    setHostKeyLoading(true)
    setHostKeyLoadError(false)
    try {
      const inventory = await bridge.hostKeys.list()
      if (!bootstrapMounted.current) return
      setHostKeyInventory(inventory)
    } catch {
      if (!bootstrapMounted.current) return
      setHostKeyLoadError(true)
      setHostKeyInventory({ entries: [], history: [] })
    } finally {
      if (bootstrapMounted.current) setHostKeyLoading(false)
    }
  }, [bridge])

  const preferences = useSettingsPersistence(bridge, capabilities.settingsWritable, setHosts, refreshHostKeys)
  const { settingsRef, applySnapshot, beginRetry, finishRetry } = preferences
  const refreshRecentHistory = useCallback(() => {
    const historyVersion = historyReadVersion.current
    void bridge.history.list().then((items) => {
      if (historyVersion === historyReadVersion.current) setHistory(items)
    }).catch(() => undefined)
  }, [bridge])
  const opens = useSessionOpens(bridge, navigation, capabilities.sshAvailable, refreshRecentHistory)
  const { hydrate, resume } = opens

  useEffect(() => {
    let cancelled = false

    const initialize = async (): Promise<void> => {
      dispatchBootstrap({ type: "load-start" })
      try {
        const snapshot = await bridge.bootstrap.load()
        if (cancelled) return

        const snapshotCapabilities = deriveBootstrapCapabilities(snapshot)
        workspaceWritable.current = !bridge.app.settingsPage && snapshotCapabilities.workspaceWritable
        dispatchBootstrap({ type: "load-success", snapshot })
        if (snapshot.hostKeys.health.status === "blocked") {
          setHostKeyInventory({ entries: [], history: [] })
          setHostKeyLoadError(true)
        } else {
          void refreshHostKeys()
        }

        const availableHosts = snapshot.hosts.health.status === "blocked" ? [] : snapshot.hosts.value ?? []
        const loadedHistory = snapshot.history.health.status === "blocked" ? [] : snapshot.history.value ?? []
        const storedSettings = snapshot.settings.health.status === "blocked" ? defaultSettings : snapshot.settings.value ?? defaultSettings
        const nextSettings = applySnapshot(storedSettings)
        setHosts(availableHosts)
        setHistory(loadedHistory)

        if (nextSettings.restorePreviousWorkspace && workspaceWritable.current && snapshot.workspace.value) {
          await hydrate({
            snapshot: snapshot.workspace.value, hosts: availableHosts, hostsKnown: snapshot.hosts.health.status !== "blocked",
            sshAvailable: snapshotCapabilities.sshAvailable, isActive: () => !cancelled
          })
        }
        if (!cancelled) setWorkspaceHydrated(true)
      } catch {
        if (!cancelled) {
          workspaceWritable.current = false
          dispatchBootstrap({ type: "load-error" })
          setHostKeyInventory({ entries: [], history: [] })
          setHostKeyLoadError(true)
        }
      }
    }

    void initialize()
    return () => { cancelled = true }
  }, [applySnapshot, bridge, hydrate, refreshHostKeys])

  useEffect(() => {
    if (!workspaceHydrated || !workspaceWritable.current) {
      lastWorkspaceSnapshot.current = undefined
      return
    }
    // Runtime-only transfer progress and unread flags must not write the same JSON on every tick.
    const snapshot = serializeWorkspace(workspace, opens.unsavedSessions.current)
    const key = JSON.stringify(snapshot)
    if (lastWorkspaceSnapshot.current === key) return
    lastWorkspaceSnapshot.current = key
    void bridge.workspace.save(snapshot).catch(() => {
      if (lastWorkspaceSnapshot.current === key) lastWorkspaceSnapshot.current = undefined
    })
  }, [bridge, bootstrapState.phase, workspace, workspaceHydrated])

  const retryBootstrap = useCallback(async (resources: BootstrapResourceName[]): Promise<void> => {
    if (resources.length === 0 || retryInFlight.current) return
    const selectedResources = retryableBootstrapResources(bootstrapState)
    if (selectedResources.length === 0) return
    const generation = retryGeneration.current
    const isActive = (): boolean => bootstrapMounted.current && retryGeneration.current === generation
    const settingsRetry = selectedResources.includes("settings") ? beginRetry() : undefined
    retryInFlight.current = true
    workspaceWritable.current = false
    dispatchBootstrap({ type: "retry-start", resources: selectedResources })

    try {
      const result = await bridge.bootstrap.retry(selectedResources)
      if (!isActive()) return
      const mergedResources = { ...bootstrapState.resources, ...result }
      const mergedCapabilities = deriveBootstrapCapabilities(mergedResources)
      let nextSettings = settingsRef.current
      if (result.settings) {
        const settingsBlocked = result.settings.health.status === "blocked"
        if (settingsBlocked) {
          finishRetry(settingsRetry, true)
        } else {
          nextSettings = applySnapshot(result.settings.value ?? defaultSettings, settingsRetry?.versions)
          finishRetry(settingsRetry, false)
        }
      }
      if (result.history) setHistory(result.history.health.status === "blocked" ? [] : result.history.value ?? [])
      if (result.hosts) setHosts(result.hosts.health.status === "blocked" ? [] : result.hosts.value ?? [])
      if (result.hostKeys) {
        if (result.hostKeys.health.status === "blocked") {
          setHostKeyInventory({ entries: [], history: [] })
          setHostKeyLoadError(true)
        } else {
          void refreshHostKeys()
        }
      }

      let restoredWorkspace: TerminalWorkspaceState | undefined
      const availableHosts = result.hosts?.health.status === "blocked" ? [] : result.hosts?.value ?? hosts
      if (!bridge.app.settingsPage && mergedCapabilities.workspaceWritable && result.workspace?.value && nextSettings.restorePreviousWorkspace) {
        restoredWorkspace = await hydrate({
          snapshot: result.workspace.value, hosts: availableHosts, isActive, sshAvailable: mergedCapabilities.sshAvailable,
          hostsKnown: mergedResources.hosts?.health.status !== undefined && mergedResources.hosts.health.status !== "blocked"
        })
        if (!isActive()) return
      }
      if (!bridge.app.settingsPage && mergedCapabilities.sshAvailable) {
        await resume(restoredWorkspace, availableHosts, isActive)
        if (!isActive()) return
      }
      if (bridge.app.settingsPage || (selectedResources.includes("workspace") && !result.workspace)) workspaceWritable.current = false
      else workspaceWritable.current = mergedCapabilities.workspaceWritable
      setWorkspaceHydrated(true)
      dispatchBootstrap({ type: "retry-success", resources: result })
    } catch {
      if (!isActive()) return
      if (selectedResources.includes("workspace")) workspaceWritable.current = false
      dispatchBootstrap({ type: "retry-error", resources: selectedResources })
    } finally {
      retryInFlight.current = false
    }
  }, [applySnapshot, beginRetry, bootstrapState, bridge, finishRetry, hosts, hydrate, refreshHostKeys, resume, settingsRef])

  return {
    hosts, setHosts, history, setHistory, historyReadVersion, hostKeyInventory, hostKeyLoading, hostKeyLoadError,
    refreshHostKeys, hostKeysAvailable, bootstrapState, capabilities, retryBootstrap, workspaceHydrated, opens,
    ...preferences
  }
}
