import { createHash } from "node:crypto"
import type { RuntimeOwner } from "../runtime/owner"
import { normalizeFingerprint } from "./host-keys"
import type { ConnectionAcquireRequest, ResolvedConnectionRequest, SshConnectionManagerOptions } from "./connection-contract"
import type { ConnectionRecord } from "./connection-record"
import { cancelledFailure } from "./connection-failure"

interface PendingConnectionRequest {
  owner: RuntimeOwner
  controller: AbortController
  dispose(): void
}

export class ConnectionRequests {
  private readonly pendingRequests = new Set<PendingConnectionRequest>()

  constructor(private readonly options: Pick<SshConnectionManagerOptions, "resolve">) {}

  get size(): number { return this.pendingRequests.size }

  track(owner: RuntimeOwner, signal: AbortSignal | undefined): PendingConnectionRequest {
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    const pending: PendingConnectionRequest = {
      owner,
      controller,
      dispose: () => {
        signal?.removeEventListener("abort", onAbort)
        this.pendingRequests.delete(pending)
      }
    }
    this.pendingRequests.add(pending)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) controller.abort()
    return pending
  }

  cancel(matches: (owner: RuntimeOwner) => boolean): void {
    for (const pending of this.pendingRequests) {
      if (matches(pending.owner)) pending.controller.abort()
    }
  }

  resolve(request: ConnectionAcquireRequest): Promise<ResolvedConnectionRequest> {
    const signal = request.signal
    if (!signal) return this.options.resolve(request)
    if (signal.aborted) return Promise.reject(cancelledFailure())
    return new Promise<ResolvedConnectionRequest>((resolve, reject) => {
      let settled = false
      const disposeAbort = (): void => signal.removeEventListener("abort", onAbort)
      const settle = (action: () => void): void => {
        if (settled) return
        settled = true
        disposeAbort()
        action()
      }
      const onAbort = (): void => settle(() => reject(cancelledFailure()))
      signal.addEventListener("abort", onAbort, { once: true })

      let resolution: Promise<ResolvedConnectionRequest>
      try {
        resolution = this.options.resolve(request)
      } catch (error) {
        settle(() => reject(error))
        return
      }
      void resolution.then(
        (value) => settle(() => resolve(value)),
        (error: unknown) => settle(() => reject(error))
      )
      if (signal.aborted) onAbort()
    })
  }
}

export function connectionIdentity(hostId: string, resolved: ResolvedConnectionRequest): string {
  return createHash("sha256").update(JSON.stringify({
    hostId,
    trustHost: resolved.trustHost,
    interactive: resolved.interactive,
    route: resolved.hops?.map(hop => connectionIdentity(hostId, hop)),
    host: resolved.host,
    port: resolved.port,
    username: resolved.username,
    authMethod: resolved.authMethod,
    identityFile: resolved.identityFile,
    agent: resolved.agent,
    securityContextKey: resolved.securityContextKey
  })).digest("hex")
}

export function matchesKnownHostKey(record: ConnectionRecord, resolved: ResolvedConnectionRequest): boolean {
  return [...(resolved.hops ?? []), resolved].every((step, index) => {
    const verified = step === resolved ? record.verifiedFingerprint : record.hopFingerprints?.[index]
    const fingerprint = step.knownHostKeyFingerprint
    // Share a pending trust prompt only until this step has actually verified its key.
    if (record.state === "connecting" && record.pendingFingerprints && verified === undefined) {
      return record.pendingFingerprints[index] === fingerprint
    }
    if (fingerprint === undefined) return !resolved.hops
    return fingerprint !== null && verified === normalizeFingerprint(fingerprint)
  })
}
