import { afterEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "../storage/settings-store"
import { loadWindowRenderer, type RendererLoadActions } from "./renderer-loader"

afterEach(() => vi.useRealTimers())

function harness() {
  return {
    webContentsId: 21,
    load: vi.fn<RendererLoadActions["load"]>(async () => undefined),
    isDestroyed: vi.fn(() => false), close: vi.fn(),
    readSettings: vi.fn<RendererLoadActions["readSettings"]>(async () => undefined),
    record: vi.fn(),
    showFailure: vi.fn<RendererLoadActions["showFailure"]>(async () => "close"),
    chooseExport: vi.fn<RendererLoadActions["chooseExport"]>(async () => "/private/export.json"),
    exportDiagnostics: vi.fn<RendererLoadActions["exportDiagnostics"]>(async () => undefined),
    warn: vi.fn()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

describe("window renderer loading", () => {
  it("leaves a successfully loaded workspace alone", async () => {
    const actions = harness()
    await loadWindowRenderer(actions)
    expect(actions.load).toHaveBeenCalledOnce()
    expect(actions.readSettings).not.toHaveBeenCalled()
    expect(actions.record).not.toHaveBeenCalled()
    expect(actions.showFailure).not.toHaveBeenCalled()
    expect(actions.close).not.toHaveBeenCalled()
  })

  it.each([false, true])("reports a safe failure and closes only this window (synchronous: %s)", async (synchronous) => {
    const actions = harness()
    const error = new Error("/private/index.html password=secret")
    actions.load.mockImplementationOnce(() => {
      if (synchronous) throw error
      return Promise.reject(error)
    })
    await loadWindowRenderer(actions)
    expect(actions.record).toHaveBeenCalledWith({ category: "window", action: "renderer-load-failed", reason: "unavailable", details: { webContentsId: 21 } })
    expect(JSON.stringify([actions.record.mock.calls, actions.showFailure.mock.calls])).not.toMatch(/private|secret/)
    expect(actions.close).toHaveBeenCalledOnce()
  })

  it("reloads only on request and allows repeated failures before success", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(new Error("second"))
    actions.showFailure.mockResolvedValue("reload")
    await loadWindowRenderer(actions)
    expect(actions.load).toHaveBeenCalledTimes(3)
    expect(actions.record).toHaveBeenCalledTimes(2)
    expect(actions.showFailure).toHaveBeenCalledTimes(2)
    expect(actions.close).not.toHaveBeenCalled()
  })

  it("keeps cancelled, failed, and successful exports distinct before reloading", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.readSettings.mockResolvedValue({ ...defaultSettings, locale: "zh-CN" })
    actions.showFailure.mockResolvedValueOnce("save").mockResolvedValueOnce("save").mockResolvedValueOnce("save").mockResolvedValueOnce("reload")
    actions.chooseExport.mockResolvedValueOnce(undefined)
    actions.exportDiagnostics.mockRejectedValueOnce(new Error("/private/export.json password=secret"))
    await loadWindowRenderer(actions)
    const presentations = actions.showFailure.mock.calls.map(([value]) => value)
    expect(presentations[0].title).toBe("\u5de5\u4f5c\u533a\u52a0\u8f7d\u5931\u8d25")
    expect(presentations[1].detail).toBe(presentations[0].detail)
    expect(presentations[2].detail).toContain("\u8bca\u65ad\u4fe1\u606f\u4fdd\u5b58\u5931\u8d25")
    expect(presentations[3].detail).toContain("\u8bca\u65ad\u4fe1\u606f\u5df2\u4fdd\u5b58")
    expect(actions.exportDiagnostics).toHaveBeenCalledTimes(2)
    expect(JSON.stringify([actions.record.mock.calls, presentations])).not.toMatch(/private|secret/)
    expect(actions.close).not.toHaveBeenCalled()
  })

  it("reports save-dialog rejection and permits closing afterwards", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.showFailure.mockResolvedValueOnce("save")
    actions.chooseExport.mockRejectedValueOnce(new Error("private failure"))
    await loadWindowRenderer(actions)
    expect(actions.showFailure.mock.calls[1][0].detail).toContain("Diagnostics could not be saved.")
    expect(actions.exportDiagnostics).not.toHaveBeenCalled()
    expect(actions.close).toHaveBeenCalledOnce()
  })

  it.each([false, true])("bounds language reads and ignores late completion (rejected: %s)", async (rejected) => {
    vi.useFakeTimers()
    const actions = harness()
    const reading = deferred<typeof defaultSettings>()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.readSettings.mockReturnValueOnce(reading.promise)
    actions.showFailure.mockResolvedValueOnce("save")
    const loading = loadWindowRenderer(actions)
    await vi.advanceTimersByTimeAsync(1_001)
    await loading
    expect(actions.showFailure.mock.calls[0][0].title).toBe("Workspace could not load")
    expect(actions.exportDiagnostics).toHaveBeenCalledWith("/private/export.json", undefined)
    expect(actions.warn).toHaveBeenCalledWith("settings-unavailable")
    if (rejected) reading.reject(new Error("private late read"))
    else reading.resolve({ ...defaultSettings, locale: "zh-CN" })
    await vi.runAllTicks()
    expect(actions.showFailure).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not load or report after the window was destroyed", async () => {
    const actions = harness()
    actions.isDestroyed.mockReturnValue(true)
    await loadWindowRenderer(actions)
    expect(actions.load).not.toHaveBeenCalled()
    expect(actions.showFailure).not.toHaveBeenCalled()
  })

  it("ignores a late load rejection from a destroyed window", async () => {
    const actions = harness()
    const pending = deferred<void>()
    actions.load.mockReturnValueOnce(pending.promise)
    const loading = loadWindowRenderer(actions)
    actions.isDestroyed.mockReturnValue(true)
    pending.reject(new Error("private late load"))
    await loading
    expect(actions.record).not.toHaveBeenCalled()
    expect(actions.showFailure).not.toHaveBeenCalled()
  })

  it("does not present a failure after the window closes during its Settings read", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.readSettings.mockImplementationOnce(async () => {
      actions.isDestroyed.mockReturnValue(true)
      return defaultSettings
    })
    await loadWindowRenderer(actions)
    expect(actions.showFailure).not.toHaveBeenCalled()
    expect(actions.close).not.toHaveBeenCalled()
  })

  it.each(["reload", "save", "close"] as const)("ignores late dialog choice %s after destruction", async (choice) => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.showFailure.mockImplementationOnce(async () => { actions.isDestroyed.mockReturnValue(true); return choice })
    await loadWindowRenderer(actions)
    expect(actions.load).toHaveBeenCalledOnce()
    expect(actions.chooseExport).not.toHaveBeenCalled()
    expect(actions.close).not.toHaveBeenCalled()
  })

  it("does not start an export after a closed window's save dialog returns", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.showFailure.mockResolvedValueOnce("save")
    actions.chooseExport.mockImplementationOnce(async () => { actions.isDestroyed.mockReturnValue(true); return "/private/export.json" })
    await loadWindowRenderer(actions)
    expect(actions.exportDiagnostics).not.toHaveBeenCalled()
    expect(actions.showFailure).toHaveBeenCalledOnce()
  })

  it.each([false, true])("does not reopen a closed window after an export settles (rejected: %s)", async (rejected) => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.showFailure.mockResolvedValueOnce("save")
    actions.exportDiagnostics.mockImplementationOnce(async () => {
      actions.isDestroyed.mockReturnValue(true)
      if (rejected) throw new Error("private late export")
    })
    await loadWindowRenderer(actions)
    expect(actions.showFailure).toHaveBeenCalledOnce()
    expect(actions.close).not.toHaveBeenCalled()
    expect(actions.record).toHaveBeenCalledTimes(1)
  })

  it("ignores intentional ERR_ABORTED navigation without prompting or retrying", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(Object.assign(new Error("aborted"), { code: "ERR_ABORTED" }))
    await loadWindowRenderer(actions)
    expect(actions.record).not.toHaveBeenCalled()
    expect(actions.showFailure).not.toHaveBeenCalled()
    expect(actions.load).toHaveBeenCalledOnce()
  })

  it("contains diagnostic and dialog observer failures", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce({ get code() { throw new Error("private getter") } })
    actions.record.mockImplementation(() => { throw new Error("private record") })
    actions.warn.mockImplementation(() => { throw new Error("private warning") })
    actions.showFailure.mockRejectedValueOnce(new Error("private dialog"))
    await expect(loadWindowRenderer(actions)).resolves.toBeUndefined()
    expect(actions.showFailure).toHaveBeenCalledOnce()
    expect(actions.close).not.toHaveBeenCalled()
  })

  it("reports a failed close without bypassing the native close path", async () => {
    const actions = harness()
    actions.load.mockRejectedValueOnce(new Error("load"))
    actions.close.mockImplementationOnce(() => { throw new Error("private close") })
    await expect(loadWindowRenderer(actions)).resolves.toBeUndefined()
    expect(actions.warn).toHaveBeenCalledWith("close-failed")
  })
})
