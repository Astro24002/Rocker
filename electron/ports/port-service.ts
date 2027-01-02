import { RemoteOperationError, type RemoteExecOptions } from "../ssh/types"
import type { ConnectionLease, SshConnectionManager } from "../ssh/connection-manager"
import { runtimeOwnerKey, sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { parseListeningPorts } from "./linux-port-parser"
import type { DiscoveredPort } from "./types"

const ssCommand = "ss -ltnpeH"
const netstatCommand = "netstat -ltnpe"

interface PortWorkspace {
  hostId: string
  owner: RuntimeOwner
  controller: AbortController
  lease?: ConnectionLease
  opening?: Promise<void>
  scans: Set<Promise<DiscoveredPort[]>>
}

export class PortService {
  private readonly workspaces = new Map<string, PortWorkspace>()

  public constructor(
    private readonly sessions: Pick<SshConnectionManager, "acquire" | "release" | "execOnConnection" | "onEvent">,
    private readonly onWorkspace?: (lease: ConnectionLease, hostId: string, open: boolean) => void
  ) {
    sessions.onEvent(event => {
      if (event.kind !== "failed") return
      for (const record of this.workspaces.values()) {
        if (record.lease?.connectionId !== event.connectionId || !sameRuntimeOwner(record.owner, event.owner)) continue
        // The manager discarded this lease. Keep the page binding for the next scan.
        const lease = record.lease
        record.lease = undefined
        this.onWorkspace?.(lease, record.hostId, false)
      }
    })
  }

  private async ensureLease(record: PortWorkspace): Promise<void> {
    if (record.lease) return
    const { hostId, owner, controller: { signal } } = record
    record.opening ??= this.sessions.acquire({ hostId, owner, kind: "forward", signal })
      .then(async lease => {
        if (signal.aborted) return this.sessions.release(lease.id)
        record.lease = lease
        this.onWorkspace?.(lease, hostId, true)
      }).finally(() => { record.opening = undefined })
    await record.opening
  }

  public async openWorkspace(workspaceId: string, hostId: string, owner: RuntimeOwner): Promise<void> {
    const key = this.workspaceKey(workspaceId, owner)
    const existing = this.workspaces.get(key)
    if (existing) {
      if (existing.hostId !== hostId) throw new Error("PF workspace belongs to a different Host")
      return this.ensureLease(existing)
    }
    const controller = new AbortController()
    const record: PortWorkspace = { hostId, owner, controller, scans: new Set() }
    this.workspaces.set(key, record)
    try {
      await this.ensureLease(record)
    } catch (error) {
      if (this.workspaces.get(key) === record) this.workspaces.delete(key)
      throw error
    }
  }

  public async closeWorkspace(workspaceId: string, owner: RuntimeOwner): Promise<void> {
    await this.closeKey(this.workspaceKey(workspaceId, owner))
  }

  public async scanWorkspace(workspaceId: string, owner: RuntimeOwner): Promise<DiscoveredPort[]> {
    const record = this.workspaces.get(this.workspaceKey(workspaceId, owner))
    if (!record) throw new Error("PF workspace is not open in this window")
    // A scan gets its own lease so a recovering transport is awaited, and closing
    // the workspace can cancel this command without stopping existing forwards.
    const scanning = (async () => {
      await this.ensureLease(record)
      if (record.controller.signal.aborted) throw new RemoteOperationError("Port scan was cancelled", "cancelled")
      const lease = await this.sessions.acquire({ hostId: record.hostId, owner, kind: "forward", signal: record.controller.signal })
      try {
        return await this.scan(lease.connectionId, { signal: record.controller.signal, timeoutMs: 10_000, maxOutputBytes: 1_048_576 })
      } finally {
        await this.sessions.release(lease.id)
      }
    })()
    record.scans.add(scanning)
    try {
      return await scanning
    } finally {
      record.scans.delete(scanning)
    }
  }

  public async releaseOwner(owner: RuntimeOwner): Promise<void> {
    const prefix = `${runtimeOwnerKey(owner)}:`
    await Promise.all([...this.workspaces.keys()].filter((key) => key.startsWith(prefix)).map((key) => this.closeKey(key)))
  }

  public async releaseWebContents(webContentsId: number): Promise<void> {
    await Promise.all([...this.workspaces].filter(([, record]) => record.owner.webContentsId === webContentsId).map(([key]) => this.closeKey(key)))
  }

  public async releaseHost(hostId: string, owner: RuntimeOwner): Promise<void> {
    await Promise.all([...this.workspaces].filter(([, record]) => record.hostId === hostId && sameRuntimeOwner(record.owner, owner)).map(([key]) => this.closeKey(key)))
  }

  private workspaceKey(workspaceId: string, owner: RuntimeOwner): string {
    return `${runtimeOwnerKey(owner)}:${workspaceId}`
  }

  private async closeKey(key: string): Promise<void> {
    const record = this.workspaces.get(key)
    if (!record) return
    this.workspaces.delete(key)
    record.controller.abort()
    await Promise.allSettled([...record.scans])
    await record.opening?.catch(() => undefined)
    const lease = record.lease
    if (lease) {
      this.onWorkspace?.(lease, record.hostId, false)
      await this.sessions.release(lease.id)
    }
  }

  public async scan(connectionId: string, options?: RemoteExecOptions): Promise<DiscoveredPort[]> {
    try {
      const output = await this.sessions.execOnConnection(connectionId, ssCommand, options)
      const ports = parseListeningPorts(output, "ss")
      if (ports.length > 0) return ports.map((port) => ({ ...port, connectionId }))
    } catch (error) {
      // Keep the legacy unavailable-command fallback; never mask a typed transport or resource failure.
      if (error instanceof Error && "reason" in error && error.reason !== "command-failed") throw error
    }
    if (options?.signal?.aborted) throw new RemoteOperationError("Port scan was cancelled", "cancelled")
    const output = await this.sessions.execOnConnection(connectionId, netstatCommand, options)
    return parseListeningPorts(output, "netstat").map((port) => ({ ...port, connectionId }))
  }
}
