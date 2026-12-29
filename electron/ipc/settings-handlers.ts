import { isHostSort, normalizeHostThemeOverrides } from "../storage/settings-store"
import { terminalSettingsPatch } from '../../src/shared/terminal-settings'
import type { AppSettings } from "../storage/types"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { assertCurrentOwner, currentOwnerForWebContents, isRecord } from "./guards"

export function notifySettingsChange(dependencies: IpcDependencies, senderId: number, change: AppSettings | "import"): void {
  for (const id of dependencies.windows.ownerWebContentsIds()) {
    if (id === senderId) continue
    const owner = dependencies.windows.currentOwnerForWebContents(id)
    if (owner) dependencies.windows.sendToOwner(owner, ipcChannels.settingsChanged, change)
  }
}

export function registerSettingsHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  handle(ipcChannels.historyList, () => dependencies.history.list())
  handle(ipcChannels.historyClear, () => dependencies.history.clear())
  handle(ipcChannels.settingsGet, () => dependencies.settings.get())
  handle(ipcChannels.settingsUpdate, async (event, update: unknown) => {
    return dependencies.mutations.run(async () => {
      const next = await dependencies.settings.update(normalizeSettingsUpdate(update))
      dependencies.connections.updateRetryPolicy(next)
      notifySettingsChange(dependencies, event.sender.id, next)
      return next
    })
  })
  handle(ipcChannels.credentialProtectionStatus, async (event) => {
    currentOwnerForWebContents(dependencies, event.sender.id)
    try {
      return await dependencies.credentials.protectionStatus()
    } catch {
      throw new Error("Credential protection status is unavailable")
    }
  })
  handle(ipcChannels.credentialVaultEnable, async (event, password: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const vaultPassword = normalizeCredentialVaultPassword(password)
    assertCurrentOwner(dependencies, owner)
    try {
      await dependencies.mutations.run(() => dependencies.credentials.enableVault(vaultPassword))
      assertCurrentOwner(dependencies, owner)
      return await dependencies.credentials.protectionStatus()
    } catch {
      throw new Error("Credential Vault setup failed")
    }
  })
  handle(ipcChannels.credentialVaultUnlock, async (event, password: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const vaultPassword = normalizeCredentialVaultPassword(password)
    assertCurrentOwner(dependencies, owner)
    try {
      await dependencies.mutations.run(() => dependencies.credentials.unlockVault(vaultPassword))
      assertCurrentOwner(dependencies, owner)
      return await dependencies.credentials.protectionStatus()
    } catch {
      throw new Error("Credential Vault unlock failed")
    }
  })
  handle(ipcChannels.credentialVaultLock, async (event) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    try {
      await dependencies.mutations.run(() => dependencies.credentials.lockVault())
      assertCurrentOwner(dependencies, owner)
      return await dependencies.credentials.protectionStatus()
    } catch {
      throw new Error("Credential Vault lock failed")
    }
  })
  handle(ipcChannels.credentialVaultDisable, async (event) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertCurrentOwner(dependencies, owner)
    try {
      await dependencies.mutations.run(() => dependencies.credentials.disableVault())
      assertCurrentOwner(dependencies, owner)
      return await dependencies.credentials.protectionStatus()
    } catch {
      throw new Error("Credential Vault could not be disabled")
    }
  })
}

function normalizeSettingsUpdate(value: unknown): Partial<AppSettings> {
  if (!isRecord(value)) throw new Error("Invalid settings update")
  const update: Partial<AppSettings> = terminalSettingsPatch(value)
  if (isHostSort(value.hostSort)) update.hostSort = value.hostSort
  if (typeof value.hostFavoritesOnly === 'boolean') update.hostFavoritesOnly = value.hostFavoritesOnly
  if (value.locale === "en" || value.locale === "zh-CN") update.locale = value.locale
  if (value.globalThemeId === "forest" || value.globalThemeId === "paper" || value.globalThemeId === "dracula") update.globalThemeId = value.globalThemeId
  if (isRecord(value.hostThemeOverrides) && !Array.isArray(value.hostThemeOverrides)) {
    update.hostThemeOverrides = normalizeHostThemeOverrides(value.hostThemeOverrides)
  }
  if (typeof value.sidebarWidth === "number") update.sidebarWidth = value.sidebarWidth
  if (value.sidebarFontSize === 12 || value.sidebarFontSize === 14) update.sidebarFontSize = value.sidebarFontSize
  if (typeof value.terminalFont === "string") update.terminalFont = value.terminalFont
  if (typeof value.terminalFontSize === "number") update.terminalFontSize = value.terminalFontSize
  if (isScrollback(value.scrollback)) update.scrollback = value.scrollback
  if (isCursorStyle(value.cursorStyle)) update.cursorStyle = value.cursorStyle
  if (typeof value.cursorBlink === "boolean") update.cursorBlink = value.cursorBlink
  if (typeof value.terminalBell === "boolean") update.terminalBell = value.terminalBell
  if (typeof value.connectionTimeout === "number") update.connectionTimeout = value.connectionTimeout
  if (typeof value.autoReconnect === "boolean") update.autoReconnect = value.autoReconnect
  if (value.reconnectMode === "limited" || value.reconnectMode === "continuous") update.reconnectMode = value.reconnectMode
  if (typeof value.restorePreviousWorkspace === "boolean") update.restorePreviousWorkspace = value.restorePreviousWorkspace
  if (typeof value.confirmMultilinePaste === "boolean") update.confirmMultilinePaste = value.confirmMultilinePaste
  if (value.bindAddress === "127.0.0.1" || value.bindAddress === "::1" || value.bindAddress === "0.0.0.0") update.bindAddress = value.bindAddress
  return update
}

function isScrollback(value: unknown): value is AppSettings["scrollback"] {
  return value === 1000 || value === 5000 || value === 10000 || value === 25000 || value === 50000
}

function isCursorStyle(value: unknown): value is AppSettings["cursorStyle"] {
  return value === "block" || value === "underline" || value === "bar"
}

function normalizeCredentialVaultPassword(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > 4_096) {
    throw new Error("Credential Vault password is invalid")
  }
  return value
}
