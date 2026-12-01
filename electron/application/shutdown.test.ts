import { afterEach, describe, expect, it, vi } from "vitest"
import { finishShutdown, type ShutdownActions } from "./shutdown"

afterEach(() => vi.useRealTimers())

function actions(calls: string[]): ShutdownActions {
  return {
    flushWorkspace: async () => { calls.push("workspace") },
    discardSessions: async () => { calls.push("discard") },
    flushForwardingProfiles: async () => { calls.push("profiles") },
    releaseWindows: async () => { calls.push("windows") },
    flushHistory: async () => { calls.push("history") },
    closeDiagnostics: async () => { calls.push("diagnostics") }
  }
}

describe("finishShutdown", () => {
  it("clears sessions after flushing workspace and flushes history after window cleanup", async () => {
    const calls: string[] = []
    const report = vi.fn()
    const result = await finishShutdown(actions(calls), report)
    expect(result.failures).toEqual([])
    expect(calls.indexOf("workspace")).toBeLessThan(calls.indexOf("discard"))
    expect(calls.indexOf("discard")).toBeLessThan(calls.indexOf("profiles"))
    expect(calls.indexOf("windows")).toBeLessThan(calls.indexOf("history"))
    expect(calls.indexOf("history")).toBeLessThan(calls.indexOf("diagnostics"))
    expect(report).not.toHaveBeenCalled()
  })

  it("cleans windows while workspace writes are stuck and reports the timeout", async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    let rejectLate!: (error: Error) => void
    const steps = actions(calls)
    steps.flushWorkspace = () => { calls.push("workspace"); return new Promise<void>((_resolve, reject) => { rejectLate = reject }) }
    const report = vi.fn()
    const pending = finishShutdown(steps, report)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toContain("windows")
    expect(calls).not.toContain("history")
    await vi.advanceTimersByTimeAsync(5_010)
    const result = await pending
    expect(result.failures).toEqual([{ name: "workspace-flush", reason: "timeout" }])
    expect(calls).toEqual(expect.arrayContaining(["discard", "profiles", "history", "diagnostics"]))
    expect(report).toHaveBeenCalledWith("workspace-flush", "timeout")
    rejectLate(new Error("private late error"))
    await vi.runAllTicks()
  })

  it("bounds history and diagnostics and keeps their failures observable", async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const steps = actions(calls)
    steps.flushHistory = () => { calls.push("history"); return new Promise<void>(() => undefined) }
    steps.closeDiagnostics = () => { calls.push("diagnostics"); return new Promise<void>(() => undefined) }
    const report = vi.fn()
    const pending = finishShutdown(steps, report)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(await pending).toEqual({ failures: [
      { name: "history-flush", reason: "timeout" },
      { name: "diagnostics-close", reason: "timeout" }
    ] })
    expect(report).toHaveBeenCalledWith("diagnostics-close", "timeout")
  })

  it("attempts session discard after a workspace flush failure", async () => {
    const calls: string[] = []
    const steps = actions(calls)
    steps.flushWorkspace = async () => { throw new Error("secret") }
    const result = await finishShutdown(steps, () => { throw new Error("report failed") })
    expect(result.failures).toEqual([{ name: "workspace-flush", reason: "failed" }])
    expect(calls).toContain("discard")
    expect(calls).toContain("diagnostics")
  })
})
