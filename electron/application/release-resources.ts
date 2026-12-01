export type CleanupFailureReason = "failed" | "timeout"

export interface CleanupResult {
  failures: Array<{ name: string; reason: CleanupFailureReason }>
}

export async function releaseResources(
  steps: ReadonlyArray<{ name: string; release: () => Promise<void> }>,
  onFailure: (name: string, reason: CleanupFailureReason) => void,
  options: { timeoutMs?: number } = {}
): Promise<CleanupResult> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const deadline = Date.now() + Math.max(0, timeoutMs)
  const failures: CleanupResult["failures"] = []
  for (const step of steps) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const operation = Promise.resolve().then(() => step.release()).then(
      () => undefined,
      () => "failed" as const
    )
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()))
    })
    const failure = await Promise.race([operation, timeout])
    if (timer) clearTimeout(timer)
    if (failure) {
      failures.push({ name: step.name, reason: failure })
      try { onFailure(step.name, failure) } catch { /* Diagnostics must not interrupt cleanup. */ }
    }
  }
  return { failures }
}
