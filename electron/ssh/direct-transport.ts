import { randomUUID } from "node:crypto"
import { Client, type ClientChannel, type ConnectConfig } from "ssh2"
import { ConnectionFailureError, type ConnectionFailureReason, type ConnectionTestResult } from "./types"
import type { ConnectionAcquireRequest, ConnectionTestRequest, ResolvedConnectionRequest, SshConnectionManagerOptions } from "./connection-contract"
import type { ConnectionRecord } from "./connection-record"
import { failureReason, normalizeConnectionFailure, cancelledFailure } from "./connection-failure"
import { ConnectionRequests, connectionIdentity } from "./connection-requests"
import { ConnectionConfig, HandshakeBudget } from "./connection-config"
import { removeEmitterListener } from "./emitter-listener"
import { observePlatform } from './host-platform'

const MAX_CONNECTION_TEST_TIMEOUT_MS = 30_000
const MIN_CONNECTION_TEST_TIMEOUT_MS = 1_000

interface TransportEvents {
  isCurrent(record: ConnectionRecord): boolean
  ready(record: ConnectionRecord): void
  lost(record: ConnectionRecord, reason: ConnectionFailureReason): void
}

export class DirectTransport {
  private readonly createClient: () => Client
  private readonly config: ConnectionConfig

  constructor(private readonly options: SshConnectionManagerOptions, private readonly requests: ConnectionRequests, private readonly events: TransportEvents) {
    this.createClient = options.createClient ?? (() => new Client())
    this.config = new ConnectionConfig(options)
  }

  public async testConnection(request: ConnectionTestRequest): Promise<ConnectionTestResult> {
    const pending = this.requests.track(request.owner, request.signal)
    try {
      return await this.probeConnection({ ...request, signal: pending.controller.signal })
    } finally {
      // Also stop a configuration read that outlived the probe deadline.
      pending.controller.abort()
      pending.dispose()
    }
  }

  private async probeConnection(request: ConnectionTestRequest): Promise<ConnectionTestResult> {
    const probeStartedAt = Date.now()
    let resolved: ResolvedConnectionRequest
    try {
      const resolution = this.requests.resolve({ ...request, kind: "terminal" })
      let resolutionTimeoutId: ReturnType<typeof setTimeout> | undefined
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          resolutionTimeoutId = setTimeout(() => reject(new ConnectionFailureError("SSH connection configuration timed out", "timeout")), MAX_CONNECTION_TEST_TIMEOUT_MS)
        })
        resolved = await Promise.race([resolution, timeout])
      } finally {
        if (resolutionTimeoutId !== undefined) clearTimeout(resolutionTimeoutId)
      }
      if (request.signal?.aborted) return { status: "failed", reason: "cancelled" }
    } catch (error) {
      return {
        status: "failed",
        reason: request.signal?.aborted ? "cancelled" : failureReason(error, "configuration")
      }
    }

    const remainingTimeoutMs = MAX_CONNECTION_TEST_TIMEOUT_MS - Math.max(0, Date.now() - probeStartedAt)
    if (remainingTimeoutMs <= 0) return { status: "failed", reason: "timeout" }
    const record = createConnectionRecord(
      { ...request, kind: "terminal" },
      resolved,
      connectionIdentity(request.hostId, resolved)
    )
    const client = this.createClient()
    record.client = client
    observePlatform(client, resolved.platform)
    const timeoutMs = Math.min(boundedConnectionTestTimeout(resolved.readyTimeoutMs) * (1 + (resolved.hops?.length ?? 0)), remainingTimeoutMs)
    const startedAt = Date.now()

    return new Promise<ConnectionTestResult>((resolve) => {
      let settled = false
      let abortListener: (() => void) | undefined

      const cleanup = (): void => {
        if (request.signal && abortListener) request.signal.removeEventListener("abort", abortListener)
        abortListener = undefined
        removeEmitterListener(client, "ready", onReady)
      }
      const close = (): void => {
        this.closeTransport(record)
      }
      const settle = (result: ConnectionTestResult): void => {
        if (settled) return
        settled = true
        cleanup()
        close()
        resolve(result)
      }
      const fail = (error: Error): void => {
        const normalized = normalizeConnectionFailure(error, record.authMethod)
        settle({
          status: "failed",
          reason: failureReason(normalized, record.connectFailureReason, record.authMethod)
        })
      }
      const onReady = (): void => {
        settle({ status: "reachable", latencyMs: Math.max(0, Date.now() - startedAt) })
      }
      const onError = (error: Error): void => fail(error)
      const onClose = (): void => {
        if (!settled) fail(new Error("SSH connection closed before it was ready"))
        removeEmitterListener(client, "error", onError)
        removeEmitterListener(client, "close", onClose)
      }

      client.once("ready", onReady)
      client.on("error", onError)
      client.on("close", onClose)
      abortListener = (): void => settle({ status: "failed", reason: "cancelled" })
      if (request.signal) {
        request.signal.addEventListener("abort", abortListener, { once: true })
        if (request.signal.aborted) {
          abortListener()
          return
        }
      }
      void this.prepare(record, resolved, fail, () => !settled, timeoutMs).then((config) => {
        if (settled) return
        try {
          client.connect(config)
        } catch (error) {
          fail(normalizeConnectionFailure(error, record.authMethod))
        }
      }).catch((error: unknown) => fail(normalizeConnectionFailure(error, record.authMethod)))
    })
  }

  async connect(record: ConnectionRecord, resolved: ResolvedConnectionRequest): Promise<void> {
    if (!this.events.isCurrent(record)) throw new Error("SSH connection was closed")
    record.state = "connecting"
    record.verifiedFingerprint = undefined
    record.pendingFingerprints = [...(resolved.hops ?? []), resolved].map(step => step.knownHostKeyFingerprint)
    record.connectFailureReason = undefined
    const client = this.createClient()
    record.client = client
    const promise = new Promise<void>((resolve, reject) => {
      let settled = false
      let failed = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        failed = true
        if (record.client === client) this.closeTransport(record)
        reject(error)
      }
      record.cancelConnect = () => fail(cancelledFailure())
      const isCurrentTransport = (): boolean => record.client === client && this.events.isCurrent(record)
      const ready = (): void => {
        if (settled || !isCurrentTransport()) return
        settled = true
        record.state = "ready"
        record.pendingFingerprints = undefined
        record.retryAttempt = 0
        record.transportGeneration += 1
        this.events.ready(record)
        resolve()
      }
      client.once("ready", ready)
      client.on("error", (error: Error) => {
        if (!isCurrentTransport()) return
        const normalized = normalizeConnectionFailure(error, record.authMethod)
        if (!settled) fail(normalized)
        else this.events.lost(record, failureReason(normalized, record.connectFailureReason, record.authMethod))
      })
      client.on("close", () => {
        if (!isCurrentTransport()) return
        if (!settled) fail(new Error("SSH connection closed before it was ready"))
        else this.events.lost(record, record.connectFailureReason ?? "network")
      })

      // Ready transports still verify Host Keys on rekey; failed attempts must not.
      const canVerifyHostKey = (): boolean => !failed && isCurrentTransport() && record.state !== "retrying"
      void this.prepare(record, resolved, fail, canVerifyHostKey).then((config) => {
        if (settled) return
        if (!isCurrentTransport()) {
          fail(new Error("SSH connection was closed"))
          return
        }
        client.connect(config)
      }).catch((error: unknown) => fail(normalizeConnectionFailure(error, record.authMethod)))
    })
    record.connectPromise = promise
    try {
      await promise
    } finally {
      if (record.connectPromise === promise) {
        record.connectPromise = undefined
        record.cancelConnect = undefined
      }
    }
  }

  private async prepare(record: ConnectionRecord, resolved: ResolvedConnectionRequest, fail: (error: Error) => void,
    active: () => boolean, probeTimeout?: number): Promise<ConnectConfig> {
    const upstream: Client[] = []
    const controller = new AbortController()
    const hops = resolved.hops ?? []
    const interactive = [...hops, resolved].some(step => step.interactive || (step.authMethod === "privateKey" && this.options.promptForAuth))
    const interaction = probeTimeout !== undefined || interactive
      ? new HandshakeBudget(controller.signal, probeTimeout ?? resolved.readyTimeoutMs * (1 + hops.length), fail)
      : undefined
    if (interaction) record.client?.once("ready", interaction.stop)
    record.hopFingerprints = []
    record.closeRoute = () => {
      controller.abort()
      for (const client of upstream.reverse()) {
        try { client.end() } catch { client.destroy() }
      }
    }
    let sock: ClientChannel | undefined
    for (const [index, hop] of hops.entries()) {
      if (!active()) throw cancelledFailure()
      const parent = this.createClient()
      upstream.push(parent)
      const segment: ConnectionRecord = { ...record, verifiedFingerprint: undefined, client: parent }
      const next = hops[index + 1] ?? resolved
      sock = await new Promise<ClientChannel>((resolve, reject) => {
        let opened = false
        const abort = () => reject(cancelledFailure())
        controller.signal.addEventListener("abort", abort, { once: true })
        const error = (reason: Error) => {
          if (!active()) return
          const classified = failureReason(reason, segment.connectFailureReason, hop.authMethod)
          const failure = new ConnectionFailureError("SSH jump " + (index + 1) + " failed", classified)
          if (!opened) reject(failure)
          else if (record.state === "ready") this.events.lost(record, classified)
          else fail(failure)
        }
        parent.on("error", error)
        parent.once("close", () => error(new Error("SSH jump closed")))
        parent.once("ready", () => {
          if (!active()) return
          if (!segment.verifiedFingerprint) return error(new ConnectionFailureError("Unverified jump", "host-key-rejected"))
          record.hopFingerprints?.push(segment.verifiedFingerprint)
          const timer = setTimeout(() => error(new ConnectionFailureError("SSH jump timed out", "timeout")), hop.readyTimeoutMs)
          controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
          try {
            parent.forwardOut("127.0.0.1", 0, next.host, next.port, (err, stream) => {
              clearTimeout(timer)
              if (err) return error(err)
              stream.on("error", error)
              if (!active()) { stream.destroy(); return }
              opened = true
              resolve(stream)
            })
          } catch { error(new Error("SSH jump channel unavailable")) }
        })
        void this.config.build(segment, hop, error, active, interaction).then(config => {
          if (active()) parent.connect({ ...config, sock })
        }).catch(error)
      })
    }
    if (!active()) throw cancelledFailure()
    const config = await this.config.build(record, resolved, fail, active, interaction)
    return sock ? { ...config, sock } : config
  }

  closeTransport(record: ConnectionRecord): void {
    const client = record.client
    const closeRoute = record.closeRoute
    record.closeRoute = undefined
    // Ending a transport may emit error/close synchronously; invalidate it first.
    record.client = undefined
    closeRoute?.()
    if (!client) return
    try {
      client.end()
    } catch {
      try { client.destroy() } catch { /* Cleanup must not replace the connection failure. */ }
    }
  }
}

export function createConnectionRecord(request: ConnectionAcquireRequest, resolved: ResolvedConnectionRequest, identityKey: string): ConnectionRecord {
  return {
    connectionId: randomUUID(),
    owner: request.owner,
    hostId: request.hostId,
    identityKey,
    host: resolved.host,
    port: resolved.port,
    username: resolved.username,
    authMethod: resolved.authMethod,
    identityFile: resolved.identityFile,
    agent: resolved.agent,
    transportGeneration: 0,
    leases: new Map(),
    state: "connecting",
    retryAttempt: 0,
    readyWaiters: new Set()
  }
}

function boundedConnectionTestTimeout(timeoutMs: number): number {
  const candidate = Number.isFinite(timeoutMs) ? Math.round(timeoutMs) : 15_000
  return Math.min(Math.max(candidate, MIN_CONNECTION_TEST_TIMEOUT_MS), MAX_CONNECTION_TEST_TIMEOUT_MS)
}
