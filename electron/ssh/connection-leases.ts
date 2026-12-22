import { randomUUID } from "node:crypto"
import type { RuntimeOwner } from "../runtime/owner"
import type { ConnectionLease } from "./connection-contract"
import type { ConnectionRecord, ConnectionReadyWaiter } from "./connection-record"
import { cancelledFailure, connectionClosedFailure } from "./connection-failure"

export class ConnectionLeases {
  private readonly leaseIndex = new Map<string, string>()

  constructor(
    private readonly connections: ReadonlyMap<string, ConnectionRecord>,
    private readonly close: (record: ConnectionRecord) => void
  ) {}

  add(record: ConnectionRecord, owner: RuntimeOwner, kind: ConnectionLease["kind"]): ConnectionLease {
    const lease: ConnectionLease = { id: randomUUID(), connectionId: record.connectionId, owner, kind }
    record.leases.set(lease.id, lease)
    this.leaseIndex.set(lease.id, record.connectionId)
    return lease
  }

  public async release(leaseId: string): Promise<void> {
    const connectionId = this.leaseIndex.get(leaseId)
    if (!connectionId) return
    this.leaseIndex.delete(leaseId)
    const record = this.connections.get(connectionId)
    if (!record) return
    record.leases.delete(leaseId)
    for (const waiter of [...record.readyWaiters]) {
      if (waiter.leaseId === leaseId) waiter.reject(cancelledFailure())
    }
    if (record.leases.size === 0) this.close(record)
  }

  async releaseMatching(matches: (owner: RuntimeOwner) => boolean): Promise<void> {
    const ids = [...this.connections.values()].filter(record => matches(record.owner)).flatMap(record => [...record.leases.keys()])
    await Promise.all(ids.map(id => this.release(id)))
  }

  discard(record: ConnectionRecord): void {
    for (const leaseId of record.leases.keys()) this.leaseIndex.delete(leaseId)
    record.leases.clear()
  }

  waitForReady(record: ConnectionRecord, lease: ConnectionLease, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      void this.release(lease.id)
      return Promise.reject(cancelledFailure())
    }
    if (record.state === "ready" && record.verifiedFingerprint !== undefined) return Promise.resolve()
    if (this.connections.get(record.connectionId) !== record) return Promise.reject(connectionClosedFailure())
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let abortListener: (() => void) | undefined
      const disposeAbort = (): void => {
        if (abortListener) signal?.removeEventListener("abort", abortListener)
      }
      const waiter: ConnectionReadyWaiter = {
        leaseId: lease.id,
        resolve: () => {
          if (settled) return
          settled = true
          record.readyWaiters.delete(waiter)
          disposeAbort()
          resolve()
        },
        reject: (error: Error) => {
          if (settled) return
          settled = true
          record.readyWaiters.delete(waiter)
          disposeAbort()
          reject(error)
        },
        disposeAbort
      }
      abortListener = (): void => {
        if (settled) return
        settled = true
        record.readyWaiters.delete(waiter)
        disposeAbort()
        reject(cancelledFailure())
        void this.release(lease.id)
      }
      record.readyWaiters.add(waiter)
      if (signal) {
        signal.addEventListener("abort", abortListener, { once: true })
        if (signal.aborted) abortListener()
      }
    })
  }

  resolveReadyWaiters(record: ConnectionRecord): void {
    for (const waiter of record.readyWaiters) waiter.resolve()
    record.readyWaiters.clear()
  }

  rejectReadyWaiters(record: ConnectionRecord, error: Error): void {
    for (const waiter of record.readyWaiters) waiter.reject(error)
    record.readyWaiters.clear()
  }
}
