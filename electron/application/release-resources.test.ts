import { afterEach, expect, it, vi } from "vitest"
import { releaseResources } from "./release-resources"

afterEach(() => vi.useRealTimers())

it("releases later resources in order even when a service and the diagnostic callback fail", async () => {
  const calls: string[] = []
  const report = vi.fn(() => { throw new Error("diagnostic failure") })
  await releaseResources([
    { name: "workbench", release: async () => { calls.push("workbench"); throw new Error("secret") } },
    { name: "sftp", release: async () => { calls.push("sftp") } },
    { name: "connections", release: async () => { calls.push("connections") } }
  ], report)
  expect(calls).toEqual(["workbench", "sftp", "connections"])
  expect(report).toHaveBeenCalledWith("workbench", "failed")
})

it("reports a shared deadline and still attempts later resources in order", async () => {
  vi.useFakeTimers()
  const calls: string[] = []
  let rejectLate!: (error: Error) => void
  const report = vi.fn()
  const result = releaseResources([
    { name: "workbench", release: () => { calls.push("workbench"); return new Promise<void>((_resolve, reject) => { rejectLate = reject }) } },
    { name: "sftp", release: async () => { calls.push("sftp") } },
    { name: "forwarding", release: () => { calls.push("forwarding"); return new Promise<void>(() => undefined) } },
    { name: "connections", release: async () => { calls.push("connections") } }
  ], report, { timeoutMs: 5_000 })

  await vi.advanceTimersByTimeAsync(4_999)
  expect(calls).toEqual(["workbench"])
  await vi.advanceTimersByTimeAsync(10)
  expect(await result).toEqual({ failures: [
    { name: "workbench", reason: "timeout" },
    { name: "forwarding", reason: "timeout" }
  ] })
  expect(calls).toEqual(["workbench", "sftp", "forwarding", "connections"])
  expect(report).toHaveBeenCalledWith("workbench", "timeout")
  expect(report).toHaveBeenCalledWith("forwarding", "timeout")
  rejectLate(new Error("late failure containing secret"))
  await vi.runAllTicks()
})

it("keeps synchronous failures and diagnostic exceptions from blocking cleanup", async () => {
  const later = vi.fn(async () => undefined)
  const result = await releaseResources([
    { name: "sftp", release: () => { throw new Error("secret") } },
    { name: "connections", release: later }
  ], () => { throw new Error("diagnostic failure") })
  expect(result).toEqual({ failures: [{ name: "sftp", reason: "failed" }] })
  expect(later).toHaveBeenCalledOnce()
})
