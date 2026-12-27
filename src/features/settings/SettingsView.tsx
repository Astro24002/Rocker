import { useState, type ReactNode } from "react"
import { AlertTriangle, CheckCircle2, Download } from "lucide-react"
import type { AppSettings, HostProfile, ThemeId } from "../../app/types"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { Locale } from "../../i18n"
import { useI18n } from "../../i18n"
import { ThemePreview } from "./ThemePreview"
import { DataProtectionSettings } from "./DataProtectionSettings"
import { IdentitySettings } from './IdentitySettings'

interface SettingsViewProps {
  identities?: RockerBridge['identities']
  chooseIdentityFile?: RockerBridge['hosts']['chooseIdentityFile']
  trust?: ReactNode
  showTrust?: boolean
  onTrustChange?(show: boolean): void
  locale: Locale
  disabled?: boolean
  terminalAppearanceDisabled?: boolean
  persistenceUnavailable?: boolean
  onLocaleChange(locale: Locale): void
  settings: AppSettings
  onUpdate(update: Partial<AppSettings>): void
  onExportDiagnostics(): Promise<{ canceled: boolean; path?: string }>
  bridge?: Pick<RockerBridge, "configuration" | "credentials">
  onConfigurationImported?(): void
  hosts?: readonly HostProfile[]
}

type ExportStatus =
  | { kind: "idle" }
  | { kind: "success"; path: string }
  | { kind: "cancelled" }
  | { kind: "error" }

export function SettingsView({ identities, chooseIdentityFile, trust, showTrust, onTrustChange, locale, disabled = false, terminalAppearanceDisabled = disabled, persistenceUnavailable = false, onLocaleChange, settings, onUpdate, onExportDiagnostics, bridge, onConfigurationImported }: SettingsViewProps) {
  const { t } = useI18n()
  const [exporting, setExporting] = useState(false)
  const [exportStatus, setExportStatus] = useState<ExportStatus>({ kind: "idle" })
  const tabs = ["general", "terminal", "connection", ...(identities && chooseIdentityFile ? ['credentials' as const] : []), ...(trust ? ["trust" as const] : []), "data", "diagnostics"] as const
  const [section, setSection] = useState<typeof tabs[number]>("general")
  const tab = showTrust ? "trust" : section
  const setTab = (next: typeof tabs[number]) => {
    if (next !== "trust") setSection(next)
    if ((next === "trust") !== Boolean(showTrust)) onTrustChange?.(next === "trust")
  }

  const exportDiagnostics = async (): Promise<void> => {
    if (exporting) return
    setExporting(true)
    setExportStatus({ kind: "idle" })
    try {
      const result = await onExportDiagnostics()
      setExportStatus(result.canceled || !result.path ? { kind: "cancelled" } : { kind: "success", path: result.path })
    } catch {
      setExportStatus({ kind: "error" })
    } finally {
      setExporting(false)
    }
  }

  return (
    <section className="settings-view">
      <header className="view-header"><div><span className="view-eyebrow">ROCKER / SETTINGS</span><h1>{t("settings.title")}</h1></div></header>
      {persistenceUnavailable && <p className="settings-persistence-status" role="status">{t("settings.persistenceUnavailable")}</p>}
      <div className="settings-tabs" role="tablist" aria-label={t("settings.title")}>
        {tabs.map((item, index) => <button key={item} id={`settings-tab-${item}`} type="button" role="tab" aria-selected={tab === item} aria-controls={`settings-panel-${item}`} tabIndex={tab === item ? 0 : -1} onClick={() => setTab(item)} onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
          event.preventDefault()
          const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
          setTab(tabs[next]); event.currentTarget.ownerDocument.getElementById(`settings-tab-${tabs[next]}`)?.focus()
        }}>{item === "trust" ? t("nav.trust") : t(`settings.tab.${item}`)}</button>)}
      </div>
      <div className="settings-list">
        {identities && chooseIdentityFile && <div role="tabpanel" id="settings-panel-credentials" aria-labelledby="settings-tab-credentials" hidden={tab !== 'credentials'}>
          {tab === 'credentials' && <IdentitySettings library={identities} chooseFile={chooseIdentityFile} />}
        </div>}
        {trust && <div role="tabpanel" id="settings-panel-trust" aria-labelledby="settings-tab-trust" hidden={!showTrust}>{showTrust && trust}</div>}
        <div role="tabpanel" id="settings-panel-general" aria-labelledby="settings-tab-general" hidden={tab !== "general"}>
        <h2 className="settings-group-title">{t("settings.appearance")}</h2>
        <ThemePreview themeId={settings.globalThemeId ?? "forest"} />
        <SettingRow title={t("settings.sidebarSize")} description={t("settings.sidebarSizeHint")}>
          <select aria-label={t("settings.sidebarSize")} disabled={disabled} value={settings.sidebarFontSize ?? 14}
            onChange={event => onUpdate({ sidebarFontSize: event.currentTarget.value === "12" ? 12 : 14 })}>
            <option value="14">{t("settings.sidebarDefault")}</option>
            <option value="12">12 px</option>
          </select>
        </SettingRow>
        <SettingRow title={t("settings.theme")} description={t("settings.themeHint")}>
          <select aria-label={t("settings.theme")} disabled={disabled} value={settings.globalThemeId ?? "forest"} onChange={(event) => onUpdate({ globalThemeId: event.target.value as ThemeId })}><ThemeOptions /></select>
        </SettingRow>
        <SettingRow title={t("settings.language")} description={t("settings.languageHint")}>
          <div className="segmented-control" aria-label={t("settings.language")}><button aria-pressed={locale === "en"} disabled={disabled} data-active={locale === "en"} type="button" onClick={() => { if (!disabled) onLocaleChange("en") }}>{t("settings.english")}</button><button aria-pressed={locale === "zh-CN"} disabled={disabled} data-active={locale === "zh-CN"} type="button" onClick={() => { if (!disabled) onLocaleChange("zh-CN") }}>{t("settings.chinese")}</button></div>
        </SettingRow>
        <SettingRow title={t("settings.restorePreviousWorkspace")} description={t("settings.restorePreviousWorkspaceHint")}><input disabled={disabled} aria-label={t("settings.restorePreviousWorkspace")} className="toggle-input" type="checkbox" checked={settings.restorePreviousWorkspace} onChange={(event) => { if (!disabled) onUpdate({ restorePreviousWorkspace: event.target.checked }) }} /></SettingRow>
        </div>
        <div role="tabpanel" id="settings-panel-terminal" aria-labelledby="settings-tab-terminal" hidden={tab !== "terminal"}>
        <h2 className="settings-group-title">{t("settings.group.font")}</h2>
        <SettingRow title={t("settings.terminalFont")} description={t("settings.terminalFontHint")}><select disabled={terminalAppearanceDisabled} aria-label={t("settings.terminalFont")} value={settings.terminalFont} onChange={(event) => { if (!terminalAppearanceDisabled) onUpdate({ terminalFont: event.target.value }) }}><option value="Consolas">{t("settings.fontConsolas")}</option><option value="JetBrains Mono">{t("settings.fontJetBrainsMono")}</option><option value="SFMono-Regular">{t("settings.fontSFMono")}</option></select></SettingRow>
        <SettingRow title={t("settings.fontSize")} description={t("settings.fontSizeHint")}><input disabled={terminalAppearanceDisabled} aria-label={t("settings.fontSize")} className="number-setting" type="number" min={10} max={24} value={settings.terminalFontSize} onChange={(event) => { if (!terminalAppearanceDisabled) onUpdate({ terminalFontSize: Number(event.target.value) }) }} /></SettingRow>
        <SettingRow title={t("settings.scrollback")} description={t("settings.scrollbackHint")}><select disabled={terminalAppearanceDisabled} aria-label={t("settings.scrollback")} value={settings.scrollback} onChange={(event) => { if (!terminalAppearanceDisabled) onUpdate({ scrollback: Number(event.target.value) as AppSettings["scrollback"] }) }}><option value="1000">1,000</option><option value="5000">5,000</option><option value="10000">10,000</option><option value="25000">25,000</option><option value="50000">50,000</option></select></SettingRow>
        <h2 className="settings-group-title">{t("settings.group.cursor")}</h2>
        <SettingRow title={t("settings.cursorStyle")} description={t("settings.cursorStyleHint")}><select disabled={terminalAppearanceDisabled} aria-label={t("settings.cursorStyle")} value={settings.cursorStyle} onChange={(event) => { if (!terminalAppearanceDisabled) onUpdate({ cursorStyle: event.target.value as AppSettings["cursorStyle"] }) }}><option value="block">{t("settings.cursorBlock")}</option><option value="underline">{t("settings.cursorUnderline")}</option><option value="bar">{t("settings.cursorBar")}</option></select></SettingRow>
        <SettingRow title={t("settings.cursorBlink")} description={t("settings.cursorBlinkHint")}><input disabled={terminalAppearanceDisabled} aria-label={t("settings.cursorBlink")} className="toggle-input" type="checkbox" checked={settings.cursorBlink} onChange={(event) => { if (!terminalAppearanceDisabled) onUpdate({ cursorBlink: event.target.checked }) }} /></SettingRow>
        <h2 className="settings-group-title">{t("settings.group.interaction")}</h2>
        <SettingRow title={t("settings.terminalBell")} description={t("settings.terminalBellHint")}><input disabled={terminalAppearanceDisabled} aria-label={t("settings.terminalBell")} className="toggle-input" type="checkbox" checked={settings.terminalBell} onChange={(event) => { if (!terminalAppearanceDisabled) onUpdate({ terminalBell: event.target.checked }) }} /></SettingRow>
        <SettingRow title={t("settings.confirmMultilinePaste")} description={t("settings.confirmMultilinePasteHint")}><input disabled={disabled} aria-label={t("settings.confirmMultilinePaste")} className="toggle-input" type="checkbox" checked={settings.confirmMultilinePaste} onChange={(event) => { if (!disabled) onUpdate({ confirmMultilinePaste: event.target.checked }) }} /></SettingRow>
        </div>
        <div role="tabpanel" id="settings-panel-connection" aria-labelledby="settings-tab-connection" hidden={tab !== "connection"}>
        <h2 className="settings-group-title">{t("settings.tab.connection")}</h2>
        <SettingRow title={t("settings.connectionTimeout")} description={t("settings.connectionTimeoutHint")}><select disabled={disabled} aria-label={t("settings.connectionTimeout")} value={settings.connectionTimeout} onChange={(event) => { if (!disabled) onUpdate({ connectionTimeout: Number(event.target.value) }) }}><option value="10">{t("settings.seconds10")}</option><option value="15">{t("settings.seconds15")}</option><option value="30">{t("settings.seconds30")}</option></select></SettingRow>
        <SettingRow title={t("settings.autoReconnect")} description={t("settings.autoReconnectHint")}><input disabled={disabled} aria-label={t("settings.autoReconnect")} className="toggle-input" type="checkbox" checked={settings.autoReconnect} onChange={(event) => { if (!disabled) onUpdate({ autoReconnect: event.target.checked }) }} /></SettingRow>
        <SettingRow title={t("settings.reconnectMode")} description={t("settings.reconnectModeHint")}><select disabled={disabled} aria-label={t("settings.reconnectMode")} value={settings.reconnectMode} onChange={(event) => { if (!disabled) onUpdate({ reconnectMode: event.target.value as AppSettings["reconnectMode"] }) }}><option value="limited">{t("settings.reconnectLimited")}</option><option value="continuous">{t("settings.reconnectContinuous")}</option></select></SettingRow>
        <SettingRow title={t("settings.defaultBindAddress")} description={t("settings.defaultBindAddressHint")}><select disabled={disabled} aria-label={t("settings.defaultBindAddress")} value={settings.bindAddress} onChange={(event) => { if (!disabled) onUpdate({ bindAddress: event.target.value as AppSettings["bindAddress"] }) }}><option>127.0.0.1</option><option>::1</option><option>0.0.0.0</option></select></SettingRow>
        </div>
        <div role="tabpanel" id="settings-panel-data" aria-labelledby="settings-tab-data" hidden={tab !== "data"}>{bridge && <DataProtectionSettings bridge={bridge} onImported={onConfigurationImported} />}</div>
        <div role="tabpanel" id="settings-panel-diagnostics" aria-labelledby="settings-tab-diagnostics" hidden={tab !== "diagnostics"}>
        <h2 className="settings-group-title">{t("settings.tab.diagnostics")}</h2>
        <SettingRow title={t("settings.diagnostics")} description={t("settings.diagnosticsHint")}>
          <div className="settings-action-group">
            <button className="settings-action" type="button" disabled={exporting} onClick={() => void exportDiagnostics()}>
              <Download size={15} aria-hidden="true" />
              {t("settings.exportDiagnostics")}
            </button>
            {exportStatus.kind === "success" && <span className="settings-action-status" role="status"><CheckCircle2 size={14} aria-hidden="true" />{t("settings.diagnosticsExported")} {exportStatus.path}</span>}
            {exportStatus.kind === "cancelled" && <span className="settings-action-status" role="status">{t("settings.diagnosticsExportCancelled")}</span>}
            {exportStatus.kind === "error" && <span className="settings-action-status settings-action-status-error" role="status"><AlertTriangle size={14} aria-hidden="true" />{t("settings.diagnosticsExportError")}</span>}
          </div>
        </SettingRow>
        </div>
      </div>
    </section>
  )
}

function ThemeOptions() {
  const { t } = useI18n()
  return <><option value="forest">{t("settings.theme.forest")}</option><option value="dracula">{t("settings.theme.dracula")}</option><option value="paper">{t("settings.theme.paper")}</option></>
}

function SettingRow({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <div className="settings-row"><div className="setting-copy"><strong>{title}</strong><span>{description}</span></div><div className="setting-control">{children}</div></div>
}
