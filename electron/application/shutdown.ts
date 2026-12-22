import { releaseResources, type CleanupFailureReason, type CleanupResult } from "./release-resources"

export interface ShutdownActions {
  flushWorkspace(): Promise<void>
  discardSessions(): Promise<void>
  flushForwardingProfiles(): Promise<void>
  releaseWindows(): Promise<void>
  flushHistory(): Promise<void>
  closeDiagnostics(): Promise<void>
}

export async function finishShutdown(
  actions: ShutdownActions,
  onFailure: (name: string, reason: CleanupFailureReason) => void
): Promise<CleanupResult> {
  const [storage, windows] = await Promise.all([
    releaseResources([
      { name: "workspace-flush", release: () => actions.flushWorkspace() },
      { name: "workspace-discard-sessions", release: () => actions.discardSessions() },
      { name: "forwarding-profiles-flush", release: () => actions.flushForwardingProfiles() }
    ], onFailure),
    releaseResources([{ name: "windows-release", release: () => actions.releaseWindows() }], onFailure)
  ])
  const history = await releaseResources([{ name: "history-flush", release: () => actions.flushHistory() }], onFailure, { timeoutMs: 3_000 })
  const diagnostics = await releaseResources([{ name: "diagnostics-close", release: () => actions.closeDiagnostics() }], onFailure, { timeoutMs: 1_000 })
  return { failures: [...storage.failures, ...windows.failures, ...history.failures, ...diagnostics.failures] }
}
