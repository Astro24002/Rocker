import { Check, ChevronRight, FolderOpen, Pencil, Server, SquareTerminal, Star, X } from "lucide-react"
import { useEffect, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from "react"
import { HostCardContent } from './HostList'
import { matchingHosts, parseSshCommand } from './host-state'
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

export function HostEditor({ open, ...props }: HostEditorProps): ReactElement | null {
  // Scope pending file-picker results and unsaved credentials to one edit.
  return open ? <HostEditorForm key={props.profile?.id} {...props} /> : null
}

function HostEditorForm({ profile, connectOnSave, hosts, onClose, onSave, onChooseIdentityFile, themeOverride, themeDisabled }: Omit<HostEditorProps, "open">): ReactElement {
  const { t, locale } = useI18n()
  const zh = locale === "zh-CN"
  const [draft, setDraft] = useState<HostProfile>(() => draftFromProfile(profile))
  const [password, setPassword] = useState("")
  const passwordInput = useRef<HTMLInputElement>(null)
  const [passphrase, setPassphrase] = useState("")
  const [keyPath, setKeyPath] = useState("")
  const [keyRemoved, setKeyRemoved] = useState(false)
  const [isChoosingKey, setIsChoosingKey] = useState(false)
  const [keySelectionError, setKeySelectionError] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [nameConflict, setNameConflict] = useState(false)
  const [workspaceTheme, setWorkspaceTheme] = useState<ThemeId | "">(themeOverride ?? "")
  const [beforeRename, setBeforeRename] = useState<string>()
  const renaming = beforeRename !== undefined || nameConflict
  const [trigger] = useState(() => document.activeElement)
  const rename = useRef<HTMLButtonElement>(null)
  useEffect(() => () => { if (trigger instanceof HTMLElement) trigger.focus() }, [trigger])
  const target = { ...draft, host: draft.host.trim(), username: draft.username.trim(), port: draft.port || 22 }
  const name = draft.name.trim() || target.host
  const matches = connectOnSave && target.username ? matchingHosts(hosts, target) : []
  const parseAddress = (text: string) => {
    const parsed = parseSshCommand(text)
    if (!parsed) return false
    setDraft(old => ({ ...old, ...parsed }))
    return true
  }

  const update = <Key extends keyof HostProfile>(key: Key, value: HostProfile[Key]): void => {
    setSaveError(false)
    if (key === "name") setNameConflict(false)
    setDraft((current) => ({ ...current, [key]: value }))
  }

  const keepKey = !keyRemoved && hasExistingKey(profile)
  const useKey = keepKey || Boolean(keyPath.trim())
  const authMethod = draft.authMethod === "agent" ? "agent" : useKey ? "privateKey" : "password"

  const changeKey = (path: string): void => {
    setKeyPath(path)
    setPassphrase("")
    setKeySelectionError(false)
    setSaveError(false)
  }

  const choosePrivateKey = async (): Promise<void> => {
    if (isChoosingKey || isSaving) return
    setIsChoosingKey(true)
    setKeySelectionError(false)
    try {
      const path = await onChooseIdentityFile()
      if (path) changeKey(path)
    } catch {
      setKeySelectionError(true)
    } finally {
      setIsChoosingKey(false)
    }
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (isSaving || isChoosingKey) return
    setSaveError(false)
    if (!name || !target.username || /[\s@]/.test(target.username) || /\s/.test(target.host) || matches.length > 1) {
      setSaveError(true)
      return
    }
    const nameKey = normalizeHostName(name)
    if (!connectOnSave && hosts.some((host) => host.id !== draft.id && normalizeHostName(host.name) === nameKey)) {
      setNameConflict(true)
      return
    }
    setNameConflict(false)
    setIsSaving(true)
    const saved = buildSaveProfile({ ...target, name, authMethod }, { keyPath, hasExistingKey: keepKey })
    const credentials = draft.ssh?.interactive === "only" ? {} : {
      ...(authMethod !== "agent" && password ? { password } : {}),
      ...(authMethod === "privateKey" && passphrase ? { passphrase } : {})
    }
    setPassword("")
    setPassphrase("")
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
  const endpoint = target.host.includes(':') ? `[${target.host}]` : target.host
  const quickTitle = `${profile?.username ? profile.username + '@' : ''}${endpoint}${target.port === 22 ? '' : `:${target.port}`}`
  const title = connectOnSave ? (zh ? 'SSH 快速连接' : 'Quick SSH') : editing ? t("hosts.editor.editTitle") : t("hosts.editor.addTitle")
  const saveLabel = connectOnSave ? t("hosts.editor.saveAndConnect") : editing ? t("hosts.editor.saveChanges") : t("hosts.editor.saveHost")
  return (
    <div className="drawer-backdrop host-modal" role="presentation" onMouseDown={(event) => {
      if (event.currentTarget === event.target && (!isSaving || connectOnSave)) onClose()
    }}>
      <aside className="host-editor" role="dialog" aria-modal="true" data-quick={!!connectOnSave} aria-label={title} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.defaultPrevented) return
        if (event.key === 'Escape' && (!isSaving || connectOnSave)) { event.stopPropagation(); onClose() }
        if (event.key !== 'Tab') return
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled,select:enabled,summary')).filter(node => node.getClientRects().length && !node.closest('[inert]'))
        if (event.target === (event.shiftKey ? items[0] : items.at(-1))) {
          event.preventDefault(); (event.shiftKey ? items.at(-1) : items[0])?.focus()
        }
      }}>
        <header className="drawer-header host-editor-header">
          <div>
            <h2>{title}</h2>
            {connectOnSave && <p>{t("hosts.editor.directHint")}</p>}
          </div>
          {!connectOnSave && <button type="button" className="icon-button" disabled={isSaving} aria-pressed={draft.favorite} aria-label={t(draft.favorite?'hosts.action.unfavorite':'hosts.action.favorite')} onClick={() => update('favorite', !draft.favorite)}><Star size={18} fill={draft.favorite?'currentColor':'none'}/></button>}
          <IconButton disabled={isSaving && !connectOnSave} label={t("hosts.editor.close")} onClick={onClose}><X size={17} /></IconButton>
        </header>
        <form onSubmit={submit}>
          <div className="host-editor-grid" inert={isSaving}>
            <div className="host-editor-left">
            <section className="host-editor-section" aria-labelledby="host-ssh-heading">
              <h3 id="host-ssh-heading"><SquareTerminal size={16} aria-hidden="true" />{connectOnSave ? quickTitle : zh ? 'SSH 连接' : 'SSH connection'}</h3>
              <div className="host-editor-section-grid">
                {!connectOnSave && <div className="host-target field-wide">
                <Field label={t('hosts.editor.address')}>
                  <input required autoFocus maxLength={512} value={draft.host} onChange={event => update('host', event.target.value)} placeholder="server.example.com"
                    onBlur={event => parseAddress(event.target.value)} onPaste={event => {
                      const text = event.clipboardData.getData('text/plain').trim()
                      if (/[\n\r\u2028\u2029]/.test(text)) { event.preventDefault(); update('host', ''); setSaveError(true) }
                      else if (parseAddress(text)) event.preventDefault()
                    }}/>
                </Field>
                <Field label={t("hosts.editor.port")}>
                  <input aria-label={t("hosts.editor.port")} min={1} max={65535} type="number" value={draft.port || ""} placeholder="22" onBlur={() => { if (!draft.port) update('port',22) }} onChange={(event) => update("port", Number(event.target.value))} />
                </Field>
                <small className="field-wide">{zh?'可直接粘贴':'Paste'} ssh user@host -p 22</small>
                </div>}
                {(!connectOnSave || !profile?.username) && <Field label={t("hosts.editor.username")} wide>
                  <input required autoFocus={connectOnSave} maxLength={256} value={draft.username} onChange={(event) => update("username", event.target.value)} />
                </Field>}
                {profile?.authMethod === "agent" && <label className="host-agent field-wide">
                  <input type="checkbox" checked={authMethod === "agent"} onChange={event => {
                    update("authMethod", event.target.checked ? "agent" : "password")
                    setPassword("")
                    changeKey("")
                  }} />
                  {t("hosts.editor.sshAgent")}
                </label>}
                {authMethod === "agent" && <Field label={zh ? "系统代理" : "Agent source"} wide>
                  <select value={draft.ssh?.agent ?? "auto"} onChange={event => setOptions({ agent: event.target.value === "openssh" ? "openssh" : event.target.value === "pageant" ? "pageant" : undefined })}>
                    <option value="auto">{zh ? "自动" : "Automatic"}</option>
                    <option value="openssh">OpenSSH</option>
                    <option value="pageant">Pageant (Windows)</option>
                  </select>
                </Field>}
                {matches.length ? <small role="status" className="field-wide">{matches.length === 1 ? matches[0].name : zh?'匹配多个配置，请从卡片连接。':'Multiple matches. Connect from a host card.'}</small> : authMethod !== "agent" && draft.ssh?.interactive !== "only" && <>
                  <Field label={t("hosts.editor.password")} wide>
                    <input
                      ref={passwordInput}
                      aria-label={t("hosts.editor.password")}
                      required={connectOnSave && !useKey}
                      autoFocus={connectOnSave && !!profile?.username}
                      placeholder={editing ? (zh?'留空保留已保存的密码':'Leave blank to keep a saved password') : undefined}
                      type="password"
                      value={password}
                      onChange={event => { setPassword(event.target.value); setSaveError(false) }}
                      autoComplete="new-password"
                    />
                  </Field>
                  <Field label={t("hosts.editor.setKey")} wide={!useKey} labelFor="host-private-key" hint={keepKey && !keyPath.trim() ? t("hosts.editor.keyPreserve") : undefined}>
                    <div className="identity-file-input">
                      <input id="host-private-key" aria-label={t("hosts.editor.setKey")} maxLength={4096} value={keyPath} onChange={event => changeKey(event.target.value)} placeholder={keepKey ? t("hosts.editor.savedKey") : t("hosts.editor.keyPlaceholder")} />
                      <button
                        aria-busy={isChoosingKey}
                        aria-describedby={keySelectionError ? "host-key-picker-error" : undefined}
                        className="secondary-command"
                        type="button"
                        disabled={isSaving || isChoosingKey}
                        onClick={() => { void choosePrivateKey() }}
                      >
                        <FolderOpen size={15} aria-hidden="true" />{isChoosingKey ? t("hosts.editor.choosingKeyFile") : t("hosts.editor.chooseKeyFile")}
                      </button>
                      {useKey && <IconButton label={t("hosts.editor.removeKey")} disabled={isChoosingKey} onClick={() => {
                        setKeyRemoved(true)
                        changeKey("")
                        requestAnimationFrame(() => passwordInput.current?.focus())
                      }}><X size={15} /></IconButton>}
                    </div>
                    {keySelectionError && <small className="field-error" id="host-key-picker-error" role="status">{t("hosts.editor.keyPickerError")}</small>}
                  </Field>
                  {useKey && <Field label={t("hosts.editor.passphrase")} hint={t("hosts.editor.passphraseHint")}>
                    <input aria-label={t("hosts.editor.passphrase")} type="password" value={passphrase} onChange={(event) => { setPassphrase(event.target.value); setSaveError(false) }} autoComplete="new-password" />
                  </Field>}
                  {useKey && <small className="field-wide">{zh?'优先使用私钥，改用密码前会询问你。':'Private key first. Rocker asks before using a password.'}</small>}
                </>}
                {!connectOnSave && <>
                  <Field label={zh?'初始工作目录':'Initial directory'} wide>
                    <input value={draft.initialDirectory ?? ''} maxLength={4096} pattern="/.*" title={zh?'请输入绝对路径':'Use an absolute path'}
                      placeholder={zh?'留空使用服务器默认目录':'Use the server default if blank'}
                      onChange={event => update('initialDirectory',event.target.value || undefined)}/>
                  </Field>
                  {!jumps.length && <button type="button" disabled className="host-chaining field-wide">{zh?'跳板机':'Host chaining'}<small>{zh?'功能正在开发中':'In development'}</small></button>}
                </>}
              </div>
            </section>

            <details className="host-editor-section" open={profile?.ssh?.interactive === "only" || undefined}>
              <summary><ChevronRight size={15} aria-hidden="true" />{t("hosts.editor.advanced")}</summary>
              <div className="host-editor-section-grid">
                <Field label={zh ? "交互认证" : "Keyboard-interactive"} wide>
                  <select value={draft.ssh?.interactive ?? ""} onChange={event => setOptions({ interactive: event.target.value === "only" ? "only" : event.target.value === "after-primary" ? "after-primary" : undefined })}>
                    <option value="">{zh ? "关闭" : "Off"}</option>
                    <option value="after-primary">{zh ? "首次认证后继续（MFA）" : "After primary authentication (MFA)"}</option>
                    <option value="only">{zh ? "仅交互认证" : "Interactive only"}</option>
                  </select>
                </Field>
                {!!profile?.ssh?.jumpHostIds?.length && Array.from({ length: Math.min(3, jumps.length + 1) }, (_, i) =>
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
                <Field label={t("hosts.editor.platform")}>
                  <select value={draft.platform ?? ""} onChange={(event) => update("platform", event.target.value ? event.target.value as NonNullable<HostProfile["platform"]> : undefined)}>
                    <option value="">{t("hosts.editor.platformDefault")}</option>
                    <option value="ubuntu">Ubuntu</option>
                    <option value="debian">Debian</option>
                    <option value="linux">Linux</option>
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
              </div>
            </details>
            </div>
            {!connectOnSave && <section className="host-appearance host-editor-section">
              <h3><Server size={17}/>{zh?'主机卡片':'Host card'}</h3>
              <div className="host-card-shell">
                <div className="host-card"><HostCardContent host={{ ...draft, name: name || title }}>
                  {renaming ? <input autoFocus id="host-name" maxLength={256} value={draft.name} placeholder={draft.host}
                    aria-label={t('hosts.editor.label')} aria-invalid={nameConflict} onFocus={event => event.target.select()}
                    onChange={event => update('name', event.target.value)}
                    onKeyDown={event => {
                      if (event.nativeEvent.isComposing || !['Enter','Escape'].includes(event.key)) return
                      event.preventDefault(); event.stopPropagation()
                      if (event.key === 'Escape') update('name',beforeRename ?? profile?.name ?? '')
                      setBeforeRename(undefined); rename.current?.focus()
                    }} /> : undefined}
                </HostCardContent></div>
                <div className="host-card-inline-actions"><button ref={rename} type="button" className="icon-button" aria-label={renaming ? (zh?'完成改名':'Finish rename') : (zh?'修改主机名称':'Rename host')}
                  onClick={() => setBeforeRename(renaming ? undefined : draft.name)}>{renaming ? <Check size={15}/> : <Pencil size={15}/>}</button></div>
              </div>
              {nameConflict && <small className="field-error" role="alert">{t('hosts.editor.nameConflict')}</small>}
              <h3><SquareTerminal size={17}/>{zh?'终端外观':'Terminal appearance'}</h3>
              <div className="host-sample" data-theme={workspaceTheme || undefined}>
                <div>{target.username || 'user'}@{target.host || 'host'}:<b>{draft.initialDirectory || '~'}</b>$ ls</div>
                <div><b>apps/</b>　logs/　README.md</div><div>$ ▏</div>
              </div>
              <div className="host-editor-section-grid">
                {themeOverride !== undefined && <Field label={t('settings.hostTheme')}>
                  <select aria-label={t('settings.hostTheme')} disabled={themeDisabled} value={workspaceTheme} onChange={event => setWorkspaceTheme(event.target.value as ThemeId | '')}>
                    <option value="">{t('settings.useGlobalTheme')}</option><option value="forest">{t('settings.theme.forest')}</option><option value="dracula">{t('settings.theme.dracula')}</option><option value="paper">{t('settings.theme.paper')}</option>
                  </select>
                </Field>}
                <Field label={t('hosts.editor.charset')}>
                  <select value={draft.charset ?? 'utf-8'} onChange={event => update('charset',event.target.value as HostProfile['charset'])}>
                    <option value="utf-8">UTF-8</option><option value="gb18030">GB18030</option><option value="iso-8859-1">ISO-8859-1</option>
                  </select>
                </Field>
              </div>
            </section>}
          </div>
          <footer className="drawer-footer host-editor-footer">
            {!saveError && !connectOnSave && <code>ssh {target.username || 'user'}@{target.host || 'host'}{target.port !== 22 && ` -p ${target.port}`}</code>}
            {saveError && <p className="inline-error" role="status">{t(connectOnSave ? "hosts.editor.directError" : "hosts.editor.saveError")}</p>}
            <div className="host-editor-actions">
              <button className="secondary-command" type="button" onClick={onClose} disabled={isSaving && !connectOnSave}>{t("hosts.editor.cancel")}</button>
              <button className="primary-command" type="submit" disabled={isSaving || isChoosingKey || matches.length > 1}>{isSaving ? t(connectOnSave ? "terminal.connecting" : "hosts.editor.saving") : saveLabel}</button>
            </div>
          </footer>
        </form>
      </aside>
    </div>
  )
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
