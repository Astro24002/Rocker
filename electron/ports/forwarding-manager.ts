import { randomUUID } from "node:crypto"
import { createServer, type Socket } from "node:net"
import type { ClientChannel } from "ssh2"
import { ConnectionFailureError } from "../ssh/connection-manager"
import type {
  ConnectionCommandExecutor,
  ConnectionEvent,
  ConnectionLease,
  ConnectionLeaseController,
  ConnectionAcquireRequest
} from "../ssh/connection-manager"
import { normalizeForwardingProfile } from "../storage/forwarding-profile-store"
import type { ForwardingProfile } from "../storage/types"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import type { TerminalFailureReason } from "../ssh/types"
import type { ForwardingResourceSnapshot } from "../runtime/resource-snapshot"
import type { ForwardingInfo, ForwardingSpec } from "./types"

export interface LocalListener {
  once(event: "error", listener: (error: NodeJS.ErrnoException) => void): void
  listen(port: number, host: string, callback: () => void): void
  close(callback: (error?: Error) => void): void
  address(): string | { port: number } | null
}

export type LocalListenerFactory = (onConnection: (socket: Socket) => void) => LocalListener

export interface ForwardingConnectionAccess extends ConnectionLeaseController, ConnectionCommandExecutor {
  onEvent(listener: (event: ConnectionEvent) => void): () => void
  acquire?: (request: ConnectionAcquireRequest) => Promise<ConnectionLease>
}

export interface ForwardingManagerOptions {
  createListener?: LocalListenerFactory
  onEvent?: (event: ForwardingEvent) => void
}

export type ForwardingEvent = {
  kind: "started" | "resumed" | "suspended" | "stopped" | "error"
  forwardingId?: string
  connectionId?: string
  owner: RuntimeOwner
  hostId?: string
  profileId?: string
  reason?: TerminalFailureReason
}

// Final results are value snapshots only. Never retain a listener, lease or pending promise here.
interface ForwardingResult {
  info: ForwardingInfo
  owner: RuntimeOwner
}

const RECENT_DIRECT_LIMIT = 64

interface ForwardingRecord extends ForwardingResult {
  lease?: ConnectionLease
  leaseRelease?: Promise<void>
  listener?: LocalListener
  listenerClose?: Promise<void>
  sockets?: Set<Socket>
  activationGeneration: number
  activation?: {
    generation: number
    controller: AbortController
    promise: Promise<void>
  }
  stopPromise?: Promise<void>
}

class ForwardingStartCancelled extends Error {
  constructor() { super("Port forwarding start was cancelled") }
}

export class ForwardingManager {
  private readonly records = new Map<string, ForwardingRecord>()
  private readonly profileResults = new Map<string, ForwardingResult>()
  private readonly recentDirect = new Map<string, ForwardingResult>()
  private readonly pendingProfiles = new Map<string, { owner: RuntimeOwner; controller: AbortController; promise: Promise<ForwardingInfo> }>()
  private readonly createListener: LocalListenerFactory
  private readonly diagnosticEvent?: (event: ForwardingEvent) => void
  private readonly listeners = new Set<(event: ForwardingEvent) => void>()

  public constructor(private readonly connections: ForwardingConnectionAccess, options: ForwardingManagerOptions = {}) {
    this.createListener = options.createListener ?? defaultListenerFactory
    this.diagnosticEvent = options.onEvent
    this.connections.onEvent((event) => this.handleConnectionEvent(event))
  }

  public async start(connectionId: string, spec: ForwardingSpec, owner: RuntimeOwner): Promise<ForwardingInfo> {
    const info: ForwardingInfo = {
      ...forwardingSpec(spec),
      id: randomUUID(),
      connectionId,
      status: "starting"
    }
    const lease = this.connections.retain(connectionId, owner, "forward")
    const record: ForwardingRecord = { info, owner, lease, activationGeneration: 0 }
    this.records.set(info.id, record)
    try {
      await this.scheduleActivation(record)
      if (!record.lease || record.info.status === "stopping" || record.info.status === "stopped") throw new ForwardingStartCancelled()
      this.emit({ kind: "started", forwardingId: info.id, connectionId, owner })
      return this.copyInfo(record)
    } catch (error) {
      if (!record.listener) await this.releaseLease(record)
      throw error
    }
  }

  public async startProfile(profile: ForwardingProfile, owner: RuntimeOwner): Promise<ForwardingInfo> {
    const normalizedProfile = normalizeForwardingProfile(profile)
    if (!normalizedProfile) throw new Error("Forwarding profile is invalid")
    if (!this.connections.acquire) throw new Error("Host forwarding acquisition is unavailable")
    const pending = this.pendingProfiles.get(normalizedProfile.id)
    if (pending) {
      if (!sameRuntimeOwner(pending.owner, owner)) throw new Error("Port forwarding is owned by another window")
      return pending.promise
    }
    const controller = new AbortController()
    const promise = this.startProfileAttempt(normalizedProfile, owner, controller.signal)
    this.pendingProfiles.set(normalizedProfile.id, { owner, controller, promise })
    try {
      return await promise
    } finally {
      if (this.pendingProfiles.get(normalizedProfile.id)?.promise === promise) this.pendingProfiles.delete(normalizedProfile.id)
    }
  }

  private async startProfileAttempt(profile: ForwardingProfile, owner: RuntimeOwner, signal: AbortSignal): Promise<ForwardingInfo> {
    if (signal.aborted) throw new ForwardingStartCancelled()
    const existing = [...this.records.values()].find((record) => record.info.profileId === profile.id)
    if (existing) {
      if (existing.info.status === "stopping" && existing.stopPromise) {
        await existing.stopPromise
        return this.startProfileAttempt(profile, owner, signal)
      }
      if (existing.info.status === "error" && (existing.lease || existing.listener || existing.listenerClose)) {
        if (!sameRuntimeOwner(existing.owner, owner)) throw new Error("Port forwarding is owned by another window")
        await this.ensureStopped(existing)
        return this.startProfileAttempt(profile, owner, signal)
      }
      if (!sameRuntimeOwner(existing.owner, owner)) {
        throw new Error("Port forwarding is owned by another window")
      }
      if (existing.info.status === "forwarding" || existing.info.status === "starting") return this.copyInfo(existing)
      if (existing.info.status === "suspended" && existing.lease) {
        await this.scheduleActivation(existing)
        if (signal.aborted) throw new ForwardingStartCancelled()
        this.emit({
          kind: "resumed",
          forwardingId: existing.info.id,
          connectionId: existing.info.connectionId,
          owner,
          hostId: profile.hostId,
          profileId: profile.id
        })
        return this.copyInfo(existing)
      }
    }
    if (!this.connections.acquire) throw new Error("Host forwarding acquisition is unavailable")
    let lease: ConnectionLease
    try {
      lease = await this.connections.acquire({ hostId: profile.hostId, owner, kind: "forward", signal })
    } catch (error) {
      if (signal.aborted && error instanceof ConnectionFailureError && error.reason === "cancelled") throw new ForwardingStartCancelled()
      throw error
    }
    if (signal.aborted) {
      await this.connections.release(lease.id)
      throw new ForwardingStartCancelled()
    }
    return this.activateProfile(profile, owner, lease, existing, signal)
  }

  public async createProfileRuntime(
    profile: ForwardingProfile,
    connectionId: string,
    owner: RuntimeOwner
  ): Promise<ForwardingInfo> {
    const normalizedProfile = normalizeForwardingProfile(profile)
    if (!normalizedProfile) throw new Error("Forwarding profile is invalid")
    profile = normalizedProfile
    const pending = this.pendingProfiles.get(profile.id)
    if (pending) {
      if (!sameRuntimeOwner(pending.owner, owner)) throw new Error("Port forwarding is owned by another window")
      return pending.promise
    }
    const existing = [...this.records.values()].find((record) => record.info.profileId === profile.id)
    if (existing?.info.status === "error" && (existing.lease || existing.listener || existing.listenerClose)) {
      if (!sameRuntimeOwner(existing.owner, owner)) throw new Error("Port forwarding is owned by another window")
      await this.ensureStopped(existing)
      return this.createProfileRuntime(profile, connectionId, owner)
    }
    if (existing && existing.info.status !== "stopped" && existing.info.status !== "error") {
      if (existing.info.status === "stopping" && existing.stopPromise) {
        await existing.stopPromise
        return this.createProfileRuntime(profile, connectionId, owner)
      }
      if (!sameRuntimeOwner(existing.owner, owner)) throw new Error("Port forwarding is owned by another window")
      if (existing.info.status === "forwarding" || existing.info.status === "starting") return this.copyInfo(existing)
    }
    const lease = this.connections.retain(connectionId, owner, "forward")
    try {
      if (existing?.lease) await this.releaseLease(existing)
    } catch (error) {
      await this.connections.release(lease.id)
      throw error
    }
    return this.activateProfile(profile, owner, lease, existing)
  }

  private async activateProfile(
    profile: ForwardingProfile, owner: RuntimeOwner, lease: ConnectionLease,
    existing?: ForwardingRecord, signal?: AbortSignal
  ): Promise<ForwardingInfo> {
    const previous = existing ?? [...this.profileResults.values()].find(result => result.info.profileId === profile.id)
    const info: ForwardingInfo = {
      ...forwardingSpec(profile),
      id: previous?.info.id ?? randomUUID(),
      profileId: profile.id,
      hostId: profile.hostId,
      connectionId: lease.connectionId,
      status: "starting"
    }
    this.profileResults.delete(info.id)
    const record: ForwardingRecord = existing ?? { info, owner, activationGeneration: 0 }
    record.info = info
    record.owner = owner
    record.lease = lease
    record.stopPromise = undefined
    record.activationGeneration += 1
    this.records.set(info.id, record)
    try {
      await this.scheduleActivation(record)
      if (signal?.aborted || !record.lease || record.info.status === "stopping" || record.info.status === "stopped") throw new ForwardingStartCancelled()
      this.emit({
        kind: previous ? "resumed" : "started",
        forwardingId: info.id,
        connectionId: lease.connectionId,
        owner,
        hostId: profile.hostId,
        profileId: profile.id
      })
      return this.copyInfo(record)
    } catch (error) {
      if (!record.listener) await this.releaseLease(record)
      throw error
    }
  }

  public async resume(forwardingId: string): Promise<ForwardingInfo> {
    const record = this.records.get(forwardingId)
    if (!record) {
      const previous = this.resultFor(forwardingId)
      if (!previous) throw new Error("Port forwarding was not found")
      if (previous.info.status === "stopped" && previous.info.profileId) {
        throw new Error("Use the saved forwarding profile to restart this forward")
      }
      throw new Error("Port forwarding is not suspended")
    }
    if (record.info.status !== "suspended" || !record.lease) throw new Error("Port forwarding is not suspended")
    await this.scheduleActivation(record)
    this.emit({
      kind: "resumed",
      forwardingId: record.info.id,
      connectionId: record.info.connectionId,
      owner: record.owner,
      hostId: record.info.hostId,
      profileId: record.info.profileId
    })
    return this.copyInfo(record)
  }

  private resultFor(id: string): ForwardingResult | undefined {
    return this.records.get(id) ?? this.profileResults.get(id) ?? this.recentDirect.get(id)
  }

  public forgetProfileResult(profileId: string): void {
    for (const [id, result] of this.profileResults) {
      if (result.info.profileId === profileId) this.profileResults.delete(id)
    }
  }

  private retireIfIdle(record: ForwardingRecord): void {
    const { info, owner } = record
    if (this.records.get(info.id) !== record || (info.status !== "stopped" && info.status !== "error")) return
    if (record.lease || record.leaseRelease || record.listener || record.listenerClose || record.activation) return
    this.records.delete(info.id)
    const result = { info: { ...info }, owner }
    if (info.profileId) {
      this.profileResults.set(info.id, result)
    } else {
      // A caller can still check a just-stopped ID, but temporary forwards have no persistent rule.
      this.recentDirect.set(info.id, result)
      if (this.recentDirect.size > RECENT_DIRECT_LIMIT) {
        const oldest = this.recentDirect.keys().next()
        if (!oldest.done) this.recentDirect.delete(oldest.value)
      }
    }
  }

  public get(id: string): ForwardingInfo | undefined {
    const record = this.resultFor(id)
    return record ? { ...record.info } : undefined
  }

  public ownerForForwarding(id: string): RuntimeOwner | undefined {
    const record = this.resultFor(id)
    return record && record.info.status !== "stopped" ? record.owner : undefined
  }

  public resourceSnapshot(): ForwardingResourceSnapshot {
    let listeners = 0
    let activationTasks = 0
    for (const record of this.records.values()) {
      if (record.listener) listeners += 1
      if (record.activation) activationTasks += 1
    }
    return { forwards: this.records.size, listeners, activationTasks }
  }

  public resultCounts(): { saved: number; temporary: number } {
    return { saved: this.profileResults.size, temporary: this.recentDirect.size }
  }

  private listedResults(owner?: RuntimeOwner): ForwardingInfo[] {
    return [
      ...this.records.values(),
      ...this.profileResults.values(),
      ...[...this.recentDirect.values()].filter(result => result.info.status === "error")
    ].filter(result => !owner || sameRuntimeOwner(result.owner, owner)).map(result => ({ ...result.info }))
  }

  public list(): ForwardingInfo[] {
    return this.listedResults()
  }

  public listForOwner(owner: RuntimeOwner): ForwardingInfo[] {
    return this.listedResults(owner)
  }

  public onEvent(listener: (event: ForwardingEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  public async stop(id: string): Promise<void> {
    const record = this.records.get(id)
    const current = record ?? this.resultFor(id)
    if (!current) return
    const { info, owner } = current
    const candidate = info.profileId ? this.pendingProfiles.get(info.profileId) : undefined
    const pending = candidate && sameRuntimeOwner(candidate.owner, owner) ? candidate : undefined
    pending?.controller.abort()
    if (record) await this.ensureStopped(record)
    else if (info.status === "error") this.markStopped(current)
    if (pending) {
      try {
        await pending.promise
      } catch (error) {
        if (!(error instanceof ForwardingStartCancelled)) throw error
      }
    }
  }

  private async ensureStopped(record: ForwardingRecord): Promise<void> {
    const stopping = record.stopPromise ?? (record.stopPromise = this.stopRecord(record))
    try {
      await stopping
    } catch (error) {
      if (record.stopPromise === stopping) record.stopPromise = undefined
      throw error
    }
  }

  public assertProfileOwner(profileId: string, requester: RuntimeOwner): void {
    const pending = this.pendingProfiles.get(profileId)
    const records = [...this.records.values()].filter(record => record.info.profileId === profileId)
    if ((pending && !sameRuntimeOwner(pending.owner, requester)) || records.some(record =>
      record.info.status !== "stopped" && !sameRuntimeOwner(record.owner, requester) &&
      (record.info.status !== "error" || record.lease || record.listener || record.listenerClose))) {
      throw new Error("Port forwarding is owned by another window")
    }
  }

  public async stopProfile(profileId: string, requester?: RuntimeOwner): Promise<void> {
    if (requester) this.assertProfileOwner(profileId, requester)
    const pending = this.pendingProfiles.get(profileId)
    const records = [...this.records.values()].filter(record => record.info.profileId === profileId)
    pending?.controller.abort()
    const ids = records.map(record => record.info.id)
    const [stops, pendingResults] = await Promise.all([
      Promise.allSettled(ids.map((id) => this.stop(id))),
      Promise.allSettled(pending ? [pending.promise] : [])
    ])
    const failures = stops.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason)
    for (const result of pendingResults) {
      if (result.status === "rejected" && !(result.reason instanceof ForwardingStartCancelled)) failures.push(result.reason)
    }
    if (failures.length) throw new AggregateError(failures, "Port forwarding cleanup failed")
  }

  public async releaseOwner(owner: RuntimeOwner): Promise<void> {
    await this.releaseWhere((candidate) => sameRuntimeOwner(candidate, owner))
  }

  public async releaseWebContents(webContentsId: number): Promise<void> {
    await this.releaseWhere((candidate) => candidate.webContentsId === webContentsId)
  }

  private async releaseWhere(predicate: (owner: RuntimeOwner) => boolean): Promise<void> {
    // Detached errors need a final state, not another stop or a cancellation of a new owner's restart.
    for (const result of [...this.recentDirect.values(), ...this.profileResults.values()]) {
      if (result.info.status === "error" && predicate(result.owner)) this.markStopped(result)
    }
    const pending = [...this.pendingProfiles.values()].filter((entry) => predicate(entry.owner))
    for (const entry of pending) entry.controller.abort()
    const ids = [...this.records.values()].filter((record) => predicate(record.owner)).map((record) => record.info.id)
    const stops = await Promise.allSettled(ids.map((id) => this.stop(id)))
    const pendingResults = await Promise.allSettled(pending.map((entry) => entry.promise))
    const failures = stops.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason)
    for (const result of pendingResults) {
      if (result.status === "rejected" && !(result.reason instanceof ForwardingStartCancelled)) failures.push(result.reason)
    }
    if (failures.length) throw new AggregateError(failures, "Port forwarding cleanup failed")
  }

  private async stopRecord(record: ForwardingRecord): Promise<void> {
    if (record.info.status === "stopped") {
      await this.releaseLease(record)
      return
    }
    this.invalidateActivation(record)
    record.info.status = "stopping"
    try {
      await this.closeCurrentListener(record)
    } catch (error) {
      this.reportListenerCloseFailure(record)
      throw new Error("LOCAL_LISTENER_CLOSE_FAILED", { cause: error })
    }
    await this.releaseLease(record)
    this.markStopped(record)
  }

  private markStopped(record: ForwardingResult): void {
    record.info.status = "stopped"
    delete record.info.error
    const runtime = this.records.get(record.info.id)
    if (runtime === record) this.retireIfIdle(runtime)
    this.emit({
      kind: "stopped",
      forwardingId: record.info.id,
      connectionId: record.info.connectionId,
      owner: record.owner,
      hostId: record.info.hostId,
      profileId: record.info.profileId
    })
  }

  private scheduleActivation(record: ForwardingRecord): Promise<void> {
    const generation = record.activationGeneration
    if (record.activation?.generation === generation) return record.activation.promise

    const previous = record.activation?.promise ?? Promise.resolve()
    const controller = new AbortController()
    const activation = {
      generation,
      controller,
      promise: previous.catch(() => undefined).then(() => this.activate(record, generation, controller.signal))
    }
    record.activation = activation
    void activation.promise.finally(() => {
      if (record.activation === activation) record.activation = undefined
      this.retireIfIdle(record)
    }).catch(() => undefined)
    return activation.promise
  }

  private async activate(record: ForwardingRecord, generation: number, signal: AbortSignal): Promise<void> {
    await record.listenerClose
    if (!this.isActivationCurrent(record, generation)) return

    let listener: LocalListener | undefined
    try {
      listener = this.createListener((socket) => this.forwardSocket(record, listener, socket))
      record.listener = listener
      record.info.status = "starting"
      const localPort = await listen(listener, record.info, signal)
      if (!this.isActivationCurrent(record, generation, listener)) {
        if (record.listener === listener) await this.closeCurrentListener(record)
        else await record.listenerClose
        return
      }
      record.info.localPort = localPort
      record.info.status = "forwarding"
      delete record.info.error
    } catch (error) {
      if (!this.isActivationCurrent(record, generation, listener)) {
        if (listener && record.listener === listener) await this.closeCurrentListener(record)
        else await record.listenerClose
        return
      }
      if (listener) {
        record.listener = undefined
        try {
          await closeListener(listener, true)
        } catch (closeError) {
          record.listener = listener
          this.reportListenerCloseFailure(record)
          throw new Error("LOCAL_LISTENER_CLOSE_FAILED", { cause: closeError })
        }
      }
      this.setListenerFailure(record, error)
      this.emit({
        kind: "error",
        forwardingId: record.info.id,
        connectionId: record.info.connectionId,
        owner: record.owner,
        hostId: record.info.hostId,
        profileId: record.info.profileId,
        reason: forwardingFailureReason(error)
      })
      await this.releaseLease(record)
      throw new Error(record.info.error)
    }
  }

  private forwardSocket(record: ForwardingRecord, listener: LocalListener | undefined, socket: Socket): void {
    let remote: ClientChannel | undefined
    socket.on("error", () => remote?.destroy())
    socket.on("close", () => {
      record.sockets?.delete(socket)
      remote?.destroy()
    })
    if (record.listener !== listener || record.info.status !== "forwarding") {
      socket.destroy()
      return
    }
    if (!record.sockets) record.sockets = new Set()
    record.sockets.add(socket)
    if (!record.info.connectionId) {
      socket.destroy()
      return
    }
    let client
    try {
      client = this.connections.getClientForConnection(record.info.connectionId)
    } catch {
      socket.destroy()
      return
    }
    try {
      client.forwardOut(
        socket.remoteAddress ?? "127.0.0.1",
        socket.remotePort ?? 0,
        record.info.remoteAddress,
        record.info.remotePort,
        (error, stream) => {
          if (error || !stream || socket.destroyed || record.listener !== listener || record.info.status !== "forwarding") {
            stream?.destroy()
            socket.destroy()
            return
          }
          remote = stream
          stream.on("error", () => socket.destroy())
          stream.on("close", () => socket.destroy())
          socket.pipe(stream).pipe(socket)
        }
      )
    } catch {
      socket.destroy()
    }
  }

  private handleConnectionEvent(event: ConnectionEvent): void {
    const affected = [...this.records.values()].filter((record) =>
      record.info.connectionId === event.connectionId && sameRuntimeOwner(record.owner, event.owner)
    )
    if (event.kind === "lost") {
      for (const record of affected) this.suspend(record, event.reason)
      return
    }
    if (event.kind === "ready") {
      for (const record of affected) {
        if (record.info.status === "suspended" && isLoopback(record.info.localAddress)) {
          void this.scheduleActivation(record).then(() => {
            if (record.info.status === "forwarding") {
              this.emit({
                kind: "resumed",
                forwardingId: record.info.id,
                connectionId: record.info.connectionId,
                owner: record.owner,
                hostId: record.info.hostId,
                profileId: record.info.profileId
              })
            }
          }).catch(() => undefined)
        }
      }
      return
    }
    if (event.kind === "failed") {
      for (const record of affected) this.fail(record, event.reason)
    }
  }

  private suspend(record: ForwardingRecord, reason: TerminalFailureReason = "network"): void {
    if (!record.lease || record.info.status === "stopped" || record.info.status === "stopping" || record.info.status === "error") return
    this.invalidateActivation(record)
    record.info.status = "suspended"
    delete record.info.error
    this.emit({
      kind: "suspended",
      forwardingId: record.info.id,
      connectionId: record.info.connectionId,
      owner: record.owner,
      hostId: record.info.hostId,
      profileId: record.info.profileId,
      reason
    })
    void this.closeCurrentListener(record).catch(() => this.reportListenerCloseFailure(record))
  }

  private fail(record: ForwardingRecord, reason: string): void {
    if (!record.lease || record.info.status === "stopped" || record.info.status === "stopping" || record.info.status === "error") return
    this.invalidateActivation(record)
    record.info.status = "error"
    record.info.error = reason
    this.emit({
      kind: "error",
      forwardingId: record.info.id,
      connectionId: record.info.connectionId,
      owner: record.owner,
      hostId: record.info.hostId,
      profileId: record.info.profileId,
      reason: forwardingFailureReason(reason)
    })
    void this.closeCurrentListener(record)
      .then(() => this.releaseLease(record).catch(() => undefined))
      .catch(() => this.reportListenerCloseFailure(record))
  }

  private invalidateActivation(record: ForwardingRecord): void {
    record.activationGeneration += 1
    record.activation?.controller.abort()
  }

  private isActivationCurrent(record: ForwardingRecord, generation: number, listener?: LocalListener): boolean {
    if (
      record.activationGeneration !== generation ||
      !record.lease ||
      (record.info.status !== "starting" && record.info.status !== "suspended")
    ) return false
    return !listener || record.listener === listener
  }

  private closeCurrentListener(record: ForwardingRecord): Promise<void> {
    const listener = record.listener
    if (!listener) return record.listenerClose ?? Promise.resolve()
    record.listener = undefined
    const closing = closeListener(listener, !record.activation).catch((error: unknown) => {
      if (!record.listener) record.listener = listener
      throw error
    })
    for (const socket of record.sockets ?? []) socket.destroy()
    record.listenerClose = closing
    void closing.finally(() => {
      if (record.listenerClose === closing) record.listenerClose = undefined
    }).catch(() => undefined)
    return closing
  }

  private async releaseLease(record: ForwardingRecord): Promise<void> {
    if (record.leaseRelease) return record.leaseRelease
    const lease = record.lease
    if (!lease) return
    const releasing = Promise.resolve().then(() => this.connections.release(lease.id)).then(() => {
      if (record.lease === lease) record.lease = undefined
    }).catch((error: unknown) => {
      record.info.status = "error"
      record.info.error = "FORWARDING_LEASE_RELEASE_FAILED"
      this.emit({
        kind: "error",
        forwardingId: record.info.id,
        connectionId: record.info.connectionId,
        owner: record.owner,
        hostId: record.info.hostId,
        profileId: record.info.profileId,
        reason: "unknown"
      })
      throw new Error("FORWARDING_LEASE_RELEASE_FAILED", { cause: error })
    })
    record.leaseRelease = releasing
    try {
      await releasing
    } finally {
      if (record.leaseRelease === releasing) record.leaseRelease = undefined
      this.retireIfIdle(record)
    }
  }

  private setListenerFailure(record: ForwardingRecord, error: unknown): void {
    record.info.status = "error"
    const errno = error as NodeJS.ErrnoException
    record.info.error = errno?.code === "EADDRINUSE" ? "LOCAL_PORT_IN_USE" : (errno?.code ?? messageFor(error))
  }

  private reportListenerCloseFailure(record: ForwardingRecord): void {
    record.info.status = "error"
    record.info.error = "LOCAL_LISTENER_CLOSE_FAILED"
    this.emit({
      kind: "error",
      forwardingId: record.info.id,
      connectionId: record.info.connectionId,
      owner: record.owner,
      hostId: record.info.hostId,
      profileId: record.info.profileId,
      reason: "unknown"
    })
  }

  private copyInfo(record: ForwardingRecord): ForwardingInfo {
    return { ...record.info }
  }

  private emit(event: ForwardingEvent): void {
    try {
      this.diagnosticEvent?.(event)
    } catch {
      // Diagnostics must never change forwarding behavior.
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Renderer event delivery must never change forwarding behavior.
      }
    }
  }
}

const defaultListenerFactory: LocalListenerFactory = (onConnection) => {
  const server = createServer(onConnection)
  return {
    once: (event, listener) => { server.once(event, listener) },
    listen: (port, host, callback) => { server.listen(port, host, callback) },
    close: (callback) => { server.close(callback) },
    address: () => server.address()
  }
}

function listen(listener: LocalListener, spec: ForwardingSpec, signal: AbortSignal): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let settled = false
    const cancel = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", cancel)
      reject(new Error("Port forwarding activation was cancelled"))
    }
    const fail = (error: NodeJS.ErrnoException): void => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", cancel)
      reject(error)
    }
    listener.once("error", fail)
    if (signal.aborted) { cancel(); return }
    signal.addEventListener("abort", cancel, { once: true })
    try {
      listener.listen(spec.localPort, spec.localAddress, () => {
        if (settled) {
          if (signal.aborted) void closeListener(listener, true).catch(() => undefined)
          return
        }
        settled = true
        signal.removeEventListener("abort", cancel)
        const address = listener.address()
        resolve(address && typeof address !== "string" ? address.port : spec.localPort)
      })
    } catch (error) {
      fail(error as NodeJS.ErrnoException)
    }
  })
}

function forwardingSpec(profile: ForwardingSpec): ForwardingSpec {
  return {
    localAddress: profile.localAddress,
    localPort: profile.localPort,
    remoteAddress: profile.remoteAddress,
    remotePort: profile.remotePort
  }
}

function closeListener(listener: LocalListener, ignoreNotRunning = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      if (error && !(ignoreNotRunning && (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING")) reject(error)
      else resolve()
    }
    try {
      listener.close(finish)
    } catch (error) {
      finish(error instanceof Error ? error : new Error("Port forwarding listener could not be closed"))
    }
  })
}

function isLoopback(address: string): boolean {
  return address === "127.0.0.1" || address === "::1"
}

function messageFor(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "LOCAL_LISTENER_FAILED"
}

function forwardingFailureReason(error: unknown): TerminalFailureReason {
  if (error === "network" || error === "timeout" || error === "dns" || error === "authentication" ||
    error === "host-key-changed" || error === "host-key-rejected" || error === "configuration" ||
    error === "channel-ended" || error === "local-port-in-use" || error === "cancelled" || error === "unknown") {
    return error
  }
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code).toUpperCase()
    : ""
  return code === "EADDRINUSE" || error === "LOCAL_PORT_IN_USE" ? "local-port-in-use" : "unknown"
}
