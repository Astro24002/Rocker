import { FolderOpen, KeyRound, Palette, Server, ShieldCheck, X } from "lucide-react"
import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from "react"
import type { BootstrapHostProfile, HostSaveProfile } from "../../../electron/ipc/bridge-contract"
import type { HostProfile, ThemeId } from "../../app/types"
import { IconButton } from "../../components/IconButton"
import { useI18n } from "../../i18n"

type HostEditorProfile = HostProfile | BootstrapHostProfile

interface HostEditorProps {
  open: boolean
  connectOnSave?: boolean
  profile?: HostEditorProfile
  hosts: readonly HostEditorProfile[]
  onClose(): void
  onSave(profile: HostSaveProfile, credentials: { password?: string; passphrase?: string }, themeOverride?: ThemeId | ""): void | Promise<void>
  themeOverride?: ThemeId | ""
  themeDisabled?: boolean
  onChooseIdentityFile(): Promise<string | undefined>
}

export function HostEditor({ open, profile, connectOnSave, hosts, onClose, onSave, onChooseIdentityFile, themeOverride, themeDisabled }: HostEditorProps): ReactElement | null {
  const { t, locale } = useI18n()
  const zh = locale === "zh-CN"
  const [draft, setDraft] = useState<HostProfile>(() => draftFromProfile(profile))
  const [password, setPassword] = useState("")
  const [passphrase, setPassphrase] = useState("")
  const [keyPath, setKeyPath] = useState("")
  const [isChoosingKey, setIsChoosingKey] = useState(false)
  const [keySelectionError, setKeySelectionError] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [nameConflict, setNameConflict] = useState(false)
  const [workspaceTheme, setWorkspaceTheme] = useState<ThemeId | "">(themeOverride ?? "")

  useEffect(() => {
    setDraft(draftFromProfile(profile))
    setPassword("")
    setPassphrase("")
    setKeyPath("")
    setIsChoosingKey(false)
    setKeySelectionError(false)
    setIsSaving(false)
    setSaveError(false)
    setNameConflict(false)
    setWorkspaceTheme(themeOverride ?? "")
  }, [profile, open, themeOverride])

  if (!open) return null

  const update = <Key extends keyof HostProfile>(key: Key, value: HostProfile[Key]): void => {
    setSaveError(false)
    if (key === "name") setNameConflict(false)
    setDraft((current) => ({ ...current, [key]: value }))
  }

  const updateAuthMethod = (value: string): void => {
    if (value !== "password" && value !== "privateKey" && !(value === "agent" && profile?.authMethod === "agent")) return
    update("authMethod", value)
    setPassword("")
    setPassphrase("")
    setKeySelectionError(false)
    setKeyPath("")
  }

  const choosePrivateKey = async (): Promise<void> => {
    if (isChoosingKey || isSaving) return
    setIsChoosingKey(true)
    setKeySelectionError(false)
    try {
      const path = await onChooseIdentityFile()
      if (path) {
        setKeyPath(path)
        setSaveError(false)
      }
    } catch {
      setKeySelectionError(true)
    } finally {
      setIsChoosingKey(false)
    }
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (isSaving) return
    setSaveError(false)
    const name = draft.name.trim()
    const nameKey = normalizeHostName(name)
    if (hosts.some((host) => host.id !== draft.id && normalizeHostName(host.name) === nameKey)) {
      setNameConflict(true)
      return
    }
    setNameConflict(false)
    setIsSaving(true)
    const saved = buildSaveProfile({ ...draft, name }, {
      keyPath,
      hasExistingKey: hasExistingKey(profile)
    })
    const credentials = draft.ssh?.interactive === "only" ? {} : {
      ...(draft.authMethod === "password" && password ? { password } : {}),
      ...(draft.authMethod === "privateKey" && passphrase ? { passphrase } : {})
    }
    setPassword("")
    setPassphrase("")
    setKeyPath("")
    try {
      if (themeOverride !== undefined && !themeDisabled && workspaceTheme !== themeOverride) await onSave(saved, credentials, workspaceTheme)
      else await onSave(saved, credentials)
    } catch (reason) {
      if (reason instanceof Error && reason.message.toLowerCase().includes("host name already exists")) setNameConflict(true)
      else setSaveError(true)
    } finally {
      setIsSaving(false)
    }
  }

  const jumps = draft.ssh?.jumpHostIds ?? []
  const setOptions = (changes: Partial<NonNullable<HostProfile["ssh"]>>) => {
    const options = { version: 1 as const, ...draft.ssh, ...changes }
    update("ssh", options.agent || options.interactive || options.jumpHostIds?.length ? options : undefined)
  }
  const editing = profile && !connectOnSave
  const title = editing ? t("hosts.editor.editTitle") : t("hosts.editor.addTitle")
  const saveLabel = connectOnSave ? t("hosts.editor.saveAndConnect") : editing ? t("hosts.editor.saveChanges") : t("hosts.editor.saveHost")
  return (
    <div className="drawer-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.currentTarget === event.target) onClose()
    }}>
      <aside className="host-editor" aria-label={title}>
        <header className="drawer-header host-editor-header">
          <div>
            <span className="view-eyebrow">{t("hosts.editor.eyebrow")}</span>
            <h2>{title}</h2>
            <p>{connectOnSave ? t("hosts.editor.directHint") : editing ? t("hosts.editor.editHint") : t("hosts.editor.addHint")}</p>
          </div>
          <IconButton label={t("hosts.editor.close")} onClick={onClose}><X size={17} /></IconButton>
        </header>
        <form onSubmit={submit}>
          <div className="form-grid host-editor-grid" inert={isSaving}>
            <EditorSection icon={<Server size={15} />} title={t("hosts.editor.identity")}>
              <Field label={t("hosts.editor.label")} wide>
                <input
                  id="host-name"
                  required
                  maxLength={256}
                  value={draft.name}
                  aria-label={t("hosts.editor.label")}
                  aria-invalid={nameConflict}
                  aria-describedby={nameConflict ? "host-name-error" : undefined}
                  onChange={(event) => update("name", event.target.value)}
                  autoFocus
                />
                {nameConflict ? <small className="field-error" id="host-name-error" role="alert">{t("hosts.editor.nameConflict")}</small> : null}
              </Field>
              <Field label={t("hosts.editor.address")} wide>
                <input required maxLength={512} value={draft.host} onChange={(event) => update("host", event.target.value)} placeholder="server.example.com" />
              </Field>
              <Field label={t("hosts.editor.platform")}>
                <select value={draft.platform ?? ""} onChange={(event) => update("platform", event.target.value ? event.target.value as NonNullable<HostProfile["platform"]> : undefined)}>
                  <option value="">{t("hosts.editor.platformDefault")}</option>
                  <option value="ubuntu">Ubuntu</option>
                  <option value="debian">Debian</option>
                  <option value="linux">Linux</option>
                </select>
              </Field>
            </EditorSection>

            <EditorSection icon={<ShieldCheck size={15} />} title={t("hosts.editor.sshConnection")}>
              <Field label={t("hosts.editor.port")}>
                <input required min={1} max={65535} type="number" value={draft.port} onChange={(event) => update("port", Number(event.target.value))} />
              </Field>
              <Field label={t("hosts.editor.username")}>
                <input required maxLength={256} value={draft.username} onChange={(event) => update("username", event.target.value)} />
              </Field>
              <Field label={t("hosts.editor.authentication")} wide>
                <select value={draft.authMethod} onChange={event => updateAuthMethod(event.target.value)}>
                  <option value="password">{t("hosts.editor.passwordAuth")}</option>
                  <option value="privateKey">{t("hosts.editor.privateKeyAuth")}</option>
                  {profile?.authMethod === "agent" && <option value="agent">{t("hosts.editor.sshAgent")}</option>}
                </select>
              </Field>
              {draft.authMethod === "agent" && <Field label={zh ? "系统代理" : "Agent source"} wide>
                <select value={draft.ssh?.agent ?? "auto"} onChange={event => setOptions({ agent: event.target.value === "openssh" ? "openssh" : event.target.value === "pageant" ? "pageant" : undefined })}>
                  <option value="auto">{zh ? "自动" : "Automatic"}</option>
                  <option value="openssh">OpenSSH</option>
                  <option value="pageant">Pageant (Windows)</option>
                </select>
              </Field>}
              <Field label={zh ? "交互认证" : "Keyboard-interactive"} wide>
                <select value={draft.ssh?.interactive ?? ""} onChange={event => setOptions({ interactive: event.target.value === "only" ? "only" : event.target.value === "after-primary" ? "after-primary" : undefined })}>
                  <option value="">{zh ? "关闭" : "Off"}</option>
                  <option value="after-primary">{zh ? "首次认证后继续（MFA）" : "After primary authentication (MFA)"}</option>
                  <option value="only">{zh ? "仅交互认证" : "Interactive only"}</option>
                </select>
              </Field>
              {hosts.some(host => host.id !== draft.id) && Array.from({ length: Math.min(3, jumps.length + 1) }, (_, i) =>
                <Field label={(zh ? "跳板主机 " : "Jump host ") + (i + 1)} wide key={i}>
                  <select value={jumps[i] ?? ""} onChange={event => {
                    const ids = event.target.value ? [...jumps] : jumps.slice(0, i)
                    if (event.target.value) ids[i] = event.target.value
                    setOptions({ jumpHostIds: ids })
                  }}>
                    <option value="">{i ? (zh ? "无更多跳板" : "No more hops") : (zh ? "直连" : "Direct")}</option>
                    {hosts.filter(host => host.id !== draft.id && (host.id === jumps[i] || !jumps.includes(host.id))).map(host =>
                      <option key={host.id} value={host.id}>{host.name}</option>)}
                  </select>
                </Field>
              )}
              {draft.authMethod === "password" && draft.ssh?.interactive !== "only" && <Field label={t("hosts.editor.password")} wide hint={t("hosts.editor.passwordHint")}>
                <div className="input-with-icon input-with-leading-icon"><KeyRound size={14} /><input aria-label={t("hosts.editor.password")} required={connectOnSave} type="password" value={password} onChange={(event) => { setPassword(event.target.value); setSaveError(false) }} autoComplete="new-password" /></div>
              </Field>}
              {draft.authMethod === "privateKey" && <>
                <Field label={t("hosts.editor.setKey")} wide labelFor="host-private-key" hint={hasExistingKey(profile) && !keyPath ? t("hosts.editor.keyPreserve") : undefined}>
                  <div className="identity-file-input">
                    <input id="host-private-key" aria-label={t("hosts.editor.setKey")} maxLength={4096} required={!hasExistingKey(profile)} value={keyPath} onChange={(event) => { setKeyPath(event.target.value); setSaveError(false); setKeySelectionError(false) }} placeholder={t("hosts.editor.keyPlaceholder")} />
                    <button
                      aria-busy={isChoosingKey}
                      aria-describedby={keySelectionError ? "host-key-picker-error" : undefined}
                      className="secondary-command"
                      type="button"
                      disabled={isSaving || isChoosingKey}
                      onClick={() => { void choosePrivateKey() }}
                    >
                      <FolderOpen size={15} />{isChoosingKey ? t("hosts.editor.choosingKeyFile") : t("hosts.editor.chooseKeyFile")}
                    </button>
                  </div>
                  {keySelectionError && <small className="field-error" id="host-key-picker-error" role="status">{t("hosts.editor.keyPickerError")}</small>}
                </Field>
                <Field label={t("hosts.editor.passphrase")} wide hint={t("hosts.editor.passphraseHint")}>
                  <input aria-label={t("hosts.editor.passphrase")} type="password" value={passphrase} onChange={(event) => { setPassphrase(event.target.value); setSaveError(false) }} autoComplete="new-password" />
                </Field>
              </>}
            </EditorSection>

            <EditorSection icon={<Palette size={15} />} title={t("hosts.editor.terminalPreferences")}>
              {themeOverride !== undefined && <Field label={t("settings.hostTheme")} wide hint={t("settings.hostThemeHint")}>
                <select aria-label={t("settings.hostTheme")} disabled={themeDisabled} value={workspaceTheme} onChange={event => setWorkspaceTheme(event.target.value as ThemeId | "")}>
                  <option value="">{t("settings.useGlobalTheme")}</option><option value="forest">{t("settings.theme.forest")}</option><option value="dracula">{t("settings.theme.dracula")}</option><option value="paper">{t("settings.theme.paper")}</option>
                </select>
              </Field>}
              <Field label={t("hosts.editor.charset")}>
                <select value={draft.charset ?? "utf-8"} onChange={(event) => update("charset", event.target.value as HostProfile["charset"])}>
                  <option value="utf-8">UTF-8</option>
                  <option value="gb18030">GB18030</option>
                  <option value="iso-8859-1">ISO-8859-1</option>
                </select>
              </Field>
              <Field label={t("hosts.editor.themeColor")}>
                <div className="theme-select-wrap"><span className={`theme-swatch theme-swatch-${draft.themeColor ?? "rocker"}`} aria-hidden="true" /><select aria-label={t("hosts.editor.themeColor")} value={draft.themeColor ?? "rocker"} onChange={(event) => update("themeColor", event.target.value as HostProfile["themeColor"])}>
                  <option value="rocker">{t("hosts.editor.themeRocker")}</option>
                  <option value="amber">{t("hosts.editor.themeAmber")}</option>
                  <option value="ocean">{t("hosts.editor.themeOcean")}</option>
                  <option value="slate">{t("hosts.editor.themeSlate")}</option>
                </select></div>
              </Field>
              <Field label={t("hosts.editor.notes")} wide>
                <textarea rows={3} maxLength={10000} value={draft.notes} onChange={(event) => update("notes", event.target.value)} />
              </Field>
              <p className="host-editor-security"><ShieldCheck size={14} />{t("hosts.editor.securityHint")}</p>
            </EditorSection>
          </div>
          <footer className="drawer-footer host-editor-footer">
            {saveError && <p className="inline-error" role="status">{t(connectOnSave ? "hosts.editor.directError" : "hosts.editor.saveError")}</p>}
            <div className="host-editor-actions">
              <button className="secondary-command" type="button" onClick={onClose} disabled={isSaving && !connectOnSave}>{t("hosts.editor.cancel")}</button>
              <button className="primary-command" type="submit" disabled={isSaving}>{isSaving ? t(connectOnSave ? "terminal.connecting" : "hosts.editor.saving") : saveLabel}</button>
            </div>
          </footer>
        </form>
      </aside>
    </div>
  )
}

function EditorSection({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }): ReactElement {
  return <section className="host-editor-section"><div className="host-editor-section-title">{icon}<h3>{title}</h3></div><div className="host-editor-section-grid">{children}</div></section>
}

function Field({ label, hint, wide, labelFor, children }: { label: string; hint?: string; wide?: boolean; labelFor?: string; children: ReactNode }): ReactElement {
  if (labelFor) {
    return <div className={`field${wide ? " field-wide" : ""}`}><label htmlFor={labelFor}>{label}</label>{children}{hint && <small className="field-hint">{hint}</small>}</div>
  }
  return <label className={`field${wide ? " field-wide" : ""}`}><span>{label}</span>{children}{hint && <small className="field-hint">{hint}</small>}</label>
}

function normalizeHostName(name: string): string {
  return name.trim().normalize("NFKC").toLowerCase()
}

function draftFromProfile(profile?: HostEditorProfile): HostProfile {
  const source = profile as (HostProfile & { hasIdentityFile?: boolean; snippetsEnabled?: unknown; snippetCollection?: unknown }) | undefined
  const { identityFile: _identityFile, snippetsEnabled: _legacySnippetsEnabled, snippetCollection: _legacySnippetCollection, ...safeProfile } = source ?? {}
  return {
    ...createEmptyHost(),
    ...safeProfile,
    charset: profile?.charset ?? "utf-8",
    themeColor: profile?.themeColor ?? "rocker",
    authMethod: profile?.authMethod ?? (profile?.publicKeyEnabled ? "privateKey" : "password")
  }
}

function buildSaveProfile(draft: HostProfile, options: { keyPath: string; hasExistingKey: boolean }): HostSaveProfile {
  const { identityFile: _identityFile, hasIdentityFile: _hasIdentityFile, snippetsEnabled: _legacySnippetsEnabled, snippetCollection: _legacySnippetCollection, group: _group, environment: _environment, tags: _tags, ...safeDraft } = draft as HostProfile & { hasIdentityFile?: boolean; snippetsEnabled?: unknown; snippetCollection?: unknown }
  if (draft.authMethod !== "agent" && safeDraft.ssh?.agent) {
    const { agent: _agent, ...ssh } = safeDraft.ssh
    if (ssh.interactive || ssh.jumpHostIds?.length) safeDraft.ssh = ssh
    else delete safeDraft.ssh
  }
  const publicKeyEnabled = draft.authMethod === "privateKey"
  const base = {
    ...safeDraft,
    publicKeyEnabled,
    charset: draft.charset ?? "utf-8",
    themeColor: draft.themeColor ?? "rocker"
  }
  if (publicKeyEnabled && options.keyPath.trim()) return { ...base, identityFile: options.keyPath.trim() }
  if (publicKeyEnabled && options.hasExistingKey) return { ...base, hasIdentityFile: true }
  return base
}

function hasExistingKey(profile?: HostEditorProfile): boolean {
  if (!profile) return false
  const source = profile as HostProfile & { hasIdentityFile?: boolean }
  return Boolean(source.identityFile || source.hasIdentityFile === true)
}

function createEmptyHost(): HostProfile {
  return {
    id: crypto.randomUUID(),
    name: "",
    host: "",
    port: 22,
    username: "",
    authMethod: "password",
    publicKeyEnabled: false,
    charset: "utf-8",
    themeColor: "rocker",
    favorite: false,
    notes: ""
  }
}
