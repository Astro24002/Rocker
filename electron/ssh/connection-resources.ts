import type { ConnectionResourceSnapshot } from "../runtime/resource-snapshot"
import type { ConnectionRecord } from "./connection-record"

export function connectionResourceSnapshot(connections: ReadonlyMap<string, ConnectionRecord>, pendingRequests: number): ConnectionResourceSnapshot {
  let leases = 0
  let readyWaiters = 0
  let retryTimers = 0
  let connectingTransports = 0
  for (const record of connections.values()) {
    leases += record.leases.size
    readyWaiters += record.readyWaiters.size
    if (record.retryTimer !== undefined) retryTimers += 1
    if (record.state === "connecting" && record.client) connectingTransports += 1
  }
  return {
    connections: connections.size,
    leases,
    readyWaiters,
    retryTimers,
    connectingTransports,
    pendingRequests
  }
}
