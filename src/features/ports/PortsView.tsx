import { ChevronRight, Laptop, Plus, RefreshCw, Search, Server } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { AppSettings, DiscoveredPort, ForwardingProfileView, HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import { ForwardingEditor } from "./ForwardingEditor"
import { HostIcon } from "../../components/HostIcon"
import { ForwardingRow, HostTitle, type RuleAction } from "./ForwardingRow"
import { filters, forwardingList, initialQuery, type Query } from "./forwarding-list"
import { statusKey } from "./port-format"
import type { useForwarding, usePortDiscovery } from "./use-forwarding"
import "./forwarding.css"

function HostMap({ group, show, children }: { group: Group; show?: (host: HostProfile) => void; children: ReactNode }) {
  const { t } = useI18n()
  const { host, id, total } = group
  const label = host?.name ?? `${t("ports.hostUnavailable")} · ${id}`
  const open = () => host && show?.(host)
  return <section className="bay-map" aria-label={label}>
    {show && <h2><button className="host-title" disabled={!host} onClick={open}>
      <HostIcon host={host}/><b className="pf-truncate" title={label}>{label}</b>
      {host && <code className="pf-truncate" title={host.host}>{host.host}</code>}
      <span>{t("ports.viewAll").replace("{count}", String(total))}<ChevronRight size={16}/></span>
    </button></h2>}
    <div className="bay-head"><span><Laptop size={16}/>{t("ports.localPortLabel")}</span><span><Server size={15}/>{t("ports.sshHost")}</span>
      <span>{t("ports.remotePort")}</span><span>{t("ports.status")}</span></div>
    <div className="bundle">
      {show ? <button className="hub" disabled={!host} onClick={open} aria-label={`${t("ports.details")} ${label}`}><Server size={24}/></button> :
        <div className="hub"><strong><HostIcon host={host}/><span className="pf-truncate" title={label}>{label}</span></strong><code title={host?.host}>{host?.host}</code></div>}
      {children}
    </div>
  </section>
}

interface Props {
  bridge: RockerBridge
  hosts: HostProfile[]
  host?: HostProfile
  bindAddress: AppSettings["bindAddress"]
  forwarding: ReturnType<typeof useForwarding>
  discovery: ReturnType<typeof usePortDiscovery>
  missingHost?: boolean
  sshAvailable: boolean
  onHost(host: HostProfile): void
  onBack(): void
}

type Group = ReturnType<typeof forwardingList>["groups"][number]
type Editor = { row?: ForwardingProfileView; service?: DiscoveredPort; owner?: HostProfile }

export function PortsView(props: Props) {
  const { host } = props
  const { locale } = useI18n()
  const [overview, setOverview] = useState(initialQuery)
  const scrollTop = useRef(0)
  const previousHost = useRef(host?.id)
  return <section className="pf-screen" lang={locale} data-mode={host ? "host" : "global"}>
    <ForwardingPage {...props} key={host ? `host:${host.id}` : "overview"} initial={host ? initialQuery : overview}
      top={host ? 0 : scrollTop.current} restoreHostFocus={!!host && !!previousHost.current}
      remember={(query, top) => {
        previousHost.current = host?.id
        if (!host) { setOverview(query); scrollTop.current = top }
      }}/>
  </section>
}

function ForwardingPage({ host, hosts, forwarding, discovery, bridge, bindAddress, onHost, onBack, missingHost, sshAvailable,
  initial, top, remember, restoreHostFocus }: Props & {
    initial: Query; top: number; remember(query: Query, top: number): void; restoreHostFocus: boolean
  }) {
  const { t } = useI18n()
  const [query, setQuery] = useState(initial)
  const [editor, setEditor] = useState<Editor>()
  const [feedback, setFeedback] = useState<string>()
  const scroll = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const create = useRef<HTMLButtonElement>(null)
  const alive = useRef(false)
  const { rows, order, refresh, loading, busy, logs, perform } = forwarding
  const { groups, counts, ranges, filtering, available } = useMemo(() => forwardingList(rows, hosts, query, host, discovery.services, order),
    [rows, hosts, query, host, discovery.services, order])
  const placeholder = t(host ? "ports.searchHost" : "ports.searchAll")
  useLayoutEffect(() => {
    alive.current = true
    if (scroll.current) scroll.current.scrollTop = top
    if (restoreHostFocus) scroll.current?.querySelector<HTMLButtonElement>(".pf-host-trigger")?.focus()
    return () => { alive.current = false }
  }, [top, restoreHostFocus])
  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"],dialog[open],[role="menu"]') ||
        event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable],.xterm')) return
      event.preventDefault()
      search.current?.focus()
    }
    document.addEventListener("keydown", focus)
    return () => document.removeEventListener("keydown", focus)
  }, [])
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(undefined), 2000)
    return () => window.clearTimeout(timer)
  }, [feedback])

  function show(next: HostProfile) {
    remember(query, scroll.current?.scrollTop ?? 0)
    onHost(next)
  }
  async function copy(value: string, command = false) {
    try {
      await navigator.clipboard.writeText(value)
      setFeedback(t(command ? "ports.shareCopied" : "ports.copied"))
    } catch {
      setFeedback(t(command ? "ports.shareFailed" : "ports.copyFailed"))
    }
  }
  async function act({ profile, runtime }: ForwardingProfileView, action: RuleAction, saved = false) {
    if (busy.has(profile.id)) return
    if (action === "remove" && !window.confirm(t("ports.removeConfirm").replace("{name}", profile.name))) return
    const ok = await perform(profile.id, async () => {
      if (action === "remove") await bridge.ports.removeProfile(profile.id)
      else if (action === "start") await bridge.ports.startProfile(profile.id)
      else if (action === "resume" && runtime) await bridge.ports.resume(runtime.id)
      else if (action === "stop" && runtime) await bridge.ports.stop(runtime.id)
    }, action === "remove" || saved ? "profiles" : "runtime")
    if (!ok || !alive.current) return
    if (action === "remove" && !host) {
      create.current?.focus()
    } else if ((action === "remove" || action === "stop") && editor?.row?.profile.id === profile.id) {
      setEditor(undefined)
      if (action === "remove") requestAnimationFrame(() => create.current?.focus())
    }
  }
  function renderRows(group: Group) {
    return group.rules.map((row, index) => <ForwardingRow key={row.profile.id} row={row} host={group.host} detail={!!host}
      index={index} count={group.rules.length} busy={busy.has(row.profile.id)} failure={logs.get(row.profile.id)} sshAvailable={sshAvailable} copy={copy}
      edit={() => setEditor({ row, owner: group.host })} act={action => void act(row, action)}/>)
  }
  const scanError = host && discovery.error
  const scanLabel = t(discovery.busy === "connecting" ? "ports.connecting" : "ports.scan")
  const statusFilters = <div className={host ? undefined : "bay-filter"} role="group" aria-label={t("ports.status")}>
    {filters.map(key => <button key={key} data-state={key} aria-pressed={query.status === key}
      onClick={() => setQuery({ ...query, status: host && query.status === key ? "all" : key })}>
      {key !== "all" && <i aria-hidden/>}{key === "all" ? t("ports.all") : t(statusKey(key))}<b>{counts[key]}</b>
    </button>)}
  </div>
  const editing = host && editor?.row
  const current = editing && rows.find(row => row.profile.id === editing.profile.id)
  return <div className="patchbay" ref={scroll}>
    <div className="bay-inner">
      <header className="bay-toolbar">
        {host ? <HostTitle host={host} hosts={hosts} onHost={show} onBack={onBack}/> : <h1>{t("ports.title")}</h1>}
        <label><Search size={16}/><input ref={search} type="search" placeholder={placeholder} aria-label={placeholder} value={query.text}
          onChange={e => setQuery({ ...query, text: e.target.value })}/>{!query.text && <kbd>/</kbd>}</label>
        <button className="tone" title={t("ports.refreshOverview")} aria-label={t("ports.refreshOverview")} onClick={() => void refresh(host ? "profiles" : "overview")}><RefreshCw size={16}/></button>
        <button className="create" ref={create} disabled={!hosts.length} onClick={() => setEditor({ owner: host })}><Plus size={17}/>{t("ports.new")}</button>
      </header>
      {host ? <div className="pf-filters-line">
        <div className="history-filters">
          {statusFilters}
          <div role="group" aria-label={t("ports.remoteRange")}>
            {ranges.map(({ min, label, total, active }) => {
              const selected = (query.range ?? 0) === min
              const hint = t("ports.rangeCounts").replace("{range}", label || t("ports.all"))
                .replace("{active}", String(active)).replace("{total}", String(total))
              return <button key={min} aria-pressed={selected} title={hint} aria-label={hint}
                onClick={() => setQuery({ ...query, range: selected || !min ? undefined : min })}>
                {label || t("ports.all")} <b data-live={active > 0}>{active}</b>
              </button>
            })}
          </div>
        </div>
        <button className="scan" title={scanLabel} aria-label={scanLabel} disabled={!sshAvailable || !!discovery.busy} onClick={discovery.scan}>
          <RefreshCw size={14} className={discovery.busy ? "is-spinning" : ""}/><span>{scanLabel}</span>
        </button>
      </div> : statusFilters}
      {missingHost && <div role="alert" className="inline-error">{t("ports.hostUnavailable")}</div>}
      {forwarding.error && <div role="alert" className="inline-error">{forwarding.error}</div>}
      {scanError && <div role="alert" className="inline-error">{scanError}</div>}
      {feedback && <div role="status" className="pf-feedback">{feedback}</div>}
      {loading ? <div className="no-wires">{t("ports.loading")}</div> : !groups.length ? (
        !available.length && !forwarding.error && <div className="no-wires">{filtering ? <>{t("ports.noMatches")} <button
          onClick={() => setQuery(initialQuery)}>{t("ports.clear")}</button></> :
          t(host ? "ports.hostEmptyTitle" : "ports.globalEmptyTitle")}</div>
      ) : host ? <HostMap group={groups[0]}>{renderRows(groups[0])}</HostMap> : (
        <div className="overview host-overview">{groups.map(group =>
          <HostMap key={group.id} group={group} show={show}>{renderRows(group)}</HostMap>)}</div>
      )}
      {host && available.length > 0 && <section className="bay-discovery">
        <h2>{t("ports.discoveredOn").replace("{host}", host.name)}</h2>
        <div>{available.map(service => <button key={service.id} title={t("ports.forwardPort")} onClick={() => setEditor({ service, owner: host })}>
          <code>{service.remotePort}</code>{service.process ?? t("ports.unknown")}<Plus size={16}/>
        </button>)}</div>
      </section>}
    </div>
    {editor && <ForwardingEditor hosts={hosts} host={editor.owner} editing={editor.row?.profile} service={editor.service} sshAvailable={sshAvailable}
      manage={editing && {
        busy: busy.has(editing.profile.id),
        remove: () => void act(editing, "remove"),
        stop: current?.runtime?.status === "suspended" ? () => void act(current, "stop") : undefined
      }}
      bindAddress={bindAddress ?? "127.0.0.1"} log={editor.row && (logs.get(editor.row.profile.id) ?? (current ?? editor.row).runtime?.error)} close={() => setEditor(undefined)}
      save={async (owner, request, start) => {
        const profile = editor.row ? await bridge.ports.updateProfile(editor.row.profile.id, request)
          : await bridge.ports.createProfile(owner.id, request)
        setEditor(undefined)
        if (start) await act({ profile }, "start", true)
        else await refresh()
        if (alive.current && !editor.row && !host) show(owner)
      }}/>}
  </div>
}
