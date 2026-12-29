import { useState, type ReactNode } from "react"
import { AlertTriangle, CheckCircle2, Download } from "lucide-react"
import type { AppSettings, HostProfile, ThemeId } from "../../app/types"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { Locale } from "../../i18n"
import { useI18n } from "../../i18n"
import { ThemePreview } from "./ThemePreview"
import { DataProtectionSettings } from "./DataProtectionSettings"
import { IdentitySettings } from './IdentitySettings'
import { ConnectionSettingsPanel, TerminalSettingsPanel } from './TerminalSettings'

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
          {tab === 'terminal' && <TerminalSettingsPanel settings={settings} disabled={disabled} appearanceDisabled={terminalAppearanceDisabled} onUpdate={onUpdate}/>}
        </div>
        <div role="tabpanel" id="settings-panel-connection" aria-labelledby="settings-tab-connection" hidden={tab !== 'connection'}>
          {tab === 'connection' && <ConnectionSettingsPanel settings={settings} disabled={disabled} onUpdate={onUpdate}/>}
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
