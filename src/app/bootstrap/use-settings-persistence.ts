import { useCallback, useEffect, useRef, useState } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import { useI18n } from "../../i18n"
import { normalizeSidebarWidth } from "../../shared/sidebar-width"
import { clampTerminalFontSize, defaultSettings } from "../preferences"
import type { AppSettings, HostProfile } from "../types"

type SettingsKey = keyof AppSettings
type SettingsVersionSnapshot = Partial<Record<SettingsKey, number>>

interface PendingSettingsWrite {
  update: Partial<AppSettings>
  versions: SettingsVersionSnapshot
  mutationVersion: number
  statusVersion: number
}

const settingsKeys: SettingsKey[] = [
  'copyOnSelect', 'brightBold', 'terminalType', 'highlightKeywords', 'keywordColors', 'detectHostOs', 'keepaliveSeconds',
  "locale",
  "sidebarWidth",
  "sidebarFontSize",
  "globalThemeId",
  "hostThemeOverrides",
  "hostSort",
  "hostFavoritesOnly",
  "connectionsTab",
  "terminalFont",
  "terminalFontSize",
  "scrollback",
  "cursorStyle",
  "cursorBlink",
  "terminalBell",
  "connectionTimeout",
  "autoReconnect",
  "reconnectMode",
  "restorePreviousWorkspace",
  "confirmMultilinePaste",
  "bindAddress"
]

const terminalAppearanceKeys: SettingsKey[] = [
  "terminalFont",
  "terminalFontSize",
  "scrollback",
  "cursorStyle",
  "cursorBlink",
  "terminalBell"
]

export function useSettingsPersistence(
  bridge: RockerBridge, settingsMutationsAvailable: boolean, setHosts: (hosts: HostProfile[]) => void, refreshHostKeys: () => Promise<void>
) {
  const { setLocale } = useI18n()
  const localeSetter = useRef(setLocale)
  localeSetter.current = setLocale
  const [settings, setSettings] = useState<AppSettings>(defaultSettings)
  const [settingsPersistenceFailed, setSettingsPersistenceFailed] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const stored = Number(localStorage.getItem("rocker.sidebarWidth") ?? defaultSettings.sidebarWidth)
    return normalizeSidebarWidth(Number.isFinite(stored) ? stored : defaultSettings.sidebarWidth)
  })

  const settingsRef = useRef(settings)
  const pendingAppearanceUpdate = useRef<Partial<AppSettings>>({})
  const settingsPersistTimer = useRef<number | undefined>(undefined)
  const settingsFieldVersions = useRef<SettingsVersionSnapshot>({})
  const dirtySettingsKeys = useRef(new Set<SettingsKey>())
  const settingsMutationVersion = useRef(0)
  const settingsWriteQueue = useRef<PendingSettingsWrite[]>([])
  const settingsWriteInFlight = useRef<PendingSettingsWrite | undefined>(undefined)
  const latestSettingsStatusVersion = useRef(0)
  const bootstrapMounted = useRef(true)
  settingsRef.current = settings

  const applySnapshot = useCallback((incoming: AppSettings, versions = settingsFieldVersions.current) => {
    const next = mergeSettingsSnapshot(settingsRef.current, incoming, versions, settingsFieldVersions.current, dirtySettingsKeys.current)
    settingsRef.current = next
    setSettings(next)
    localeSetter.current(next.locale)
    setSidebarWidth(normalizeSidebarWidth(next.sidebarWidth))
    return next
  }, [])
  const beginRetry = useCallback(() => ({
    versions: { ...settingsFieldVersions.current }, statusVersion: ++latestSettingsStatusVersion.current
  }), [])
  const finishRetry = useCallback((retry: ReturnType<typeof beginRetry> | undefined, failed: boolean) => {
    if (retry?.statusVersion === latestSettingsStatusVersion.current) setSettingsPersistenceFailed(failed)
  }, [])

  const pumpSettingsWrites = useCallback((): void => {
    if (settingsWriteInFlight.current) return
    const write = settingsWriteQueue.current.shift()
    if (!write) return
    settingsWriteInFlight.current = write
    void bridge.settings.update(write.update)
      .then((persisted) => {
        if (!bootstrapMounted.current) return
        const nextSettings = mergeSettingsResponse(
          settingsRef.current,
          persisted,
          write.update,
          write.versions,
          settingsFieldVersions.current,
          dirtySettingsKeys.current
        )
        settingsRef.current = nextSettings
        setSettings(nextSettings)
        for (const key of Object.keys(write.update) as SettingsKey[]) {
          if (write.versions[key] === settingsFieldVersions.current[key]) dirtySettingsKeys.current.delete(key)
        }
        if (write.statusVersion === latestSettingsStatusVersion.current && write.mutationVersion === settingsMutationVersion.current) {
          setSettingsPersistenceFailed(false)
        }
      })
      .catch(() => {
        if (bootstrapMounted.current && write.statusVersion === latestSettingsStatusVersion.current && write.mutationVersion === settingsMutationVersion.current) {
          setSettingsPersistenceFailed(true)
        }
      })
      .finally(() => {
        if (settingsWriteInFlight.current === write) settingsWriteInFlight.current = undefined
        pumpSettingsWrites()
      })
  }, [bridge])

  const queueSettingsWrite = useCallback((update: Partial<AppSettings>): void => {
    const write: PendingSettingsWrite = {
      update: { ...update },
      versions: { ...settingsFieldVersions.current },
      mutationVersion: settingsMutationVersion.current,
      statusVersion: ++latestSettingsStatusVersion.current
    }
    settingsWriteQueue.current.push(write)
    pumpSettingsWrites()
  }, [pumpSettingsWrites])

  useEffect(() => {
    bootstrapMounted.current = true
    return () => {
      bootstrapMounted.current = false
      if (settingsPersistTimer.current !== undefined) {
        window.clearTimeout(settingsPersistTimer.current)
        settingsPersistTimer.current = undefined
      }
      const pending = pendingAppearanceUpdate.current
      pendingAppearanceUpdate.current = {}
      if (Object.keys(pending).length > 0) queueSettingsWrite(pending)
    }
  }, [queueSettingsWrite])

  const applyLocalSettingsUpdate = (update: Partial<AppSettings>): AppSettings => {
    if (Object.keys(update).length === 0) return settingsRef.current
    const mutationVersion = ++settingsMutationVersion.current
    for (const key of Object.keys(update) as SettingsKey[]) {
      settingsFieldVersions.current[key] = mutationVersion
      dirtySettingsKeys.current.add(key)
    }
    const nextSettings = { ...settingsRef.current, ...update }
    settingsRef.current = nextSettings
    setSettings(nextSettings)
    return nextSettings
  }

  const changeSidebarWidth = (width: number): void => {
    if (!settingsMutationsAvailable) return
    const next = normalizeSidebarWidth(width)
    localStorage.setItem("rocker.sidebarWidth", String(next))
    setSidebarWidth(next)
    applyLocalSettingsUpdate({ sidebarWidth: next })
    queueSettingsWrite({ sidebarWidth: next })
  }

  const updateSettings = (update: Partial<AppSettings>): void => {
    const appearanceUpdate = pickTerminalAppearanceUpdate(update)
    const nonAppearanceUpdate = omitTerminalAppearanceUpdate(update)
    if (!settingsMutationsAvailable && Object.keys(appearanceUpdate).length === 0) return

    const acceptedUpdate = settingsMutationsAvailable ? { ...nonAppearanceUpdate, ...appearanceUpdate } : appearanceUpdate
    applyLocalSettingsUpdate(acceptedUpdate)
    if (!settingsMutationsAvailable) return
    if (Object.keys(nonAppearanceUpdate).length > 0) queueSettingsWrite(nonAppearanceUpdate)
    if (Object.keys(appearanceUpdate).length === 0) return
    // The separate settings window can be closed immediately after a change.
    if (bridge.app.settingsPage) return queueSettingsWrite(appearanceUpdate)

    pendingAppearanceUpdate.current = { ...pendingAppearanceUpdate.current, ...appearanceUpdate }
    if (settingsPersistTimer.current !== undefined) window.clearTimeout(settingsPersistTimer.current)
    settingsPersistTimer.current = window.setTimeout(() => {
      settingsPersistTimer.current = undefined
      const pending = pendingAppearanceUpdate.current
      pendingAppearanceUpdate.current = {}
      if (Object.keys(pending).length === 0) return
      queueSettingsWrite(pending)
    }, 300)
  }

  const refreshConfigurationAfterImport = useCallback((): void => {
    if (settingsPersistTimer.current !== undefined) {
      window.clearTimeout(settingsPersistTimer.current)
      settingsPersistTimer.current = undefined
    }
    pendingAppearanceUpdate.current = {}
    settingsWriteQueue.current = []
    const importMutationVersion = ++settingsMutationVersion.current
    for (const key of settingsKeys) settingsFieldVersions.current[key] = importMutationVersion
    dirtySettingsKeys.current.clear()
    latestSettingsStatusVersion.current += 1

    void Promise.all([bridge.hosts.list(), bridge.settings.get()]).then(([importedHosts, importedSettings]) => {
      if (!bootstrapMounted.current) return
      settingsRef.current = importedSettings
      setHosts(importedHosts)
      setSettings(importedSettings)
      setLocale(importedSettings.locale)
      localStorage.setItem("rocker.sidebarWidth", String(normalizeSidebarWidth(importedSettings.sidebarWidth)))
      setSidebarWidth(normalizeSidebarWidth(importedSettings.sidebarWidth))
      setSettingsPersistenceFailed(false)
      void refreshHostKeys()
    }).catch(() => {
      if (bootstrapMounted.current) setSettingsPersistenceFailed(true)
    })
  }, [bridge, refreshHostKeys, setHosts, setLocale])

  useEffect(() => bridge.settings.onChange?.(change => {
    if (change === "import") refreshConfigurationAfterImport()
    else applySnapshot(change)
  }), [bridge, refreshConfigurationAfterImport, applySnapshot])

  return {
    settings, settingsRef, settingsPersistenceFailed, sidebarWidth, changeSidebarWidth, updateSettings,
    refreshConfigurationAfterImport, applySnapshot, beginRetry, finishRetry
  }
}

function pickTerminalAppearanceUpdate(update: Partial<AppSettings>): Partial<AppSettings> {
  const appearance: Partial<AppSettings> = {}
  if (update.terminalFont !== undefined) appearance.terminalFont = update.terminalFont
  if (update.terminalFontSize !== undefined) appearance.terminalFontSize = clampTerminalFontSize(update.terminalFontSize)
  if (update.scrollback !== undefined) appearance.scrollback = update.scrollback
  if (update.cursorStyle !== undefined) appearance.cursorStyle = update.cursorStyle
  if (update.cursorBlink !== undefined) appearance.cursorBlink = update.cursorBlink
  if (update.terminalBell !== undefined) appearance.terminalBell = update.terminalBell
  return appearance
}

function omitTerminalAppearanceUpdate(update: Partial<AppSettings>): Partial<AppSettings> {
  const nonAppearance = { ...update }
  delete nonAppearance.terminalFont
  delete nonAppearance.terminalFontSize
  delete nonAppearance.scrollback
  delete nonAppearance.cursorStyle
  delete nonAppearance.cursorBlink
  delete nonAppearance.terminalBell
  return nonAppearance
}

function mergeSettingsResponse(
  current: AppSettings,
  persisted: AppSettings,
  update: Partial<AppSettings>,
  requestVersions: SettingsVersionSnapshot,
  currentVersions: SettingsVersionSnapshot,
  dirtyKeys: Set<SettingsKey>
): AppSettings {
  const requestedKeys = new Set(Object.keys(update) as SettingsKey[])
  const next = { ...current } as Record<SettingsKey, AppSettings[SettingsKey]>
  for (const key of settingsKeys) {
    if (isTerminalAppearanceKey(key) && !requestedKeys.has(key)) continue
    if (requestVersions[key] !== currentVersions[key]) continue
    if (!requestedKeys.has(key) && dirtyKeys.has(key)) continue
    next[key] = persisted[key]
  }
  return next as AppSettings
}

function mergeSettingsSnapshot(
  current: AppSettings,
  incoming: AppSettings,
  snapshotVersions: SettingsVersionSnapshot,
  currentVersions: SettingsVersionSnapshot,
  dirtyKeys: Set<SettingsKey>
): AppSettings {
  const next = { ...current } as Record<SettingsKey, AppSettings[SettingsKey]>
  for (const key of settingsKeys) {
    if (snapshotVersions[key] !== currentVersions[key] || dirtyKeys.has(key)) continue
    next[key] = incoming[key]
  }
  return next as AppSettings
}

function isTerminalAppearanceKey(key: SettingsKey): boolean {
  return terminalAppearanceKeys.includes(key)
}
