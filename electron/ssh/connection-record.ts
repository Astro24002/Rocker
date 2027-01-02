import type { Client } from "ssh2"
import type { AuthMethod } from "../storage/types"
import type { RuntimeOwner } from "../runtime/owner"
import type { ConnectionFailureReason } from "./types"
import type { ConnectionLease } from "./connection-contract"

type ConnectionState = "connecting" | "ready" | "retrying" | "closed"

export interface ConnectionRecord {
  pendingFingerprints?: (string | null | undefined)[]
  hopFingerprints?: string[]
  closeRoute?: () => void
  connectionId: string
  owner: RuntimeOwner
  hostId: string
  identityKey: string
  host: string
  port: number
  username: string
  authMethod: AuthMethod
  identityFile?: string
  agent?: string
  verifiedFingerprint?: string
  transportGeneration: number
  client?: Client
  leases: Map<string, ConnectionLease>
  state: ConnectionState
  retryTimer?: number
  retryResolution?: AbortController
  retryAttempt: number
  retryReason?: ConnectionFailureReason
  connectFailureReason?: ConnectionFailureReason
  connectPromise?: Promise<void>
  cancelConnect?: () => void
  readyWaiters: Set<ConnectionReadyWaiter>
}

export interface ConnectionReadyWaiter {
  leaseId: string
  resolve(): void
  reject(error: Error): void
  disposeAbort(): void
}
