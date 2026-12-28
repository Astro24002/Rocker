import type { ForwardingProfileView, HostProfile, PortStatus } from "../../app/types"

export const filters = ["all", "forwarding", "stopped", "error"] as const
const overviewLimit = 3
const remoteRanges = [[1, 4999], [5000, 9999], [10000, 19999], [20000, 29999], [30000, 39999], [40000, 65535]] as const
export interface Query {
  text: string
  status: typeof filters[number]
  range?: number
}
export const initialQuery: Query = { text: "", status: "all" }

export interface HiddenMatch {
  min: number
  label: string
  state: PortStatus
  count: number
}

export function endpoints({ runtime, profile }: ForwardingProfileView) {
  return runtime && ["forwarding", "suspended", "stopping", "starting"].includes(runtime.status) ? runtime : profile
}

export function status(row: ForwardingProfileView) {
  return row.runtime?.status ?? "stopped"
}

function byRemotePort(a: ForwardingProfileView, b: ForwardingProfileView) {
  return endpoints(a).remotePort - endpoints(b).remotePort || a.profile.id.localeCompare(b.profile.id)
}

function byRecentForward(a: ForwardingProfileView, b: ForwardingProfileView) {
  const left = a.profile.lastForwardedAt ?? ""
  const right = b.profile.lastForwardedAt ?? ""
  if (left || right) return right.localeCompare(left) || byRemotePort(a, b)
  // Profiles created before activation tracking have no reliable usage history.
  return Number(status(b) === "forwarding") - Number(status(a) === "forwarding")
    || b.profile.createdAt.localeCompare(a.profile.createdAt) || byRemotePort(a, b)
}

// Freeze IDs, not runtime objects. Search still needs the profiles beyond the first three.
export function overviewOrder(rows: ForwardingProfileView[]) {
  const groups = new Map<string, ForwardingProfileView[]>()
  for (const row of rows) {
    const group = groups.get(row.profile.hostId) ?? []
    group.push(row)
    groups.set(row.profile.hostId, group)
  }
  return [...groups.values()].flatMap(group => group.sort(byRecentForward).map(row => row.profile.id))
}

function orderedRows(rows: ForwardingProfileView[], order: string[]) {
  const remaining = new Map(rows.map(row => [row.profile.id, row]))
  const ordered: ForwardingProfileView[] = []
  for (const id of order) {
    const row = remaining.get(id)
    if (row) ordered.push(row)
    remaining.delete(id)
  }
  return ordered.concat([...remaining.values()])
}

export function forwardingList(rows: ForwardingProfileView[], hosts: HostProfile[], query: Query, host?: HostProfile, order?: string[]) {
  const text = query.text.trim().toLowerCase()
  const filtering = !!text || query.status !== "all" || !!(host && query.range)
  const matches = (...fields: (string | number | undefined)[]) => fields.some(field => String(field ?? "").toLowerCase().includes(text))
  const inventory = new Map(hosts.map(item => [item.id, item]))
  const scoped = host ? rows.filter(row => row.profile.hostId === host.id) : orderedRows(rows, order ?? overviewOrder(rows))
  const totals = new Map<string, number>()
  const counts = { all: 0, forwarding: 0, stopped: 0, error: 0 }
  const ranges = [{ min: 0, label: "", active: 0, total: 0 },
    ...remoteRanges.map(([min, max]) => ({ min, label: `${min}–${max}`, active: 0, total: 0 }))]
  const byHost = new Map<string, ForwardingProfileView[]>()
  const hidden = new Map<string, HiddenMatch>()
  for (const row of scoped) {
    const id = row.profile.hostId
    totals.set(id, (totals.get(id) ?? 0) + 1)
    const owner = inventory.get(id)
    const route = endpoints(row)
    const state = status(row)
    const matchesStatus = query.status === "all" || state === query.status
    const matchesRule = matches(row.profile.name, route.localPort, route.remotePort)
    if (host) {
      // Range totals cover the host inventory. Status counts follow the search and selected range.
      const index = remoteRanges.findIndex(([min, max]) => route.remotePort >= min && route.remotePort <= max)
      if (index < 0) continue
      const range = ranges[index + 1]
      for (const bucket of [ranges[0], range]) {
        bucket.total++
        if (state === "forwarding") bucket.active++
      }
      if (!matchesRule) continue
      const outsideRange = query.range !== undefined && query.range !== range.min
      if (text && (outsideRange || !matchesStatus)) {
        const key = `${range.min}-${state}`
        const item = hidden.get(key)
        if (item) item.count++
        else hidden.set(key, { min: range.min, label: range.label, state, count: 1 })
      }
      if (outsideRange) continue
    } else if (!matchesRule && !matches(owner?.name, owner?.host)) continue
    counts.all++
    if (state === "forwarding" || state === "stopped" || state === "error") counts[state]++
    if (!matchesStatus) continue
    const group = byHost.get(id) ?? []
    group.push(row)
    byHost.set(id, group)
  }
  const groups = Array.from(byHost, ([id, rules]) => ({
    id, host: inventory.get(id), total: totals.get(id) ?? rules.length,
    rules: host ? rules.sort(byRemotePort) : rules.slice(0, overviewLimit)
  }))
  const hiddenMatches = [...hidden.values()].sort((a, b) => a.min - b.min || a.state.localeCompare(b.state))
  return { groups, counts, ranges, filtering, hiddenMatches }
}
