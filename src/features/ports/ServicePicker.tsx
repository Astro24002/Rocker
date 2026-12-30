import { Plus, Radar, RefreshCw, Search, X } from "lucide-react"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import type { DiscoveredPort, ForwardingProfileView, HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import { ForwardingSwitch, type RuleAction } from "./ForwardingRow"
import { status } from "./forwarding-list"
import { formatAddress, normalizeRemoteAddress } from "./port-format"
import type { useForwarding, usePortDiscovery } from "./use-forwarding"
import "./service-picker.css"

interface Props {
  host: HostProfile
  initialTerm: string
  forwarding: ReturnType<typeof useForwarding>
  discovery: ReturnType<typeof usePortDiscovery>
  sshAvailable: boolean
  act(row: ForwardingProfileView, action: RuleAction): void
  close(): void
  forward(service: DiscoveredPort): void
}

function matchServices(services: DiscoveredPort[], rows: ForwardingProfileView[], hostId: string) {
  const byTarget = new Map<string, ForwardingProfileView[]>()
  for (const row of rows) {
    const { hostId: owner, remoteAddress, remotePort } = row.profile
    if (owner !== hostId) continue
    const key = formatAddress(normalizeRemoteAddress(remoteAddress), remotePort)
    const matches = byTarget.get(key) ?? []
    matches.push(row)
    byTarget.set(key, matches)
  }
  return services.map(service => ({
    service,
    rules: byTarget.get(formatAddress(normalizeRemoteAddress(service.remoteAddress), service.remotePort)) ?? []
  })).sort((a, b) => a.service.remotePort - b.service.remotePort)
}

export function ServicePicker({ host, initialTerm, forwarding, discovery, sshAvailable, act, close, forward }: Props) {
  const { t } = useI18n()
  const [all, setAll] = useState(false)
  const [term, setTerm] = useState(initialTerm)
  const ref = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const checkbox = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    const opener = document.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    input.current?.focus()
    return () => {
      dialog.close?.()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  useLayoutEffect(() => { scroll.current!.scrollTop = 0 }, [term, all])

  const services = useMemo(() => matchServices(discovery.services, forwarding.rows, host.id),
    [discovery.services, forwarding.rows, host.id])
  const configured = services.filter(item => item.rules.length).length
  const query = term.trim().toLowerCase()
  const loading = !!discovery.busy || forwarding.loading
  const error = discovery.error || forwarding.error
  const hits = loading || error ? [] : services.filter(({ service }) =>
    String(service.remotePort).includes(query) || (service.process || t("ports.unknown")).toLowerCase().includes(query))
  const visible = all ? hits : hits.filter(item => !item.rules.length)
  const hidden = query ? hits.length - visible.length : 0
  const hiddenLabel = visible.length
    ? t(hidden === 1 ? "ports.configuredHidden" : "ports.configuredHiddenMany")
    : t(hidden === 1 ? "ports.configuredFound" : "ports.configuredFoundMany")
  const reveal = hidden > 0 && <button className="svc-reveal" onClick={() => {
    setAll(true)
    checkbox.current?.focus({ preventScroll: true })
  }}>
    {hiddenLabel.replace("{count}", String(hidden))} <span>{t("ports.showConfigured")}</span>
  </button>
  const empty = t(!services.length ? "ports.noServices" : query ? "ports.noServiceMatch" : "ports.allConfigured")
  const search = t("ports.serviceSearch")
  const refresh = () => {
    if (forwarding.error) void forwarding.refresh()
    discovery.scan()
  }

  return <dialog ref={ref} className="service-picker" aria-labelledby="discovery-label"
    onCancel={event => { event.preventDefault(); close() }}>
    <header>
      <Radar size={20} aria-hidden/>
      <h2 id="discovery-label">{t("ports.services")} <span>/</span> {host.name}</h2>
      <button aria-label={t("ports.rescan")} title={t("ports.rescan")} disabled={loading || !sshAvailable} onClick={refresh}>
        <RefreshCw size={16} className={loading ? "is-spinning" : ""}/>
      </button>
      <button aria-label={t("ports.closePicker")} title={t("ports.closePicker")} onClick={close}><X size={18}/></button>
    </header>
    <div className="service-filters">
      <div className="svc-search"><Search size={16} aria-hidden/>
        <input ref={input} type="search" value={term} aria-label={search} placeholder={search} onChange={e => setTerm(e.target.value)}/>
        {term && <button className="svc-clear" title={t("ports.clearSearch")} onClick={() => {
          setTerm("")
          input.current?.focus({ preventScroll: true })
        }}>{t("ports.clearTerm")}</button>}
      </div>
      <label className="svc-all"><input ref={checkbox} type="checkbox" checked={all} onChange={e => setAll(e.target.checked)}/>
        <span>{t("ports.showAll")}</span>
      </label>
    </div>
    <div className="svc-meta" role="status">
      {loading ? t("ports.scanning") : error ? t("ports.scanFailed") : <>
        <span>{t("ports.showing")} <b>{visible.length}</b> {t("ports.portCount").replace("{count}", String(services.length))}</span>
        {visible.length && reveal ? reveal : <span>{t("ports.configured").replace("{count}", String(configured))}</span>}
      </>}
    </div>
    <div className="svc-list" ref={scroll}>
      <table>
        <colgroup><col className="svc-port"/><col/><col className="svc-state"/></colgroup>
        <thead><tr><th scope="col">{t("ports.remotePort")}</th><th scope="col">{t("ports.serviceName")}</th>
          <th scope="col">{t("ports.serviceState")}</th></tr></thead>
        <tbody>{visible.map(({ service, rules }) => <tr key={service.id} data-configured={!!rules.length}>
          <td><code title={service.remoteAddress}>{service.remotePort}</code></td>
          <td title={service.process}>{service.process || t("ports.unknown")}</td>
          <td>{rules.length ? rules.map(row => <div className="svc-control" key={row.profile.id} data-state={status(row)}>
            {rules.length > 1 && <small title={row.profile.name}>{formatAddress(row.profile.localAddress, row.profile.localPort)}</small>}
            <ForwardingSwitch row={row} host={host} busy={forwarding.busy.has(row.profile.id)}
              sshAvailable={sshAvailable} act={action => act(row, action)}/>
          </div>) : <div className="svc-control">
            <button className="pf-text-switch text-switch svc-new" title={t("ports.new")} onClick={() => forward(service)}
              aria-label={`${t("ports.forwardPort")} ${service.remotePort}`}>
              <span>{t("ports.unconfigured")}</span><i aria-hidden><Plus size={13} strokeWidth={2.4}/></i>
            </button>
          </div>}</td>
        </tr>)}</tbody>
      </table>
      {!loading && !visible.length && <div className="svc-empty">{error || reveal || empty}</div>}
    </div>
  </dialog>
}
