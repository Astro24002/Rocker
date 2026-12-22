import type { HostFingerprintVerifier } from "ssh2"
import { inspectHostKey as inspectStoredHostKey, normalizeFingerprint, type HostKeyInspection } from "./host-keys"
import type { ResolvedConnectionRequest, SshConnectionManagerOptions } from "./connection-contract"
import type { ConnectionRecord } from "./connection-record"
import { HostKeyError } from "./connection-failure"

type TrustOptions = Pick<SshConnectionManagerOptions, "inspectHostKey" | "hostKeys" | "promptForHostKey" | "trustHostKey" | "replaceHostKey">

export class HostKeyVerifier {
  constructor(private readonly options: TrustOptions) {}

  forTransport(
    record: ConnectionRecord, resolved: ResolvedConnectionRequest, fail: (error: Error) => void, isActive: () => boolean
  ): HostFingerprintVerifier {
    return ((fingerprint: string, verify: (accepted: boolean) => void): void => {
      const complete = (accepted: boolean): void => {
        if (!isActive()) return
        try {
          verify(accepted)
        } catch {
          fail(new HostKeyError("Host Key verification failed", "host-key-rejected"))
        }
      }
      void this.verifyHostKey(record, resolved, fingerprint, isActive).then(
        (accepted) => complete(accepted),
        (error: unknown) => {
          if (!isActive()) return
          if (error instanceof HostKeyError) record.connectFailureReason = error.reason
          complete(false)
          fail(error instanceof Error ? error : new Error("Host Key was rejected"))
        }
      )
    }) as unknown as HostFingerprintVerifier
  }

  private async verifyHostKey(
    record: ConnectionRecord,
    resolved: ResolvedConnectionRequest,
    fingerprint: string,
    isActive: () => boolean
  ): Promise<boolean> {
    try {
      if (!isActive()) return false
      const inspection = await this.inspectHostKey(resolved, fingerprint)
      if (!isActive()) return false
      if (inspection.status === "match") {
        record.verifiedFingerprint = normalizeFingerprint(inspection.fingerprint)
        return true
      }
      const approved = await this.options.promptForHostKey({
        owner: record.owner,
        host: resolved.trustHost ?? resolved.host,
        port: resolved.port,
        inspection
      })
      if (!isActive()) return false
      if (!approved) {
        throw new HostKeyError(
          inspection.status === "changed" ? "Host Key changed" : "Host Key was rejected",
          inspection.status === "changed" ? "host-key-changed" : "host-key-rejected"
        )
      }
      if (inspection.status === "unknown") {
        const trust = this.options.trustHostKey ?? this.options.hostKeys?.trust.bind(this.options.hostKeys)
        if (!trust) throw new HostKeyError("Host Key was rejected", "host-key-rejected")
        try {
          await trust(resolved.trustHost ?? resolved.host, resolved.port, inspection.fingerprint)
        } catch {
          throw new HostKeyError("Host Key could not be trusted", "host-key-rejected")
        }
        if (!isActive()) return false
        record.verifiedFingerprint = normalizeFingerprint(inspection.fingerprint)
        return true
      }
      const replace = this.options.replaceHostKey ?? this.options.hostKeys?.replace?.bind(this.options.hostKeys)
      if (!replace) throw new HostKeyError("Host Key changed", "host-key-changed")
      try {
        await replace(resolved.trustHost ?? resolved.host, resolved.port, inspection.storedFingerprint, inspection.receivedFingerprint)
      } catch {
        throw new HostKeyError("Host Key changed while saving replacement", "host-key-changed")
      }
      if (!isActive()) return false
      record.verifiedFingerprint = normalizeFingerprint(inspection.receivedFingerprint)
      return true
    } catch (error) {
      if (error instanceof HostKeyError) throw error
      throw new HostKeyError("Host Key verification failed", "host-key-rejected")
    }
  }

  private async inspectHostKey(resolved: ResolvedConnectionRequest, fingerprint: string): Promise<HostKeyInspection> {
    if (this.options.inspectHostKey) return this.options.inspectHostKey(resolved, fingerprint)
    if (!this.options.hostKeys) throw new HostKeyError("Host Key was rejected", "host-key-rejected")
    return inspectStoredHostKey(this.options.hostKeys, resolved.trustHost ?? resolved.host, resolved.port, fingerprint)
  }
}
