import type { AppSettings } from "./types"
import { terminalDefaults } from '../shared/terminal-settings'
import type { TerminalPreferences } from "../features/terminal/terminal-controller"

export const defaultSettings: AppSettings = {
  locale: "en",
  sidebarWidth: 220,
  sidebarFontSize: 14,
  globalThemeId: "forest",
  hostThemeOverrides: {},
  hostSort: "name-asc",
  hostFavoritesOnly: false,
  connectionsTab: "history",
  terminalFont: "Consolas",
  terminalFontSize: 13,
  scrollback: 10000,
  cursorStyle: "bar",
  cursorBlink: true,
  ...terminalDefaults,
  terminalBell: false,
  connectionTimeout: 15,
  autoReconnect: true,
  reconnectMode: "limited",
  restorePreviousWorkspace: true,
  confirmMultilinePaste: true,
  bindAddress: "127.0.0.1"
}

export function terminalPreferencesForSettings(settings: AppSettings): TerminalPreferences {
  return {
    locale: settings.locale,
    copyOnSelect: settings.copyOnSelect,
    brightBold: settings.brightBold,
    highlightKeywords: settings.highlightKeywords,
    keywordColors: settings.keywordColors,
    fontFamily: settings.terminalFont,
    fontSize: clampTerminalFontSize(settings.terminalFontSize),
    scrollback: settings.scrollback,
    cursorStyle: settings.cursorStyle,
    cursorBlink: settings.cursorBlink,
    terminalBell: settings.terminalBell
  }
}

export function clampTerminalFontSize(value: number): number {
  if (!Number.isFinite(value)) return defaultSettings.terminalFontSize
  return Math.max(10, Math.min(24, value))
}
