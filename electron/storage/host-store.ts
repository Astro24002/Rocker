import { randomUUID } from "node:crypto"
import { parseOpenSSHConfig } from "../ssh/config-import"
import { assertNotReferenced, validateRoutes, validSshOptions } from "../ssh/route-plan"
import { homedir } from "node:os"
import { join } from "node:path"
import { JsonStore } from "./json-store"
import { StorageBlockedError, type LoadResult, type StorageDiagnosticSink } from "./storage-result"
import type { HostCharset, HostEnvironment, HostPlatform, HostProfile, HostThemeColor, StoredHostDocument } from "./types"

const defaultDocument: StoredHostDocument = { hosts: [] }

export function hostNameKey(name: string): string {
  return name.trim().normalize("NFKC").toLowerCase()
}

export function uniqueHostName(name: string, existingNames: Iterable<string>): string {
  const base = name.trim().slice(0, 256).trimEnd()
  const taken = new Set(Array.from(existingNames, hostNameKey))
  if (!taken.has(hostNameKey(base))) return base
  for (let suffixNumber = 2; ; suffixNumber += 1) {
    const suffix = ` (${suffixNumber})`
    const candidate = `${base.slice(0, 256 - suffix.length).trimEnd()}${suffix}`
    if (!taken.has(hostNameKey(candidate))) return candidate
  }
}

export class HostStore {
  private readonly store: JsonStore<StoredHostDocument>

  public constructor(filePath: string, onDiagnostic?: StorageDiagnosticSink) {
    this.store = createJsonStore(filePath, onDiagnostic)
  }

  public async loadWithStatus(options: { consumeHealth?: boolean } = {}): Promise<LoadResult<HostProfile[]>> {
    return mapLoadResult(await this.store.load(options), (document) => normalizeHostDocument(document)?.hosts ?? [])
  }

  public async list(): Promise<HostProfile[]> {
    const result = await this.loadWithStatus()
    if (result.status === "blocked") throw new StorageBlockedError(result.issue)
    return result.value.map((host) => ({ ...host }))
  }

  public async save(profile: HostProfile): Promise<void> {
    const normalized = normalizeHostProfile(profile)
    if (!normalized) throw new Error("Host profile is invalid")
    await this.store.update((document) => {
      const next = normalizeHostDocument(document) ?? structuredClone(defaultDocument)
      assertUniqueHostName(next.hosts, normalized)
      const index = next.hosts.findIndex((host) => host.id === normalized.id)
      if (index === -1) next.hosts.push(normalized)
      else next.hosts[index] = normalized
      return next
    })
  }

  public async saveRedacted(
    profile: Omit<HostProfile, "identityFile"> & { hasIdentityFile: boolean }
  ): Promise<void> {
    await this.store.update((document) => {
      const next = normalizeHostDocument(document) ?? structuredClone(defaultDocument)
      const current = next.hosts.find((host) => host.id === profile.id)
      let candidate: HostProfile = profile
      if (profile.hasIdentityFile) {
        if (!current?.identityFile) throw new Error("Host identity file is unavailable")
        candidate = { ...profile, identityFile: current.identityFile }
      }
      const normalized = normalizeHostProfile(candidate)
      if (!normalized) throw new Error("Host profile is invalid")
      assertUniqueHostName(next.hosts, normalized)
      const index = next.hosts.findIndex((host) => host.id === normalized.id)
      if (index === -1) next.hosts.push(normalized)
      else next.hosts[index] = normalized
      return next
    })
  }

  public async duplicate(id: string): Promise<HostProfile> {
    let duplicate: HostProfile | undefined
    await this.store.update((document) => {
      const next = normalizeHostDocument(document) ?? structuredClone(defaultDocument)
      const source = next.hosts.find((host) => host.id === id)
      if (!source) throw new Error("Host profile was not found")
      duplicate = {
        id: randomUUID(),
        name: uniqueHostName(`${source.name} copy`, next.hosts.map((host) => host.name)),
        host: source.host,
        port: source.port,
        username: source.username,
        authMethod: "password",
        ...(source.ssh?.jumpHostIds?.length || source.ssh?.interactive ? { ssh: structuredClone(source.ssh) } : {}),
        ...(source.platform ? { platform: source.platform } : {}),
        charset: source.charset ?? "utf-8",
        ...(source.initialDirectory ? { initialDirectory: source.initialDirectory } : {}),
        themeColor: source.themeColor ?? "rocker",
        publicKeyEnabled: false,
        favorite: false,
        notes: source.notes
      }
      if (duplicate.ssh) delete duplicate.ssh.agent
      next.hosts.push(duplicate)
      return next
    })
    if (!duplicate) throw new Error("Host profile duplication failed")
    return { ...duplicate }
  }

  public async setFavorite(id: string, favorite: boolean): Promise<HostProfile> {
    let updated: HostProfile | undefined
    await this.store.update((document) => {
      const next = normalizeHostDocument(document) ?? structuredClone(defaultDocument)
      const index = next.hosts.findIndex((host) => host.id === id)
      if (index === -1) throw new Error("Host profile was not found")
      updated = { ...next.hosts[index], favorite }
      next.hosts[index] = updated
      return next
    })
    if (!updated) throw new Error("Host favorite update failed")
    return { ...updated }
  }

  public async remove(id: string): Promise<void> {
    await this.store.update((document) => {
      const next = normalizeHostDocument(document) ?? structuredClone(defaultDocument)
      assertNotReferenced(next.hosts, id)
      return { hosts: next.hosts.filter((host) => host.id !== id) }
    })
  }

  public async importOpenSSHConfig(
    text: string | import("../ssh/config-import").Directive[], homeDirectory = homedir(),
    expected?: readonly HostProfile[], selected?: ReadonlySet<string>
  ): Promise<HostProfile[]> {
    const profiles = parseOpenSSHConfig(text, homeDirectory).filter(host => !selected || selected.has(host.id))
    let imported: HostProfile[] = []
    await this.store.update((document) => {
      const next = normalizeHostDocument(document) ?? structuredClone(defaultDocument)
      if (expected && JSON.stringify(expected) !== JSON.stringify(next.hosts)) throw new Error("Host list changed since preview")
      const existingIds = new Set(next.hosts.map((host) => host.id))
      imported = []
      for (const profile of profiles) {
        if (!existingIds.has(profile.id)) {
          const candidate = { ...profile, name: uniqueHostName(profile.name, next.hosts.map((host) => host.name)) }
          next.hosts.push(candidate)
          imported.push(candidate)
          existingIds.add(profile.id)
        }
      }
      return next
    })
    return imported
  }
}

export function createHostStore(userDataPath: string, onDiagnostic?: StorageDiagnosticSink): HostStore {
  return new HostStore(join(userDataPath, "rocker.json"), onDiagnostic)
}

function createJsonStore(filePath: string, onDiagnostic?: StorageDiagnosticSink): JsonStore<StoredHostDocument> {
  return new JsonStore({
    filePath,
    store: "hosts",
    defaultValue: defaultDocument,
    recovery: "blocked",
    normalize: normalizeHostDocument,
    // A previous revision can still route the same ID directly, bypassing the new jump.
    backupLatest: document => document.hosts.some(host => host.ssh),
    blockInvalid(value) {
      return isRecord(value) && (value.version !== undefined || value.profiles !== undefined ||
        (Array.isArray(value.hosts) && value.hosts.some(row => isRecord(row) && row.ssh !== undefined)))
    },
    encode(document) {
      if (!document.hosts.some(host => host.ssh)) return document
      // A v1 reader must never silently discard a jump route and connect directly.
      return { version: 2, profiles: document.hosts }
    },
    onDiagnostic
  })
}

export function normalizeHostDocument(value: unknown): StoredHostDocument | undefined {
  if (!isRecord(value) || (value.version !== undefined && value.version !== 2)) return undefined
  const source = value.version === 2 ? value.profiles : value.hosts
  if (!Array.isArray(source)) return undefined
  const normalizedHosts = source.map(normalizeHostProfile)
  if (normalizedHosts.some((host): host is undefined => host === undefined)) return undefined
  const hosts: HostProfile[] = []
  for (const host of normalizedHosts) {
    if (!host) continue
    hosts.push({ ...host, name: uniqueHostName(host.name, hosts.map((entry) => entry.name)) })
  }
  if (value.version === 2 || hosts.some(host => host.ssh)) {
    try { validateRoutes(hosts) } catch { return undefined }
  }
  return { hosts }
}

export function validInitialDirectory(value: unknown): boolean {
  return value === undefined || value === '' || (typeof value === 'string' && value.length <= 4096 && value.startsWith('/') && !/[\x00-\x1f\x7f]/.test(value))
}

export function normalizeHostProfile(value: unknown): HostProfile | undefined {
  if (!isRecord(value)) return undefined
  if (!validInitialDirectory(value.initialDirectory)) return undefined
  if (value.ssh !== undefined && !validSshOptions(value.ssh)) return undefined
  if (!isBoundedString(value.id, 128) || !isBoundedString(value.name, 256) || !value.name.trim() || !isBoundedString(value.host, 512)) return undefined
  if (!isPort(value.port) || !isString(value.username, 256) || !isString(value.notes, 10_000)) return undefined
  if (value.authMethod !== "password" && value.authMethod !== "privateKey" && value.authMethod !== "agent") return undefined
  if (typeof value.favorite !== "boolean") return undefined
  if (value.identityFile !== undefined && !isString(value.identityFile, 4_096)) return undefined
  if (value.group !== undefined && !isString(value.group, 256)) return undefined
  const identityFile = typeof value.identityFile === "string" && value.identityFile.trim() ? value.identityFile : undefined
  const group = typeof value.group === "string" ? value.group.trim() : undefined
  const publicKeyEnabled = value.authMethod === "privateKey"
  const tags = normalizeHostTags(value.tags)
  return {
    id: value.id,
    name: value.name.trim(),
    host: value.host,
    port: value.port,
    username: value.username,
    authMethod: value.authMethod,
    ...(value.ssh ? { ssh: structuredClone(value.ssh) } : {}),
    ...(isHostPlatform(value.platform) ? { platform: value.platform } : {}),
    ...(identityFile ? { identityFile } : {}),
    ...(typeof value.initialDirectory === 'string' && value.initialDirectory ? { initialDirectory: value.initialDirectory } : {}),
    ...(group ? { group } : {}),
    publicKeyEnabled,
    charset: isHostCharset(value.charset) ? value.charset : "utf-8",
    themeColor: isHostThemeColor(value.themeColor) ? value.themeColor : "rocker",
    ...(isHostEnvironment(value.environment) ? { environment: value.environment } : {}),
    ...(tags ? { tags } : {}),
    favorite: value.favorite,
    notes: value.notes
  }
}

function assertUniqueHostName(hosts: readonly HostProfile[], candidate: HostProfile): void {
  const candidateKey = hostNameKey(candidate.name)
  if (hosts.some((host) => host.id !== candidate.id && hostNameKey(host.name) === candidateKey)) {
    throw new Error("Host name already exists")
  }
}

function isHostPlatform(value: unknown): value is HostPlatform {
  return value === "ubuntu" || value === "debian" || value === "linux"
}

function isHostCharset(value: unknown): value is HostCharset {
  return value === "utf-8" || value === "gb18030" || value === "iso-8859-1"
}

function isHostThemeColor(value: unknown): value is HostThemeColor {
  return value === "rocker" || value === "amber" || value === "ocean" || value === "slate"
}

function isHostEnvironment(value: unknown): value is HostEnvironment {
  return value === "production" || value === "staging" || value === "development" || value === "personal"
}

export function normalizeHostTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined
  const tags: string[] = []
  const seen = new Set<string>()
  for (const candidate of value) {
    if (typeof candidate !== "string") return undefined
    const tag = candidate.trim()
    if (tag.length === 0) continue
    if (tag.length > 64) return undefined
    const identity = tag.toLowerCase()
    if (seen.has(identity)) continue
    seen.add(identity)
    tags.push(tag)
  }
  return tags.length > 0 ? tags : undefined
}

function mapLoadResult<T, U>(result: LoadResult<T>, map: (value: T) => U): LoadResult<U> {
  if (result.status === "blocked") return { status: "blocked", issue: { ...result.issue } }
  if (result.status === "ok") return { status: "ok", value: map(result.value) }
  if (result.status === "recovered") return { status: "recovered", value: map(result.value), source: "backup" }
  return { status: "defaulted", value: map(result.value), reason: result.reason }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBoundedString(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximumLength
}

function isString(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.length <= maximumLength
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
}

export { parseOpenSSHConfig }
