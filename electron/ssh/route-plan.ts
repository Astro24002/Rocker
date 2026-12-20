import { createHash } from "node:crypto"
import type { HostProfile, HostSshOptions } from "../storage/types"

export function trustAddress(profile: HostProfile, upstream: readonly HostProfile[]): string {
  if (profile.host.includes(" via ")) throw new Error("Invalid SSH route address")
  if (!upstream.length) return profile.host
  const scope = createHash("sha256").update(JSON.stringify(upstream.map(({ id, host, port, username }) =>
    [id, host, port, username]))).digest("hex")
  const address = `${profile.host} via ${upstream.map(hop => hop.host).join(" → ")} [${scope}]`
  if (address.length > 512) throw new Error("Invalid SSH route address")
  return address
}

export function validSshOptions(value: unknown): value is HostSshOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const options = value as Record<string, unknown>
  if (options.version !== 1 || Object.keys(options).some(key => !["version", "jumpHostIds", "agent", "interactive"].includes(key))) return false
  const { agent, interactive, jumpHostIds } = options
  if (agent !== undefined && agent !== "auto" && agent !== "openssh" && agent !== "pageant") return false
  if (interactive !== undefined && interactive !== "only" && interactive !== "after-primary") return false
  return jumpHostIds === undefined || (Array.isArray(jumpHostIds) && jumpHostIds.length <= 3 &&
    jumpHostIds.every(id => typeof id === "string" && !!id.trim() && id.length <= 128) &&
    new Set(jumpHostIds).size === jumpHostIds.length)
}

export function connectionRoute(hosts: readonly HostProfile[], id: string): HostProfile[] {
  const route: HostProfile[] = []
  const visited = new Set<string>()
  function append(current: string): void {
    const profile = hosts.find(host => host.id === current)
    if (!profile || visited.has(current) || visited.size >= 4 || (profile.ssh !== undefined && !validSshOptions(profile.ssh))) {
      throw new Error("Invalid SSH jump route")
    }
    visited.add(current)
    for (const upstream of profile.ssh?.jumpHostIds ?? []) append(upstream)
    route.push(profile)
  }
  append(id)
  return route
}

export function validateRoutes(hosts: readonly HostProfile[]): void {
  if (new Set(hosts.map(host => host.id)).size !== hosts.length) throw new Error("Duplicate host ID")
  for (const host of hosts) if (host.ssh) connectionRoute(hosts, host.id)
}

export function assertNotReferenced(hosts: readonly HostProfile[], id: string): void {
  if (hosts.some(host => host.ssh?.jumpHostIds?.includes(id))) throw new Error("Host is used as an SSH jump host")
}
