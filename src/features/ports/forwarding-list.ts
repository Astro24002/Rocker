import type { DiscoveredPort, ForwardingProfileView, HostProfile } from "../../app/types"
import { normalizeRemoteAddress } from "./port-format"

export const filters = ["all", "forwarding", "stopped", "error"] as const
export const columns = ["name", "localPort", "remotePort", "status"] as const
export type Column = typeof columns[number]
export interface Query {
  text: string
  status: typeof filters[number]
  column: Column
  ascending: boolean
  collapsed: Record<string, boolean>
  filtered: Record<string, boolean>
}
export const initialQuery: Query = { text: "", status: "all", column: "remotePort", ascending: true, collapsed: {}, filtered: {} }

export function endpoints({ runtime, profile }: ForwardingProfileView) {
  return runtime && ["forwarding", "suspended", "stopping", "starting"].includes(runtime.status) ? runtime : profile
}

export function status(row: ForwardingProfileView) {
  return row.runtime?.status ?? "stopped"
}

function sortField(row: ForwardingProfileView, key: Column) {
  if (key === "name") return row.profile.name
  if (key === "status") return status(row)
  return endpoints(row)[key]
}

export function forwardingList(rows: ForwardingProfileView[], hosts: HostProfile[], query: Query, host?: HostProfile, services: DiscoveredPort[] = []) {
  const text = query.text.trim().toLowerCase()
  const filtering = !!text || query.status !== "all"
  const matches = (...fields: (string | number | undefined)[]) => fields.some(field => String(field ?? "").toLowerCase().includes(text))
  const inventory = new Map(hosts.map(item => [item.id, item]))
  const scoped = host ? rows.filter(row => row.profile.hostId === host.id) : rows
  const results = scoped.filter(row => {
    const owner = inventory.get(row.profile.hostId)
    const route = endpoints(row)
    return matches(row.profile.name, route.localPort, route.remotePort) || (!host && matches(owner?.name, owner?.host))
  })
  const counts = { all: results.length, forwarding: 0, stopped: 0, error: 0 }
  const byHost = new Map<string, ForwardingProfileView[]>()
  for (const row of results) {
    const state = status(row)
    if (state === "forwarding" || state === "stopped" || state === "error") counts[state]++
    if (query.status !== "all" && state !== query.status) continue
    const id = row.profile.hostId
    const group = byHost.get(id) ?? []
    group.push(row)
    byHost.set(id, group)
  }
  const groups = Array.from(byHost, ([id, rules], index) => {
    rules.sort((a, b) => {
      const x = sortField(a, query.column)
      const y = sortField(b, query.column)
      const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))
      return (query.ascending ? order : -order) || a.profile.id.localeCompare(b.profile.id)
    })
    const collapsed = filtering ? query.filtered[id] ?? false : query.collapsed[id] ?? index >= 2
    return { id, host: inventory.get(id), rules, collapsed }
  })
  const available = host && query.status === "all" ? services.filter(service =>
    matches(service.process, service.remotePort) && !scoped.some(({ profile }) =>
      profile.remotePort === service.remotePort && profile.remoteAddress === normalizeRemoteAddress(service.remoteAddress))) : []
  return { groups, counts, filtering, available }
}
