import { ArrowLeft, ChevronRight, FolderClosed, Network, RotateCcw, Search, Server, SquareTerminal, Trash2, Unplug } from "lucide-react"
import { useMemo, useState } from "react"
import type { ConnectionHistoryItem, HostProfile } from "../../app/types"
import { IconButton } from "../../components/IconButton"
import { useI18n } from "../../i18n"

interface HistoryViewProps {
  items: ConnectionHistoryItem[]
  hosts: HostProfile[]
  disabled?: boolean
  reconnectDisabled?: boolean
  onReconnect(host: HostProfile): void
  onClear(): void
}

function groupHistory(items: ConnectionHistoryItem[]) {
  const byHost = new Map<string, ConnectionHistoryItem[]>()
  for (const item of [...items].sort((a, b) => b.connectedAt.localeCompare(a.connectedAt))) {
    const group = byHost.get(item.hostId) ?? []
    group.push(item)
    byHost.set(item.hostId, group)
  }
  return [...byHost].map(([hostId, records]) => {
    const children = new Map<string, ConnectionHistoryItem[]>()
    for (const record of records) if (record.kind === "connection") children.set(record.id, [])
    // Legacy records and entries whose parent aged out stay independent.
    const roots = records.filter(record => {
      const siblings = record.parentId && children.get(record.parentId)
      if (!siblings || record.kind === "connection") return true
      siblings.push(record)
      return false
    })
    return { hostId, roots, children }
  })
}

const icons = { connection: Unplug, ssh: SquareTerminal, sftp: FolderClosed, pf: Network }

export function HistoryView({ items, hosts, disabled = false, reconnectDisabled = false, onReconnect, onClear }: HistoryViewProps) {
  const { locale, t } = useI18n()
  const [query, setQuery] = useState("")
  const [selected, setSelected] = useState<string>()
  const groups = useMemo(() => groupHistory(items).map(group => ({ ...group, host: hosts.find(h => h.id === group.hostId) })), [items, hosts])
  const detail = groups.find(group => group.hostId === selected)
  const visible = detail ? [detail] : groups.filter(({ host }) =>
    `${host?.name ?? t("history.removedHost")} ${host?.host ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()))

  function stamp(value: string, label: string) {
    const date = new Date(value)
    const full = date.toLocaleString(locale)
    return <time data-label={label} dateTime={value} title={full}>{detail ? full : <>
      {date.toLocaleTimeString(locale, { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" })}
      <small>{date.toLocaleDateString(locale, { month: "short", day: "numeric" })}</small>
    </>}</time>
  }

  function row(item: ConnectionHistoryItem, host: HostProfile | undefined, child = false) {
    const kind = item.kind ?? "ssh"
    const Icon = icons[kind]
    return <div key={item.id} className="history-row" data-kind={kind} data-child={child}>
      <span className="history-kind"><Icon size={15} aria-hidden="true" />{t(`history.${kind}`)}</span>
      {stamp(item.connectedAt, t("history.start"))}
      {item.endedAt ? stamp(item.endedAt, t("history.end")) : <span data-label={t("history.end")}>—</span>}
      <span>{formatHistoryDuration(item, t)}</span>
      <span className="history-outcome" data-outcome={item.outcome}>{formatOutcome(item, t)}</span>
      {kind === "ssh" && <IconButton label={t("history.reconnect")} disabled={!host || reconnectDisabled} onClick={() => { if (host && !reconnectDisabled) onReconnect(host) }}><RotateCcw size={14} /></IconButton>}
    </div>
  }

  return (
    <section className="history-view">
      <header className="feature-heading history-heading-bar">
        <h1>{t("history.title")}{detail && ` / ${detail.host?.name ?? t("history.removedHost")}`}</h1>
        {detail?.host && <small>{detail.host.host}</small>}
        {!detail && <label className="search-field"><Search size={15} /><input aria-label={t("history.host")} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("common.search")} /></label>}
        {detail ? <IconButton label={t("history.title")} onClick={() => setSelected(undefined)}><ArrowLeft size={16} /></IconButton>
          : <IconButton label={t("history.clear")} disabled={disabled} onClick={() => { if (!disabled) onClear() }}><Trash2 size={16} /></IconButton>}
      </header>
      <div className="history-content" data-cards={!detail}>
        {!visible.length && <p>{t("history.empty")}</p>}
        {visible.map(({ hostId, host, roots, children }) => <section className="history-table" key={hostId}>
          {!detail && <button className="history-host" type="button" onClick={() => setSelected(hostId)}>
            <Server size={16} /><strong>{host?.name ?? t("history.removedHost")}</strong><small>{host?.host}</small>
            <span>{t("history.viewAll")}<ChevronRight size={15} /></span>
          </button>}
          <div className="history-heading"><span>{t("history.type")}</span><span>{t("history.start")}</span><span>{t("history.end")}</span><span>{t("history.duration")}</span><span>{t("history.outcome")}</span></div>
          {(detail ? roots : roots.slice(0, 1)).map(root => <div key={root.id} className="history-group">
            {row(root, host)}
            {children.get(root.id)?.map(item => row(item, host, true))}
          </div>)}
        </section>)}
      </div>
    </section>
  )
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function formatHistoryDuration(item: ConnectionHistoryItem, translate: ReturnType<typeof useI18n>["t"]): string {
  if (item.timingVersion !== 1 && item.durationMs === 0) return translate("history.durationUnknown")
  const duration = formatDuration(item.durationMs)
  return item.endReason === "interrupted" ? `${translate("history.atLeast")} ${duration}` : duration
}

function formatOutcome(item: ConnectionHistoryItem, translate: ReturnType<typeof useI18n>["t"]): string {
  if (item.endReason === "interrupted") return translate("history.outcomeInterrupted")
  if (item.kind === "pf" || item.kind === "sftp") return translate(item.endedAt ? "history.closed" : "history.open")
  if (item.outcome === "connected") return translate("history.outcomeConnected")
  if (item.outcome === "failed") return translate("history.outcomeFailed")
  return translate("history.outcomeDisconnected")
}
