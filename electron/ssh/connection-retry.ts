import { ConnectionFailureError, type ConnectionFailureReason } from "./types"
import { retryDelayMs } from "./reconnect-policy"
import type { ResolvedConnectionRequest, RetryScheduler, ConnectionEvent, SshConnectionManagerOptions } from "./connection-contract"
import type { ConnectionRecord } from "./connection-record"
import { failureReason, resolutionFailureReason } from "./connection-failure"
import { ConnectionRequests, connectionIdentity } from "./connection-requests"

const defaultScheduler: RetryScheduler = {
  schedule: (delayMs, action) => setTimeout(action, delayMs) as unknown as number,
  cancel: (id) => clearTimeout(id)
}

interface RetryActions {
  connect(record: ConnectionRecord, resolved: ResolvedConnectionRequest): Promise<void>
  discard(record: ConnectionRecord, reason: ConnectionFailureReason, error?: unknown): void
  emit(event: ConnectionEvent): void
}

export class ConnectionRetry {
  private readonly scheduler: RetryScheduler
  private readonly random: () => number
  private maxRetryAttempts: number

  constructor(
    options: SshConnectionManagerOptions,
    private readonly connections: ReadonlyMap<string, ConnectionRecord>,
    private readonly requests: ConnectionRequests,
    private readonly actions: RetryActions
  ) {
    this.scheduler = options.scheduler ?? defaultScheduler
    this.random = options.random ?? Math.random
    this.maxRetryAttempts = Math.max(0, Math.floor(options.maxRetryAttempts ?? 8))
  }

  cancel(record: ConnectionRecord): void {
    if (record.retryTimer !== undefined) this.scheduler.cancel(record.retryTimer)
    record.retryTimer = undefined
    const retryResolution = record.retryResolution
    record.retryResolution = undefined
    retryResolution?.abort()
  }

  public retryNow(connectionId?: string): void {
    for (const record of this.connections.values()) {
      if (connectionId !== undefined && record.connectionId !== connectionId) continue
      if (record.state !== "retrying" || record.retryTimer === undefined || record.leases.size === 0) continue
      this.scheduler.cancel(record.retryTimer)
      record.retryTimer = undefined
      void this.retry(record)
    }
  }

  public updateRetryPolicy(policy: { autoReconnect: boolean; reconnectMode: "limited" | "continuous" }): void {
    const maxRetryAttempts = !policy.autoReconnect
      ? 0
      : policy.reconnectMode === "continuous"
        ? Number.POSITIVE_INFINITY
        : 8
    this.maxRetryAttempts = maxRetryAttempts
    for (const record of [...this.connections.values()]) {
      const retryHandshake = record.state === "connecting" && record.retryAttempt > 0
      if (record.state !== "retrying" && !retryHandshake) continue
      if (maxRetryAttempts === 0) this.actions.discard(record, "cancelled")
      // A queued retry already counts towards the limit. Let an active handshake finish.
      else if (record.state === "retrying" && record.retryAttempt > maxRetryAttempts) {
        this.actions.discard(record, record.retryReason ?? "network")
      }
    }
  }

  scheduleRetry(record: ConnectionRecord, reason: ConnectionFailureReason): void {
    if (record.retryTimer !== undefined || !this.connections.has(record.connectionId)) return
    if (record.retryAttempt >= this.maxRetryAttempts) {
      this.actions.discard(record, reason)
      return
    }
    const attempt = record.retryAttempt + 1
    const delayMs = retryDelayMs(attempt, this.random)
    record.retryAttempt = attempt
    record.retryReason = reason
    record.state = "retrying"
    let timerId = 0
    timerId = this.scheduler.schedule(delayMs, () => {
      if (record.retryTimer !== timerId) return
      record.retryTimer = undefined
      void this.retry(record)
    })
    record.retryTimer = timerId
    this.actions.emit({
      kind: "retrying",
      connectionId: record.connectionId,
      owner: record.owner,
      attempt,
      nextRetryAt: new Date(Date.now() + delayMs).toISOString()
    })
  }

  private async retry(record: ConnectionRecord): Promise<void> {
    const lease = record.leases.values().next().value
    if (!this.connections.has(record.connectionId) || !lease || record.retryResolution) return
    const controller = new AbortController()
    record.retryResolution = controller
    let resolved: ResolvedConnectionRequest
    try {
      resolved = await this.requests.resolve({ hostId: record.hostId, owner: record.owner, kind: lease.kind, signal: controller.signal })
    } catch (error) {
      this.actions.discard(record, resolutionFailureReason(error), error)
      return
    } finally {
      if (record.retryResolution === controller) record.retryResolution = undefined
    }
    if (this.connections.get(record.connectionId) !== record || record.leases.size === 0) return
    try {
      if (connectionIdentity(record.hostId, resolved) !== record.identityKey) {
        throw new ConnectionFailureError("SSH connection configuration changed during retry", "configuration")
      }
      await this.actions.connect(record, resolved)
    } catch (error) {
      const reason = failureReason(error, record.connectFailureReason, record.authMethod)
      if (isRetryable(reason)) this.scheduleRetry(record, reason)
      else this.actions.discard(record, reason, error)
    }
  }
}

export function isRetryable(reason: ConnectionFailureReason): boolean {
  return reason === "network" || reason === "timeout" || reason === "dns"
}
