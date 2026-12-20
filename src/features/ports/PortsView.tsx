import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, CircleAlert, Laptop, Plus, RefreshCw, Search, Server } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { AppSettings, DiscoveredPort, ForwardingProfileView, HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import { ForwardingEditor } from "./ForwardingEditor"
import { ForwardingRow, HostIcon, HostTitle, type RuleAction } from "./ForwardingRow"
import { columns, filters, forwardingList, initialQuery, status, type Query } from "./forwarding-list"
import { statusKey } from "./port-format"
import type { useForwarding, usePortDiscovery } from "./use-forwarding"
import "./forwarding.css"

function HostGroups({ groups, filtering, query, setQuery, show, renderRows }: {
  groups: Group[]; filtering: boolean; query: Query; setQuery(query: Query): void
  show(host: HostProfile): void; renderRows(group: Group): ReactNode
}) {
  const { t } = useI18n()
  const field = filtering ? "filtered" : "collapsed"
  const allOpen = groups.every(group => !group.collapsed)
  const labels = { name: t("ports.name"), localPort: t("ports.localPortLabel"), remotePort: t("ports.remotePort"), status: t("ports.status") }
  const short = { ...labels, name: t("ports.cardName"), localPort: t("session.info.local"), remotePort: t("session.info.remote") }
  return <div className="host-register">
    <div className="list-columns">
      {columns.map(column => {
        const selected = column === query.column
        const Arrow = query.ascending ? ArrowUp : ArrowDown
        return <button key={column} data-column={column} aria-label={labels[column]}
          aria-description={selected ? t(query.ascending ? "ports.ascending" : "ports.descending") : undefined}
          onClick={() => setQuery({ ...query, column, ascending: !selected || !query.ascending })}>
          <span className="full-label">{labels[column]}</span><span className="short-label">{short[column]}</span>
          {selected && <Arrow size={14}/>}
        </button>
      })}
      <button className="fold-groups" onClick={() => setQuery({ ...query, [field]: Object.fromEntries(groups.map(group => [group.id, allOpen])) })}>
        {t(allOpen ? "ports.collapseAll" : "ports.expandAll")}
      </button>
    </div>
    {groups.map(group => {
      const { id, host, rules, collapsed } = group
      const label = host?.name ?? `${t("ports.hostUnavailable")} · ${id}`
      const running = rules.filter(row => status(row) === "forwarding").length
      const errors = rules.filter(row => status(row) === "error").length
      return <section key={id} className="host-group" aria-label={label}>
        <header>
          <button className="disclose" aria-controls={`pf-${id}`} aria-expanded={!collapsed}
            aria-label={`${t(collapsed ? "ports.expand" : "ports.collapse")} ${label}`}
            onClick={() => setQuery({ ...query, [field]: { ...query[field], [id]: !collapsed } })}>
            {collapsed ? <ChevronRight size={17}/> : <ChevronDown size={17}/>}
          </button>
          <h2><button disabled={!host} onClick={() => host && show(host)}><HostIcon host={host}/><span className="pf-truncate" title={label}>{label}</span></button></h2>
          {host && <code title={host.host}>{host.host}</code>}
          <div className="host-totals">
            {!!errors && <span><CircleAlert size={14}/>{errors} {t("ports.status.error")}</span>}
            <span>{filtering ? `${rules.length} ${t("ports.matched")}` : `${running} / ${rules.length} ${t("ports.running")}`}</span>
          </div>
          <button className="open-bay" disabled={!host} onClick={() => host && show(host)} aria-label={`${t("ports.details")} ${label}`}>
            <span>{t("ports.details")}</span><ChevronRight size={15}/>
          </button>
        </header>
        <div hidden={collapsed} id={`pf-${id}`}>{!collapsed && renderRows(group)}</div>
      </section>
    })}
  </div>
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
  const [overview, setOverview] = useState(initialQuery)
  const scrollTop = useRef(0)
  const previousHost = useRef(host?.id)
  return <section className="pf-screen" data-mode={host ? "host" : "global"}>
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
  const { rows, refresh, loading, busy, logs, perform } = forwarding
  const { groups, counts, filtering, available } = useMemo(() => forwardingList(rows, hosts, query, host, discovery.services),
    [rows, hosts, query, host, discovery.services])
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
  async function act({ profile, runtime }: ForwardingProfileView, action: RuleAction) {
    if (busy.has(profile.id)) return
    if (action === "remove" && !window.confirm(t("ports.removeConfirm").replace("{name}", profile.name))) return
    const ok = await perform(profile.id, async () => {
      if (action === "remove") await bridge.ports.removeProfile(profile.id)
      else if (action === "start") await bridge.ports.startProfile(profile.id)
      else if (action === "resume" && runtime) await bridge.ports.resume(runtime.id)
      else if (action === "stop" && runtime) await bridge.ports.stop(runtime.id)
    })
    if (ok && action === "remove" && alive.current) create.current?.focus()
  }
  function renderRows(group: Group) {
    return group.rules.map((row, index) => <ForwardingRow key={row.profile.id} row={row} host={group.host} detail={!!host}
      index={index} count={group.rules.length} busy={busy.has(row.profile.id)} failure={logs.get(row.profile.id)} sshAvailable={sshAvailable} copy={copy}
      edit={() => setEditor({ row, owner: group.host })} act={action => void act(row, action)}/>)
  }
  const scanError = host && discovery.error
  return <div className="patchbay" ref={scroll}>
    <div className="bay-inner">
      <header className="bay-toolbar">
        {host ? <HostTitle host={host} hosts={hosts} onHost={show} onBack={onBack}/> : <h1>{t("ports.title")}</h1>}
        <label><Search size={16}/><input ref={search} type="search" placeholder={placeholder} aria-label={placeholder} value={query.text}
          onChange={e => setQuery({ ...query, text: e.target.value, filtered: {} })}/>{!query.text && <kbd>/</kbd>}</label>
        <button className="tone" title={t("ports.refreshOverview")} aria-label={t("ports.refreshOverview")} onClick={() => void refresh()}><RefreshCw size={16}/></button>
        <button className="create" ref={create} disabled={!hosts.length} onClick={() => setEditor({ owner: host })}><Plus size={17}/>{t("ports.new")}</button>
      </header>
      <div className="bay-filter" role="group" aria-label={t("ports.status")}>
        {filters.map(key => <button key={key} data-state={key} aria-pressed={query.status === key}
          onClick={() => setQuery({ ...query, status: key, filtered: {} })}>
          {key !== "all" && <i aria-hidden/>}{key === "all" ? t("ports.all") : t(statusKey(key))}<b>{counts[key]}</b>
        </button>)}
        {host && <button className="scan" disabled={!sshAvailable || !!discovery.busy} onClick={discovery.scan}>
          <RefreshCw size={14} className={discovery.busy ? "is-spinning" : ""}/>{t(discovery.busy === "connecting" ? "ports.connecting" : "ports.scan")}
        </button>}
      </div>
      {missingHost && <div role="alert" className="inline-error">{t("ports.hostUnavailable")}</div>}
      {forwarding.error && <div role="alert" className="inline-error">{forwarding.error}</div>}
      {scanError && <div role="alert" className="inline-error">{scanError}</div>}
      {feedback && <div role="status" className="pf-feedback">{feedback}</div>}
      {loading ? <div className="no-wires">{t("ports.loading")}</div> : !groups.length ? (
        !available.length && !forwarding.error && <div className="no-wires">{filtering ? <>{t("ports.noMatches")} <button
          onClick={() => setQuery({ ...query, text: "", status: "all", filtered: {} })}>{t("ports.clear")}</button></> :
          t(host ? "ports.hostEmptyTitle" : "ports.globalEmptyTitle")}</div>
      ) : host ? <div className="bay-map">
        <div className="bay-head"><span><Laptop size={16}/>{t("ports.localPortLabel")}</span><span><Server size={15}/>{t("ports.sshHost")}</span>
          <span>{t("ports.remotePort")}</span><span>{t("ports.status")}</span></div>
        <section className="bundle" aria-label={host.name}>
          <div className="hub"><strong><HostIcon host={host}/><span className="pf-truncate" title={host.name}>{host.name}</span></strong><code title={host.host}>{host.host}</code></div>
          {renderRows(groups[0])}
        </section>
      </div> : <HostGroups {...{ groups, filtering, query, setQuery, show, renderRows }}/>}
      {host && available.length > 0 && <section className="bay-discovery">
        <h2>{t("ports.discoveredOn").replace("{host}", host.name)}</h2>
        <div>{available.map(service => <button key={service.id} title={t("ports.forwardPort")} onClick={() => setEditor({ service, owner: host })}>
          <code>{service.remotePort}</code>{service.process ?? t("ports.unknown")}<Plus size={16}/>
        </button>)}</div>
      </section>}
    </div>
    {editor && <ForwardingEditor hosts={hosts} host={editor.owner} editing={editor.row?.profile} service={editor.service} sshAvailable={sshAvailable}
      bindAddress={bindAddress ?? "127.0.0.1"} log={editor.row && (logs.get(editor.row.profile.id) ?? editor.row.runtime?.error)} close={() => setEditor(undefined)}
      save={async (owner, request, start) => {
        const profile = editor.row ? await bridge.ports.updateProfile(editor.row.profile.id, request)
          : await bridge.ports.createProfile(owner.id, request)
        setEditor(undefined)
        if (start) await act({ profile }, "start")
        else await refresh()
        if (alive.current && !editor.row && !host) show(owner)
      }}/>}
  </div>
}
