import { randomUUID } from "node:crypto"
import type { Client } from "ssh2"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import type { RemoteExecOptions, ConnectionFailureReason, ConnectionTestResult } from "./types"
import type { ConnectionResourceSnapshot } from "../runtime/resource-snapshot"
import type { ConnectionAcquireRequest, ConnectionTestRequest, ResolvedConnectionRequest, ConnectionLease, ConnectionEvent, ConnectionLeaseController, ConnectionCommandExecutor, SshConnectionManagerOptions } from "./connection-contract"
import type { ConnectionRecord } from "./connection-record"
import { failureReason, normalizeConnectionFailure, withFailureReason, resolutionFailureReason, cancelledFailure } from "./connection-failure"
import { ConnectionRequests, connectionIdentity, matchesKnownHostKey } from "./connection-requests"
import { executeRemoteCommand } from "./remote-command"
import { ConnectionLeases } from "./connection-leases"
import { connectionResourceSnapshot } from "./connection-resources"
import { DirectTransport, createConnectionRecord } from "./direct-transport"
import { ConnectionRetry, isRetryable } from "./connection-retry"

export {
  ConnectionFailureError,
  RemoteOperationError,
  type ConnectionFailureReason,
  type ConnectionTestResult,
  type RemoteExecOptions
} from "./types"

export type {
  ConnectionAcquireRequest,
  ConnectionTestRequest,
  ResolvedConnectionRequest,
  RetryScheduler,
  ConnectionLease,
  ConnectionEvent,
  ConnectionLeaseController,
  ConnectionCommandExecutor,
  HostKeyPromptRequest,
  SshConnectionManagerOptions,
  KeepalivePolicy
} from "./connection-contract"
export { ConnectionResolutionError, type ConnectionResolutionFailureReason } from "./connection-failure"

export class SshConnectionManager implements ConnectionLeaseController, ConnectionCommandExecutor {
  private readonly connections = new Map<string, ConnectionRecord>()
  private readonly listeners = new Set<(event: ConnectionEvent) => void>()
  private readonly requests: ConnectionRequests
  private readonly transport: DirectTransport
  private readonly retries: ConnectionRetry
  private readonly leases = new ConnectionLeases(this.connections, record => this.close(record))

  public constructor(private readonly options: SshConnectionManagerOptions) {
    this.requests = new ConnectionRequests(options)
    this.transport = new DirectTransport(options, this.requests, {
      isCurrent: record => this.isCurrent(record),
      ready: record => {
        this.options.onLifecycle?.(record.connectionId, record.hostId, "ready")
        this.leases.resolveReadyWaiters(record)
        this.emit({ kind: "ready", connectionId: record.connectionId, owner: record.owner, transportGeneration: record.transportGeneration })
      },
      lost: (record, reason) => this.handleLostTransport(record, reason)
    })
    this.retries = new ConnectionRetry(options, this.connections, this.requests, {
      connect: (record, resolved) => this.transport.connect(record, resolved),
      discard: (record, reason, error) => this.discard(record, reason, error),
      emit: event => this.emit(event)
    })
  }

  public onEvent(listener: (event: ConnectionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  public ownerForConnection(connectionId: string): RuntimeOwner | undefined {
    return this.connections.get(connectionId)?.owner
  }

  public resourceSnapshot(): ConnectionResourceSnapshot {
    return connectionResourceSnapshot(this.connections, this.requests.size)
  }

  public async acquire(request: ConnectionAcquireRequest): Promise<ConnectionLease> {
    const pending = this.requests.track(request.owner, request.signal)
    try {
      return await this.acquireConnection({ ...request, signal: pending.controller.signal })
    } finally {
      pending.dispose()
    }
  }

  private async acquireConnection(request: ConnectionAcquireRequest): Promise<ConnectionLease> {
    let resolved: ResolvedConnectionRequest
    try {
      resolved = await this.requests.resolve(request)
      if (request.signal?.aborted) throw cancelledFailure()
    } catch (error) {
      const normalized = request.signal?.aborted ? cancelledFailure() : error
      const reason = resolutionFailureReason(normalized)
      this.emit({
        kind: "failed",
        connectionId: randomUUID(),
        owner: request.owner,
        reason
      })
      throw withFailureReason(normalized, reason)
    }
    const identityKey = connectionIdentity(request.hostId, resolved)
    if (!request.forceNewConnection) {
      const reusable = [...this.connections.values()].find((record) =>
        sameRuntimeOwner(record.owner, request.owner) &&
        record.identityKey === identityKey &&
        matchesKnownHostKey(record, resolved) &&
        ((record.verifiedFingerprint !== undefined && record.state === "ready") ||
          (record.state === "connecting" && record.connectPromise !== undefined) ||
          (record.verifiedFingerprint !== undefined && record.state === "retrying"))
      )
      if (reusable) {
        const lease = this.leases.add(reusable, request.owner, request.kind)
        const ready = this.leases.waitForReady(reusable, lease, request.signal)
        if (reusable.state === "retrying") this.retryNow(reusable.connectionId)
        try {
          await ready
          if (reusable.state === "ready" && reusable.verifiedFingerprint !== undefined) return lease
          throw new Error("SSH connection is not ready")
        } catch (error) {
          await this.release(lease.id)
          throw withFailureReason(error, failureReason(error, reusable.connectFailureReason, reusable.authMethod))
        }
      }
    }

    const record = createConnectionRecord(request, resolved, identityKey)
    this.connections.set(record.connectionId, record)
    const lease = this.leases.add(record, request.owner, request.kind)
    const ready = this.leases.waitForReady(record, lease, request.signal)
    if (this.isCurrent(record) && record.leases.has(lease.id)) {
      void this.transport.connect(record, resolved).catch((error: unknown) => {
        const normalized = normalizeConnectionFailure(error, record.authMethod)
        const reason = failureReason(normalized, record.connectFailureReason, record.authMethod)
        this.discard(record, reason, normalized)
      })
    }
    try {
      await ready
      if (record.state === "ready" && record.verifiedFingerprint !== undefined) return lease
      throw new Error("SSH connection is not ready")
    } catch (error) {
      await this.release(lease.id)
      throw withFailureReason(error, failureReason(error, record.connectFailureReason, record.authMethod))
    }
  }

  public async testConnection(request: ConnectionTestRequest): Promise<ConnectionTestResult> {
    return this.transport.testConnection(request)
  }

  public retain(connectionId: string, owner: RuntimeOwner, kind: "forward"): ConnectionLease {
    if (kind !== "forward") throw new Error("Only forwarding leases may be retained")
    const record = this.getConnection(connectionId)
    if (!sameRuntimeOwner(record.owner, owner) || record.state !== "ready") {
      throw new Error("SSH connection is not owned by this window")
    }
    return this.leases.add(record, owner, kind)
  }

  public async release(leaseId: string): Promise<void> {
    return this.leases.release(leaseId)
  }

  public async releaseOwner(owner: RuntimeOwner): Promise<void> {
    this.requests.cancel((candidate) => sameRuntimeOwner(candidate, owner))
    await this.leases.releaseMatching(candidate => sameRuntimeOwner(candidate, owner))
  }

  public async releaseWebContents(webContentsId: number): Promise<void> {
    this.requests.cancel((owner) => owner.webContentsId === webContentsId)
    await this.leases.releaseMatching(owner => owner.webContentsId === webContentsId)
  }

  public retryNow(connectionId?: string): void {
    this.retries.retryNow(connectionId)
  }

  public updateRetryPolicy(policy: { autoReconnect: boolean; reconnectMode: "limited" | "continuous" }): void {
    this.retries.updateRetryPolicy(policy)
  }

  public async execOnConnection(connectionId: string, command: string, options?: RemoteExecOptions): Promise<string> {
    return executeRemoteCommand(() => this.getClientForConnection(connectionId), command, options)
  }

  public getClientForConnection(connectionId: string): Client {
    const record = this.getConnection(connectionId)
    if (record.state !== "ready" || !record.client) throw new Error("SSH connection is not ready")
    return record.client
  }

  public transportGenerationForConnection(connectionId: string): number {
    return this.getConnection(connectionId).transportGeneration
  }

  private handleLostTransport(record: ConnectionRecord, reason: ConnectionFailureReason): void {
    if (record.state !== "ready" || !this.connections.has(record.connectionId)) return
    if (!isRetryable(reason) || record.leases.size === 0) {
      this.discard(record, reason)
      return
    }
    record.state = "retrying"
    this.options.onLifecycle?.(record.connectionId, record.hostId, "lost")
    this.transport.closeTransport(record)
    this.emit({ kind: "lost", connectionId: record.connectionId, owner: record.owner, reason })
    this.retries.scheduleRetry(record, reason)
  }

  private close(record: ConnectionRecord, error: Error = cancelledFailure(), result: "closed" | "failed" = "closed"): void {
    if (!this.isCurrent(record) || record.state === "closed") return
    record.state = "closed"
    this.retries.cancel(record)
    const cancelConnect = record.cancelConnect
    record.cancelConnect = undefined
    cancelConnect?.()
    this.connections.delete(record.connectionId)
    this.leases.rejectReadyWaiters(record, error)
    this.transport.closeTransport(record)
    this.options.onLifecycle?.(record.connectionId, record.hostId, result)
  }

  private discard(record: ConnectionRecord, reason: ConnectionFailureReason, error?: unknown): void {
    if (!this.isCurrent(record)) return
    this.close(record, withFailureReason(error ?? new Error("SSH connection failed"), reason), "failed")
    this.leases.discard(record)
    this.emit({ kind: "failed", connectionId: record.connectionId, owner: record.owner, reason })
  }

  private getConnection(connectionId: string): ConnectionRecord {
    const record = this.connections.get(connectionId)
    if (!record) throw new Error("SSH connection not found")
    return record
  }

  private isCurrent(record: ConnectionRecord): boolean {
    return this.connections.get(record.connectionId) === record
  }

  private emit(event: ConnectionEvent): void {
    this.options.onEvent?.(event)
    for (const listener of this.listeners) listener(event)
  }
}
