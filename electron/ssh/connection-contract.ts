import type { readFile } from "node:fs/promises"
import type { Client } from "ssh2"
import type { AuthMethod, HostProfile } from "../storage/types"
import type { RuntimeOwner } from "../runtime/owner"
import type { RemoteExecOptions, ConnectionFailureReason } from "./types"
import type { HostKeyInspection, HostKeyStore } from "./host-keys"

export interface ConnectionAcquireRequest {
  // Main-process only, attached to an explicit terminal open, never a background retry.
  terminalLogin?: TerminalLogin
  firstLogin?: { profile: HostProfile; credentials?: { password?: string; passphrase?: string } }
  hostId: string
  owner: RuntimeOwner
  kind: "terminal" | "forward" | "sftp"
  forceNewConnection?: boolean
  signal?: AbortSignal
}

export interface TerminalLogin {
  initialDirectory?: string
  passwordChange?: { profile: HostProfile; previous?: string; password: string }
}

export interface ConnectionTestRequest {
  hostId: string
  owner: RuntimeOwner
  signal?: AbortSignal
}

export interface ResolvedConnectionRequest {
  fallbackLogin?: { load(): Promise<string | undefined>; stage(password: string): void }
  hops?: ResolvedConnectionRequest[]
  trustHost?: string
  interactive?: "after-primary" | "only"
  host: string
  port: number
  username: string
  authMethod: AuthMethod
  identityFile?: string
  password?: string
  passphrase?: string
  agent?: string
  readyTimeoutMs: number
  keepaliveSeconds?: number
  platform?: import('../storage/types').HostPlatform
  securityContextKey: string
  // null means the trust store has no key; undefined is reserved for resolvers without a lookup.
  knownHostKeyFingerprint?: string | null
}

export interface RetryScheduler {
  schedule(delayMs: number, action: () => void): number
  cancel(id: number): void
}

export interface ConnectionLease {
  id: string
  connectionId: string
  owner: RuntimeOwner
  kind: "terminal" | "forward" | "sftp"
}

export type ConnectionEvent =
  | { kind: "ready"; connectionId: string; owner: RuntimeOwner; transportGeneration: number }
  | { kind: "lost"; connectionId: string; owner: RuntimeOwner; reason: ConnectionFailureReason }
  | { kind: "retrying"; connectionId: string; owner: RuntimeOwner; attempt: number; nextRetryAt: string }
  | { kind: "failed"; connectionId: string; owner: RuntimeOwner; reason: ConnectionFailureReason }

export interface ConnectionLeaseController {
  retain(connectionId: string, owner: RuntimeOwner, kind: "forward"): ConnectionLease
  release(leaseId: string): Promise<void>
  releaseOwner(owner: RuntimeOwner): Promise<void>
  releaseWebContents(webContentsId: number): Promise<void>
}

export interface ConnectionCommandExecutor {
  execOnConnection(connectionId: string, command: string, options?: RemoteExecOptions): Promise<string>
  getClientForConnection(connectionId: string): Client
}

export interface HostKeyPromptRequest {
  owner: RuntimeOwner
  host: string
  port: number
  inspection: HostKeyInspection
}

export interface SshConnectionManagerOptions {
  onLifecycle?: (connectionId: string, hostId: string, state: "ready" | "lost" | "closed" | "failed") => void
  promptForAuth?: import("./auth-prompts").AuthPromptHandler
  createClient?: () => Client
  scheduler?: RetryScheduler
  random?: () => number
  maxRetryAttempts?: number
  readPrivateKey?: typeof readFile
  keepalivePolicy?: KeepalivePolicy
  resolve(request: ConnectionAcquireRequest): Promise<ResolvedConnectionRequest>
  inspectHostKey?: (request: ResolvedConnectionRequest, fingerprint: string) => Promise<HostKeyInspection>
  hostKeys?: HostKeyStore
  promptForHostKey(request: HostKeyPromptRequest): Promise<boolean>
  trustHostKey?: (host: string, port: number, fingerprint: string) => Promise<void>
  replaceHostKey?: (host: string, port: number, expectedFingerprint: string, replacementFingerprint: string) => Promise<void>
  onEvent?: (event: ConnectionEvent) => void
}

export interface KeepalivePolicy {
  intervalMs: number
  countMax: number
}
