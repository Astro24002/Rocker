import { afterEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "../storage/settings-store"
import { StorageBlockedError } from "../storage/storage-result"
import { reportStartupFailure, type StartupFailureActions, type StartupFailureContext, type StartupPhase } from "./startup-failure"

afterEach(() => vi.useRealTimers())

function harness() {
  const diagnostics = { record: vi.fn(), snapshot: vi.fn(() => []), close: vi.fn(async () => undefined) }
  const actions = {
    showFailure: vi.fn<StartupFailureActions["showFailure"]>(async () => "close"),
    chooseExport: vi.fn<StartupFailureActions["chooseExport"]>(async () => "/private/export.json"),
    exportDiagnostics: vi.fn<StartupFailureActions["exportDiagnostics"]>(async () => undefined),
    warn: vi.fn(), quit: vi.fn()
  }
  const context: StartupFailureContext = { phase: "import-recovery", diagnostics }
  return { context, diagnostics, actions }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

describe("startup failure reporting", () => {
  it.each([
    ["data-directory", Object.assign(new Error("private failure"), { code: "EACCES" }), "permission"],
    ["services", new Error("private failure"), "unavailable"],
    ["import-recovery", new Error("private failure"), "recovery-failed"],
    ["windows", new StorageBlockedError({ store: "workspace", reason: "conflict", message: "private failure" }), "conflict"]
  ] as const)("records a safe %s failure and closes diagnostics before exit", async (phase: StartupPhase, error, reason) => {
    const { context, diagnostics, actions } = harness()
    context.phase = phase
    await reportStartupFailure(context, error, actions)

    expect(diagnostics.record).toHaveBeenCalledWith({ category: "system", action: "startup-failed", state: phase, reason })
    expect(diagnostics.close.mock.invocationCallOrder[0]).toBeLessThan(actions.quit.mock.invocationCallOrder[0])
    expect(actions.quit).toHaveBeenCalledOnce()
    expect(JSON.stringify([diagnostics.record.mock.calls, actions.showFailure.mock.calls])).not.toContain("private failure")
  })

  it("keeps cancellation distinct from a saved export", async () => {
    const { context, actions } = harness()
    actions.showFailure.mockResolvedValueOnce("save")
    actions.chooseExport.mockResolvedValueOnce(undefined)
    await reportStartupFailure(context, new Error("secret"), actions)

    expect(actions.showFailure).toHaveBeenCalledTimes(2)
    expect(actions.exportDiagnostics).not.toHaveBeenCalled()
    expect(JSON.stringify(actions.showFailure.mock.calls)).not.toContain("Diagnostics saved.")
  })

  it("allows a failed export to be retried with accurate feedback and no private paths", async () => {
    const { context, diagnostics, actions } = harness()
    context.readSettings = async () => ({ ...defaultSettings, locale: "zh-CN" })
    actions.showFailure.mockResolvedValueOnce("save").mockResolvedValueOnce("save")
    actions.exportDiagnostics.mockRejectedValueOnce(new Error("/private/export.json password=secret"))
    await reportStartupFailure(context, new Error("private startup error"), actions)

    expect(actions.exportDiagnostics).toHaveBeenCalledTimes(2)
    expect(actions.showFailure.mock.calls[0][0]).toMatchObject({ title: "Rocker \u65e0\u6cd5\u542f\u52a8" })
    expect(actions.showFailure.mock.calls[1][0].detail).toContain("\u8bca\u65ad\u4fe1\u606f\u4fdd\u5b58\u5931\u8d25")
    expect(actions.showFailure.mock.calls[2][0].detail).toContain("\u8bca\u65ad\u4fe1\u606f\u5df2\u4fdd\u5b58")
    expect(JSON.stringify([diagnostics.record.mock.calls, actions.showFailure.mock.calls])).not.toMatch(/private|secret/)
  })

  it("reports save-dialog rejection without claiming an export succeeded", async () => {
    const { context, actions } = harness()
    actions.showFailure.mockResolvedValueOnce("save")
    actions.chooseExport.mockRejectedValueOnce(new Error("private path"))
    await reportStartupFailure(context, undefined, actions)

    expect(actions.showFailure.mock.calls[1][0].detail).toContain("Diagnostics could not be saved.")
    expect(actions.exportDiagnostics).not.toHaveBeenCalled()
    expect(actions.quit).toHaveBeenCalledOnce()
  })

  it.each([false, true])("uses English after a bounded Settings read and ignores late completion (rejected: %s)", async (rejected) => {
    vi.useFakeTimers()
    const { context, actions } = harness()
    const settings = deferred<typeof defaultSettings>()
    context.readSettings = () => settings.promise
    actions.showFailure.mockResolvedValueOnce("save")
    const reporting = reportStartupFailure(context, undefined, actions)
    await vi.advanceTimersByTimeAsync(1_001)
    await reporting

    expect(actions.showFailure.mock.calls[0][0].title).toBe("Rocker could not start")
    expect(actions.exportDiagnostics).toHaveBeenCalledWith("/private/export.json", undefined)
    expect(actions.warn).toHaveBeenCalledWith("settings-unavailable")
    if (rejected) settings.reject(new Error("private late error"))
    else settings.resolve({ ...defaultSettings, locale: "zh-CN" })
    await vi.runAllTicks()
    expect(actions.showFailure).toHaveBeenCalledTimes(2)
    expect(actions.quit).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([false, true])("continues to exit if diagnostics cannot close (timeout: %s)", async (timeout) => {
    vi.useFakeTimers()
    const { context, diagnostics, actions } = harness()
    const closing = deferred<undefined>()
    diagnostics.close.mockImplementation(() => timeout ? closing.promise : Promise.reject(new Error("private close error")))
    const reporting = reportStartupFailure(context, undefined, actions)
    await vi.advanceTimersByTimeAsync(1_001)
    await reporting
    expect(actions.warn).toHaveBeenCalledWith("diagnostics-close-failed")
    expect(actions.quit).toHaveBeenCalledOnce()
    if (timeout) closing.reject(new Error("private late close error"))
    await vi.runAllTicks()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not offer an unusable export before a diagnostics logger exists", async () => {
    const { actions } = harness()
    actions.showFailure.mockResolvedValueOnce("save")
    await reportStartupFailure({ phase: "data-directory" }, undefined, actions)
    expect(actions.showFailure.mock.calls[0][0].canExport).toBe(false)
    expect(actions.chooseExport).not.toHaveBeenCalled()
    expect(actions.quit).toHaveBeenCalledOnce()
  })

  it("contains failures of the native dialog and diagnostic observers", async () => {
    const { context, diagnostics, actions } = harness()
    diagnostics.record.mockImplementation(() => { throw new Error("private record error") })
    actions.warn.mockImplementation(() => { throw new Error("private warning error") })
    actions.showFailure.mockRejectedValue(new Error("private native dialog error"))
    await expect(reportStartupFailure(context, undefined, actions)).resolves.toBeUndefined()
    expect(diagnostics.close).toHaveBeenCalledOnce()
    expect(actions.quit).toHaveBeenCalledOnce()
  })

  it("does not inspect unknown exceptions through unsafe getters", async () => {
    const { context, actions } = harness()
    const error = { get code() { throw new Error("private getter error") } }
    await reportStartupFailure(context, error, actions)
    expect(actions.showFailure).toHaveBeenCalledOnce()
    expect(actions.quit).toHaveBeenCalledOnce()
  })
})
