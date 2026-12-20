import { ArrowRight, Check, ChevronDown, CircleAlert, Copy, Ellipsis, Pencil, Server, Share2, Square, Trash2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { ForwardingProfileView, HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import debian from "../../assets/platforms/debian.svg"
import ubuntu from "../../assets/platforms/ubuntu.svg"
import { endpoints, status } from "./forwarding-list"
import { formatAddress, statusKey } from "./port-format"
import { forwardingSshCommand } from "./forwarding-command"

export function HostIcon({ host }: { host?: HostProfile }) {
  const icon = host?.platform === "ubuntu" ? ubuntu : host?.platform === "debian" ? debian : undefined
  return icon ? <img alt="" width={16} height={16} src={icon} /> : <Server aria-hidden size={16} />
}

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
  row: ForwardingProfileView
  host?: HostProfile
  detail: boolean
  index: number
  count: number
  busy: boolean
  failure?: string
  sshAvailable: boolean
  edit(): void
  act(action: RuleAction): void
  copy(value: string, command?: boolean): void
}

export function ForwardingRow({ row, host, detail, index, count, busy, failure, edit, act, copy, sshAvailable }: Props) {
  const { t } = useI18n()
  const { profile } = row
  const state = status(row)
  const { localAddress, localPort, remoteAddress, remotePort } = endpoints(row)
  const address = formatAddress(localAddress, localPort)
  const target = formatAddress(remoteAddress, remotePort)
  const command = host && forwardingSshCommand(profile, host)
  const active = state === "forwarding"
  const suspended = state === "suspended"
  const disabled = busy || state === "stopping" || state === "starting"
  const toggle = active ? t("ports.pauseForwarding") : suspended ? t("ports.resumeForwarding") : t("ports.startForwarding")
  const [menu, setMenu] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !popover.current?.contains(e.target)) setMenu(false)
    }
    document.addEventListener("pointerdown", outside)
    return () => document.removeEventListener("pointerdown", outside)
  }, [menu])
  function dismiss() {
    setMenu(false)
    trigger.current?.focus()
  }
  const local = <button className="local-port" aria-label={`${t("ports.copyAddress")} ${address}`} title={address} onClick={() => copy(address)}>
    <Copy size={14} /><code><span>{address.slice(0, -String(localPort).length)}</span>{localPort}</code>
  </button>
  return <div className="wire" data-state={state} role="group" aria-label={`${host?.name ?? profile.hostId}, ${profile.name}`}>
    {detail ? <>
      {local}<Cable index={index} count={count}/>
      <button className="destination" disabled={disabled} onClick={edit} title={`${profile.name} · ${target}`}>
        <code>{remotePort}</code><span>{profile.name}</span>
      </button>
    </> : <>
      <button className="rule-name" disabled={!host || disabled} onClick={edit} title={profile.name}><span>{profile.name}</span></button>
      {local}<ArrowRight aria-hidden className="port-arrow" size={17}/><code className="remote-number" title={target}>{remotePort}</code>
    </>}
    <div className="route-state">{(state === "error" || failure) && host ? <button disabled={disabled} onClick={edit} title={t("ports.log")}>
      <CircleAlert size={14}/>{t(statusKey(state))}</button> : t(statusKey(state))}</div>
    <button className="power" role="switch" disabled={disabled || ((!host || !sshAvailable) && !active)} aria-checked={active} aria-label={`${toggle} ${profile.name}`}
      title={toggle} onClick={() => act(active ? "stop" : suspended ? "resume" : "start")}><span/></button>
    <div className="wire-menu" ref={popover} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false) }}
      onKeyDown={e => { if (e.key === "Escape") dismiss() }}>
      <button ref={trigger} aria-expanded={menu} aria-label={`${t("ports.actions")} ${profile.name}`} onClick={() => setMenu(!menu)}><Ellipsis size={18}/></button>
      {menu && <div className="wire-popup" data-above={(trigger.current?.getBoundingClientRect().bottom ?? 0) > window.innerHeight - 190}>
        <button disabled={!host || disabled} onClick={() => { dismiss(); edit() }}><Pencil size={14}/>{t("ports.editProfile")}</button>
        <button disabled={!command} title={!command ? t("ports.shareUnavailable") : command} onClick={() => { dismiss(); if (command) copy(command, true) }}><Share2 size={14}/>{t("ports.shareCommand")}</button>
        {suspended && <button disabled={busy} onClick={() => { dismiss(); act("stop") }}><Square size={14}/>{t("ports.stopForwarding")}</button>}
        <button disabled={disabled} onClick={() => { dismiss(); act("remove") }}><Trash2 size={14}/>{t("ports.removeProfile")}</button>
      </div>}
    </div>
    {failure && !host && <span role="alert" className="inline-error">{failure}</span>}
  </div>
}
