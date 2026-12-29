import { createHash } from "node:crypto"
import { homedir, userInfo } from "node:os"
import { isAbsolute, join } from "node:path"
import type { HostProfile } from "../storage/types"
import { validateRoutes } from "./route-plan"

export const maxConfigBytes = 2 * 1024 * 1024

export class ConfigImportError extends Error {
  constructor(readonly line: number, readonly code: "syntax" | "unsupported" | "port" | "size" | "identity" | "target" | "include" | "route" | 'header' | 'quotes' | 'encoding' | 'count') {
    super("SSH config " + code + " at line " + line)
  }
}

export interface Directive {
  key: string
  values: string[]
  line: number
}

export function tokenize(raw: string, line: number): Directive | undefined {
  const source = raw.trim()
  if (!source || source.startsWith("#")) return
  const prefix = /^([a-z]+)(?:\s*=\s*|\s+)/i.exec(source)
  if (!prefix || /[\x00-\x08\x0a-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]/.test(source)) {
    throw new ConfigImportError(line, "syntax")
  }
  const key = prefix[1].toLowerCase()
  const values: string[] = []
  let quoted = false
  let token = ""
  for (let i = prefix[0].length; i < source.length; i++) {
    const char = source[i]
    if (char === '"') quoted = !quoted
    else if (char === "\\" && source[i + 1] === '"') token += source[++i]
    else if (!quoted && char === "#" && !token) break
    else if (!quoted && /\s/.test(char)) {
      if (token) values.push(token)
      token = ""
    } else token += char
  }
  if (token) values.push(token)
  if (quoted || !values.length || (key !== "host" && key !== "include" && values.length !== 1)) throw new ConfigImportError(line, "syntax")
  if (!["host", "hostname", "user", "port", "identityfile", "proxyjump", "addkeystoagent", "include", "kbdinteractiveauthentication", "preferredauthentications"].includes(key)) {
    throw new ConfigImportError(line, "unsupported")
  }
  if (key === "port" && (!/^[1-9]\d{0,4}$/.test(values[0]) || Number(values[0]) > 65535)) throw new ConfigImportError(line, "port")
  return { key, values, line }
}

// Bounded wildcard matching without compiling user input into a regular expression.
export function matches(pattern: string, alias: string): boolean {
  let p = 0, a = 0, star = -1, restart = 0
  while (a < alias.length) {
    if (pattern[p] === "?" || pattern[p] === alias[a]) { p++; a++ }
    else if (pattern[p] === "*") { star = p++; restart = a }
    else if (star >= 0) { p = star + 1; a = ++restart }
    else return false
  }
  return /^\**$/.test(pattern.slice(p))
}

function applies(patterns: string[], alias: string): boolean {
  let positive = false
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      if (matches(pattern.slice(1), alias)) return false
    } else if (matches(pattern, alias)) positive = true
  }
  return positive
}

function evaluate(alias: string, line: number, directives: Directive[], home: string, localUser: string, userOverride?: string, portOverride?: number) {
  let active = true
  const scopes: boolean[] = []
  let explicit = false
  const fields = new Map<string, Directive>()
  for (const entry of directives) {
    if (entry.key === "include-start") scopes.push(active)
    else if (entry.key === "include-end") active = scopes.pop() ?? true
    else if (entry.key === "host") {
      active = (scopes.at(-1) ?? true) && applies(entry.values, alias)
      if (active && entry.values.includes(alias)) explicit = true
    } else if (active) {
      if (entry.key === "identityfile" && fields.has(entry.key)) throw new ConfigImportError(entry.line, "identity")
      if (!fields.has(entry.key)) fields.set(entry.key, entry)
    }
  }
  const target = fields.get("hostname")
  const host = (target?.values[0] ?? alias).replaceAll("%h", alias)
  const user = fields.get("user")
  const username = userOverride ?? user?.values[0] ?? localUser
  const port = portOverride ?? Number(fields.get("port")?.values[0] ?? 22)
  if (host.length > 512 || /[%$@*?!/\\\s]/.test(host)) throw new ConfigImportError(target?.line ?? line, "target")
  if (username.length > 256 || /[%$\s@]/.test(username)) throw new ConfigImportError(user?.line ?? line, "target")
  const key = fields.get("identityfile")
  let identityFile: string | undefined
  if (key) {
    const tokens = new Map(Object.entries({ d: home, h: host, n: alias, p: String(port), r: username, u: localUser, "%": "%" }))
    const path = key.values[0].replace(/%.|%$/g, token => {
      const value = tokens.get(token.slice(1))
      if (!value) throw new ConfigImportError(key.line, "identity")
      return value
    })
    identityFile = path.startsWith("~/") ? join(home, path.slice(2)) : path
    if (!isAbsolute(identityFile) || identityFile.length > 4096 || path.includes("$")) throw new ConfigImportError(key.line, "identity")
  }
  const preferred = fields.get("preferredauthentications")
  const kbd = fields.get("kbdinteractiveauthentication")?.values[0].toLowerCase()
  const methods = preferred?.values[0].toLowerCase()
  if ((kbd && kbd !== "yes" && kbd !== "no") || (methods && !["keyboard-interactive", "publickey", "publickey,keyboard-interactive"].includes(methods)) ||
      (kbd === "no" && methods?.includes("keyboard-interactive"))) throw new ConfigImportError(preferred?.line ?? line, "unsupported")
  const interactive = methods === "keyboard-interactive" ? "only" :
    (methods === "publickey,keyboard-interactive" || (kbd === "yes" && !methods)) ? "after-primary" : undefined
  const jump = fields.get("proxyjump")
  const profile: HostProfile = { id: "", name: alias, host, username, port, authMethod: identityFile ? "privateKey" : "agent",
    identityFile, favorite: false, notes: "", ...(interactive ? { ssh: { version: 1, interactive } } : {}) }
  return { profile, explicit, jump }
}

export function previewOpenSSHConfig(text: string | Directive[], home = homedir(), localUser = userInfo().username) {
  if (typeof text === "string" && Buffer.byteLength(text) > maxConfigBytes) throw new ConfigImportError(1, "size")
  const directives = typeof text === "string" ? text.split(/\r?\n/).flatMap((raw, index) => tokenize(raw, index + 1) ?? []) : text
  const aliases = new Map<string, number>()
  let patterns = 0
  for (const entry of directives) {
    if (entry.key === "include") throw new ConfigImportError(entry.line, "include")
    if (entry.key !== "host") continue
    patterns += entry.values.length
    for (const pattern of entry.values) {
      if (pattern.length > 256 || !/^!?[^!%$@/\\\s]+$/.test(pattern)) throw new ConfigImportError(entry.line, "target")
      if (!/[!*?]/.test(pattern) && !aliases.has(pattern)) aliases.set(pattern, entry.line)
    }
  }
  if (aliases.size > 256 || aliases.size * (directives.length + patterns) > 2_000_000) throw new ConfigImportError(1, "size")
  const entries = new Map<string, HostProfile>()
  const visiting = new Set<string>()
  function resolve(alias: string, line: number, username?: string, port?: number, dependency = false): HostProfile | undefined {
    if (visiting.has(alias) || visiting.size >= 4 || alias.length > 256 || entries.size >= 256) throw new ConfigImportError(line, "route")
    const { profile, explicit, jump } = evaluate(alias, line, directives, home, localUser, username, port)
    if (!explicit && !dependency) return
    visiting.add(alias)
    if (jump && jump.values[0].toLowerCase() !== "none") {
      const steps = jump.values[0].split(",")
      if (steps.length > 3) throw new ConfigImportError(jump.line, "route")
      const ids = steps.map(step => {
        const match = /^(?:([^@:\s]+)@)?(?:\[([0-9a-f:]+)\]|([a-z0-9_.-]+))(?::([1-9]\d{0,4}))?$/i.exec(step)
        if (!match || Number(match[4]) > 65535) throw new ConfigImportError(jump.line, "route")
        const upstream = resolve(match[2] ?? match[3], jump.line, match[1], Number(match[4]) || undefined, true)
        if (!upstream) throw new ConfigImportError(jump.line, "route")
        return upstream.id
      })
      profile.ssh = { version: 1, ...profile.ssh, jumpHostIds: ids }
    }
    visiting.delete(alias)
    const key = [alias, profile.host, profile.port, profile.username]
    if (profile.ssh) key.push(JSON.stringify(profile.ssh))
    profile.id = createHash("sha256").update(key.join("\0")).digest("hex").slice(0, 20)
    entries.set(profile.id, profile)
    return profile
  }
  for (const [alias, line] of aliases) resolve(alias, line)
  const profiles = [...entries.values()]
  try { validateRoutes(profiles) } catch { throw new ConfigImportError(1, "route") }
  return {
    profiles,
    skipsAddKeysToAgent: directives.some(entry => entry.key === "addkeystoagent")
  }
}

export function parseOpenSSHConfig(text: string | Directive[], home?: string, localUser?: string): HostProfile[] {
  return previewOpenSSHConfig(text, home, localUser).profiles
}
