import { Check, ChevronDown, Copy, LoaderCircle, Pencil, RotateCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { ForwardingProfileView, HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import { HostIcon } from "../../components/HostIcon"
import { endpoints, status } from "./forwarding-list"
import { formatAddress, statusKey } from "./port-format"

export function HostTitle({ hosts, host, onHost, onBack }: {
  hosts: HostProfile[]; host: HostProfile; onHost(host: HostProfile): void; onBack(): void
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const picker = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!expanded) return
    picker.current?.querySelector<HTMLButtonElement>("[aria-checked=true]")?.focus()
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setExpanded(false)
    }
    document.addEventListener("pointerdown", outside)
    return () => document.removeEventListener("pointerdown", outside)
  }, [expanded])
  function dismiss() {
    setExpanded(false)
    trigger.current?.focus()
  }
  return <h1 className="pf-path" aria-label={`${t("ports.title")} / ${host.name}`}>
    <button className="pf-parent" aria-label={t("ports.globalTitle")} onClick={onBack}>{t("ports.title")}</button>
    <span className="pf-slash">/</span>
    <span className="pf-picker" ref={picker} onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false)
    }} onKeyDown={e => {
      if (e.key === "Escape") return dismiss()
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return
      e.preventDefault()
      if (!expanded) return setExpanded(true)
      const choices = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      const current = choices.findIndex(item => item === document.activeElement)
      const next = e.key === "Home" ? 0 : e.key === "End" ? choices.length - 1 : current + (e.key === "ArrowDown" ? 1 : -1)
      choices[(next + choices.length) % choices.length]?.focus()
    }}>
      <button className="pf-host-trigger" ref={trigger} aria-haspopup="menu" aria-expanded={expanded} title={t("ports.switchHost")}
        onClick={() => setExpanded(!expanded)}><span className="pf-truncate">{host.name}</span><ChevronDown size={18}/></button>
      {expanded && <span className="pf-host-menu" role="menu" aria-label={t("ports.switchHost")}>
        {hosts.map(item => <button key={item.id} role="menuitemradio" aria-checked={item.id === host.id} tabIndex={-1}
          onClick={() => { dismiss(); if (host.id !== item.id) onHost(item) }}>
          <HostIcon host={item}/><span className="pf-truncate" title={item.name}>{item.name}</span>{item.id === host.id && <Check size={16}/>}
        </button>)}
      </span>}
    </span>
  </h1>
}

function Cable({ index, count }: { index: number; count: number }) {
  // Each row converges to a distinct pin on the same host.
  const offset = (index - (count - 1) / 2) * (1 - Math.min(0.3, 0.68 / count))
  const end = 50 - 100 * offset
  return <span className="cables" aria-hidden="true">
    {[0, 1].map(i => <svg key={i} viewBox="0 0 100 100" preserveAspectRatio="none">
      <path d={`M 0 50 C 56 50 44 ${end} 100 ${end}`} vectorEffect="non-scaling-stroke"/>
    </svg>)}
  </span>
}

export type RuleAction = "start" | "stop" | "resume" | "remove"

interface Props {
  detail: boolean
  row: ForwardingProfileView
  host?: HostProfile
  index: number
  count: number
  busy: boolean
  failure?: string
  sshAvailable: boolean
  edit(): void
  act(action: RuleAction): void
  copy(value: string): void
}

type SwitchProps = Pick<Props, "row" | "host" | "busy" | "sshAvailable" | "act">

function isPending(row: ForwardingProfileView, busy: boolean) {
  return busy || status(row) === "stopping" || status(row) === "starting"
}

export function ForwardingSwitch({ row, host, busy, sshAvailable, act }: SwitchProps) {
  const { t } = useI18n()
  const state = status(row)
  const active = state === "forwarding"
  const suspended = state === "suspended"
  const disabled = isPending(row, busy)
  const toggle = active ? t("ports.stopForwarding")
    : suspended ? t("ports.resumeForwarding") : t(state === "error" ? "ports.retryForwarding" : "ports.startForwarding")
  const switchProps = {
    disabled: disabled || ((!host || !sshAvailable) && !active),
    "aria-checked": active,
    title: toggle,
    onClick: () => act(active ? "stop" : suspended ? "resume" : "start")
  }
  const label = t(statusKey(state))
  return <button className="pf-text-switch text-switch" role="switch" {...switchProps} aria-busy={disabled}
    aria-label={`${row.profile.name} · ${label} · ${toggle}`}>
    <span>{label}</span>
    <i aria-hidden>{disabled ? <LoaderCircle size={12}/> : state === "error" && <RotateCw size={12}/>}</i>
  </button>
}

export function ForwardingRow({ detail, row, host, index, count, busy, failure, edit, act, copy, sshAvailable }: Props) {
  const { t } = useI18n()
  const { profile } = row
  const state = status(row)
  const { localAddress, localPort, remoteAddress, remotePort } = endpoints(row)
  const address = formatAddress(localAddress, localPort)
  const target = formatAddress(remoteAddress, remotePort)
  const disabled = isPending(row, busy)
  const local = <button className="local-port" aria-label={`${t("ports.copyAddress")} ${address}`} title={address} onClick={() => copy(address)}>
    <Copy size={14} /><code><span>{address.slice(0, -String(localPort).length)}</span>{localPort}</code>
  </button>
  return <div className="wire" data-state={state} role="group" aria-label={`${host?.name ?? profile.hostId}, ${profile.name}`}>
    {local}<Cable index={index} count={count}/>
    <button className="destination" disabled={disabled} onClick={edit} title={`${profile.name} · ${target}`}
      aria-label={`${remotePort} ${profile.name}`} aria-description={t("ports.editTitle")}>
      <code>{remotePort}</code><span>{profile.name}</span>
      {detail && <Pencil aria-hidden size={13}/>}
    </button>
    <ForwardingSwitch {...{ row, host, busy, sshAvailable, act }}/>
    {failure && !host && <span role="alert" className="inline-error">{failure}</span>}
  </div>
}
