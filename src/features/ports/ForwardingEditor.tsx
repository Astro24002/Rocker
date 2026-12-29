import { AlertTriangle, Check, Copy, Play, Square, Trash2, X } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ForwardingProfile } from "../../../electron/storage/types"
import type { DiscoveredPort, ForwardingProfileRequest, HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import { IconButton } from "../../components/IconButton"
import { formatPortError, normalizeRemoteAddress } from "./port-format"
import { message } from "./use-forwarding"
import { forwardingSshCommand } from "./forwarding-command"

interface EditorProps {
  sshAvailable: boolean
  host?: HostProfile
  hosts: HostProfile[]
  editing?: ForwardingProfile
  manage?: { busy: boolean; remove(): void; stop?: () => void }
  service?: DiscoveredPort
  bindAddress: ForwardingProfileRequest["localAddress"]
  log?: string
  close(): void
  save(host: HostProfile, request: ForwardingProfileRequest, start: boolean): Promise<void>
}

type HostForwardingFormState = Omit<ForwardingProfileRequest, "localPort" | "remotePort" | "autoStart"> & {
  description: string
  localPort: string
  remotePort: string
}

export function ForwardingEditor({ host, hosts, editing, service, bindAddress, log, close, save, sshAvailable, manage }: EditorProps) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const saving = submitting || !!manage?.busy
  const command = manage && host && editing && forwardingSshCommand(editing, host)
  const orphan = !!editing && !host
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])
  async function copyCommand() {
    if (!command) return
    try {
      await navigator.clipboard.writeText(command)
      setError(current => current === t("ports.shareFailed") ? undefined : current)
      setCopied(true)
    } catch {
      setCopied(false)
      setError(t("ports.shareFailed"))
    }
  }
  const [form, setForm] = useState<HostForwardingFormState>(() => ({
    name: editing?.name ?? service?.process ?? (service ? t("ports.port") + " " + service.remotePort : ""),
    description: editing?.description ?? "",
    localAddress: editing?.localAddress ?? bindAddress,
    localPort: String(editing?.localPort ?? service?.remotePort ?? 8080),
    remoteAddress: editing?.remoteAddress ?? normalizeRemoteAddress(service?.remoteAddress ?? "127.0.0.1"),
    remotePort: String(editing?.remotePort ?? service?.remotePort ?? 8080)
  }))
  useLayoutEffect(() => {
    const opener = document.activeElement
    const el = dialog.current!
    if (el.showModal) el.showModal()
    else el.open = true
    el.querySelector<HTMLElement>("select[name=host], input")?.focus()
    return () => {
      el.close?.()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  const updateField = <K extends keyof HostForwardingFormState>(key: K, value: HostForwardingFormState[K]): void => {
    setForm((current) => ({ ...current, [key]: value }))
  }

  const toRequest = (): ForwardingProfileRequest | undefined => {
    const localPort = Number(form.localPort)
    const remotePort = Number(form.remotePort)
    if (!form.name.trim()) {
      setError(t("ports.profileNameRequired"))
      return undefined
    }
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      setError(t("ports.invalidPort"))
      return undefined
    }
    if (!form.remoteAddress.trim()) {
      setError(t("ports.remoteAddressRequired"))
      return undefined
    }
    return {
      name: form.name.trim(),
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
      localAddress: form.localAddress,
      localPort,
      remoteAddress: form.remoteAddress.trim(),
      remotePort
    }
  }

  async function saveProfile(start: boolean) {
    if (orphan) return
    const owner = host ?? hosts.find(item => item.id === selected)
    if (!owner) return setError(t("ports.chooseHost"))
    const request = toRequest()
    if (!request || saving) return
    setSubmitting(true)
    try {
      await save(owner, request, start)
    } catch (reason) {
      setError(formatPortError(message(reason), t))
      setSubmitting(false)
    }
  }

  return <dialog className="forwarding-editor pf-editor" ref={dialog} aria-labelledby="forwarding-editor-title"
    onCancel={event => { event.preventDefault(); if (!saving) close() }}>
    <div className="forwarding-editor-header">
      <div><span className="view-eyebrow">{host?.name ?? t("ports.editorEyebrow")}</span>
        <h2 id="forwarding-editor-title">{editing ? t("ports.editTitle") : t("ports.newTitle")}</h2></div>
      {manage && <button className="edit-copy" disabled={saving || !command} data-copied={copied}
        title={command || t("ports.shareUnavailable")} onClick={() => void copyCommand()}>
        {copied ? <Check size={15}/> : <Copy size={15}/>}
        <span aria-live="polite">{t(copied ? "ports.shareCopied" : "ports.shareCommand")}</span>
      </button>}
      <IconButton label={t("hosts.editor.close")} disabled={saving} onClick={close}><X size={14} /></IconButton>
    </div>
    <div className="forwarding-form">
      {orphan ? <p>{editing.name} · {t("ports.hostUnavailable")}</p> : <>
        {!host && <label>{t("ports.host")}<select name="host" required value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="" disabled>{t("ports.chooseHost")}</option>
          {hosts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
        <label><span>{t("ports.profileName")}</span><input aria-label={t("ports.profileName")} value={form.name} onChange={(event) => updateField("name", event.target.value)} /></label>
        <label><span>{t("ports.description")}</span><textarea aria-label={t("ports.description")} value={form.description} onChange={(event) => updateField("description", event.target.value)} /></label>
        <div className="forwarding-form-grid">
          <label><span>{t("ports.localAddress")}</span><select aria-label={t("ports.localAddress")} value={form.localAddress} onChange={(event) => updateField("localAddress", event.target.value as HostForwardingFormState["localAddress"])}><option value="127.0.0.1">127.0.0.1</option><option value="::1">::1</option><option value="0.0.0.0">0.0.0.0</option></select></label>
          <label><span>{t("ports.localPortLabel")}</span><input aria-label={t("ports.localPortLabel")} type="number" min={1} max={65535} value={form.localPort} onChange={(event) => updateField("localPort", event.target.value)} /></label>
          <label><span>{t("ports.remoteAddress")}</span><input aria-label={t("ports.remoteAddress")} value={form.remoteAddress} onChange={(event) => updateField("remoteAddress", event.target.value)} /></label>
          <label><span>{t("ports.remotePort")}</span><input aria-label={t("ports.remotePort")} type="number" min={1} max={65535} value={form.remotePort} onChange={(event) => updateField("remotePort", event.target.value)} /></label>
        </div>
        {form.localAddress === "0.0.0.0" && <div className="forwarding-exposure-warning"><AlertTriangle size={15} /><span>{t("ports.exposureWarning")}</span></div>}
      </>}
      {manage?.stop && <button className="edit-stop" disabled={saving} onClick={manage.stop}><Square size={14}/>{t("ports.stopForwarding")}</button>}
      {editing && <div><strong>{t("ports.log")}</strong><div className="forwarding-detail-log" role="log">{log ? formatPortError(log, t) : t("ports.noLogEntries")}</div></div>}
      {error && <div className="inline-error" role="alert">{error}</div>}
    </div>
    <div className="forwarding-editor-actions">
      {manage && <button className="edit-delete" disabled={saving} onClick={manage.remove}><Trash2 size={15}/>{t("ports.deleteProfile")}</button>}
      <button className="secondary-command" disabled={saving || orphan} onClick={() => void saveProfile(false)}>{t("ports.saveProfile")}</button>
      <button className="primary-command" disabled={saving || orphan || !sshAvailable} onClick={() => void saveProfile(true)}><Play size={14}/>{t("ports.saveAndStart")}</button>
    </div>
  </dialog>
}
