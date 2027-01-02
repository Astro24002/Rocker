import { createHash } from "node:crypto"
import { connectionRoute, trustAddress } from "./route-plan"
import { resolveAgent } from "./agent-resolver"
import type { CredentialVault } from "../storage/credentials"
import type { HostStore } from "../storage/host-store"
import type { SettingsStore } from "../storage/settings-store"
import {
  ConnectionResolutionError,
  type ConnectionAcquireRequest,
  type ResolvedConnectionRequest
} from "./connection-manager"
import type { HostKeyStore } from "./host-keys"

export interface ConnectionResolverDependencies {
  hosts: Pick<HostStore, "list">
  credentials: Pick<CredentialVault, "get">
  settings: Pick<SettingsStore, "get">
  hostKeys: Pick<HostKeyStore, "get">
  agentPath?: () => string | undefined
  serialize?<T>(read: () => Promise<T>): Promise<T>
}

export function createConnectionResolver(
  dependencies: ConnectionResolverDependencies
): (request: ConnectionAcquireRequest) => Promise<ResolvedConnectionRequest> {
  return async (request) => {
    try {
      throwIfCancelled(request.signal)
      const [hosts, settings] = await Promise.all([dependencies.hosts.list(), dependencies.settings.get()])
      throwIfCancelled(request.signal)
      const draft = request.firstLogin
      if (draft && (request.kind !== "terminal" || draft.profile.id !== request.hostId || hosts.some(host => host.id === request.hostId))) {
        throw new ConnectionResolutionError("Invalid first login target", "configuration")
      }
      const route = connectionRoute(draft ? [...hosts, draft.profile] : hosts, request.hostId)
      const segments: ResolvedConnectionRequest[] = []
      for (const [index, profile] of route.entries()) {
        const trustHost = trustAddress(profile, route.slice(0, index))
        const interactive = profile.ssh?.interactive
        const primary = interactive !== "only"
        if (primary && profile.authMethod === "privateKey" && !profile.identityFile) {
          throw new ConnectionResolutionError("Private key path is missing", "configuration")
        }

        const credential = (key: "password" | "passphrase") => draft && profile.id === draft.profile.id
          ? draft.credentials?.[key] : dependencies.credentials.get(profile.id, key)
        const [password, passphrase, storedHostKey] = await Promise.all([
          primary && profile.authMethod === "password" ? credential("password") : undefined,
          primary && profile.authMethod === "privateKey" ? credential("passphrase") : undefined,
          dependencies.hostKeys.get(trustHost, profile.port)
        ])
        throwIfCancelled(request.signal)
        if (primary && profile.authMethod === "password" && password === undefined) {
          throw new ConnectionResolutionError("Password credential is missing", "authentication")
        }
        const agent = primary && profile.authMethod === "agent"
          ? await resolveAgent(profile.ssh?.agent, dependencies.agentPath?.())
          : undefined
        throwIfCancelled(request.signal)
        if (primary && profile.authMethod === "agent" && !agent) {
          throw new ConnectionResolutionError("SSH agent endpoint is missing", "configuration")
        }
        segments.push({
          ...(index ? { trustHost } : {}),
          ...(interactive ? { interactive } : {}),
          host: profile.host,
          port: profile.port,
          username: profile.username,
          authMethod: profile.authMethod,
          ...(profile.identityFile ? { identityFile: profile.identityFile } : {}),
          ...(password !== undefined ? { password } : {}),
          ...(passphrase !== undefined ? { passphrase } : {}),
          ...(agent ? { agent } : {}),
          readyTimeoutMs: settings.connectionTimeout * 1_000,
          keepaliveSeconds: settings.keepaliveSeconds,
          platform: profile.platform,
          knownHostKeyFingerprint: storedHostKey ?? null,
          securityContextKey: securityContextKey({
            host: profile.host,
            port: profile.port,
            username: profile.username,
            authMethod: profile.authMethod,
            identityFile: profile.identityFile,
            agent,
            password,
            passphrase
          })
        })
      }
      const target = segments.pop()!
      const login = request.terminalLogin
      const profile = route.at(-1)!
      if (login && request.kind === 'terminal') {
        login.initialDirectory = profile.initialDirectory
        if (target.authMethod === 'privateKey' && target.interactive !== 'only') {
          let previous: string | undefined
          const read = async () => {
            throwIfCancelled(request.signal)
            if (draft) return draft.credentials?.password
            const current = (await dependencies.hosts.list()).find(h => h.id === profile.id)
            throwIfCancelled(request.signal)
            if (JSON.stringify(current) !== JSON.stringify(profile)) throw new Error('Host changed')
            return dependencies.credentials.get(profile.id, 'password')
          }
          target.fallbackLogin = {
            async load() {
              // This deferred read runs after resolution, outside its error boundary.
              try {
                const saved = await (dependencies.serialize ? dependencies.serialize(read) : read())
                throwIfCancelled(request.signal)
                previous = saved
                return saved
              } catch {
                throwIfCancelled(request.signal)
                throw new ConnectionResolutionError('SSH fallback credential could not be resolved')
              }
            },
            stage(password) {
              throwIfCancelled(request.signal)
              login.passwordChange = { profile, previous, password }
              previous = undefined
            }
          }
        }
      }
      return segments.length ? { ...target, hops: segments } : target
    } catch (error) {
      throwIfCancelled(request.signal)
      if (error instanceof ConnectionResolutionError) throw error
      throw new ConnectionResolutionError("SSH connection configuration could not be resolved", "configuration")
    }
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ConnectionResolutionError("SSH connection configuration was cancelled", "cancelled")
}

function securityContextKey(value: {
  host: string
  port: number
  username: string
  authMethod: string
  identityFile?: string
  agent?: string
  password?: string
  passphrase?: string
}): string {
  return createHash("sha256").update(JSON.stringify({
    host: value.host,
    port: value.port,
    username: value.username,
    authMethod: value.authMethod,
    identityFile: value.identityFile,
    agent: value.agent,
    passwordDigest: digest(value.password),
    passphraseDigest: digest(value.passphrase)
  })).digest("hex")
}

function digest(value: string | undefined): string | undefined {
  return value === undefined ? undefined : createHash("sha256").update(value).digest("hex")
}
