import { afterEach, expect, it, vi } from "vitest"
import { releaseResources } from "./release-resources"

afterEach(() => vi.useRealTimers())

it("releases later resources in order even when a service and the diagnostic callback fail", async () => {
  const calls: string[] = []
  const report = vi.fn(() => { throw new Error("diagnostic failure") })
  await releaseResources([
    { name: "ports", release: async () => { calls.push("ports"); throw new Error("secret") } },
    { name: "sftp", release: async () => { calls.push("sftp") } },
    { name: "connections", release: async () => { calls.push("connections") } }
  ], report)
  expect(calls).toEqual(["ports", "sftp", "connections"])
  expect(report).toHaveBeenCalledWith("ports", "failed")
})

it("reports a shared deadline and still attempts later resources in order", async () => {
  vi.useFakeTimers()
  const calls: string[] = []
  let rejectLate!: (error: Error) => void
  const report = vi.fn()
  const result = releaseResources([
    { name: "ports", release: () => { calls.push("ports"); return new Promise<void>((_resolve, reject) => { rejectLate = reject }) } },
    { name: "sftp", release: async () => { calls.push("sftp") } },
    { name: "forwarding", release: () => { calls.push("forwarding"); return new Promise<void>(() => undefined) } },
    { name: "connections", release: async () => { calls.push("connections") } }
  ], report, { timeoutMs: 5_000 })

  await vi.advanceTimersByTimeAsync(4_999)
  expect(calls).toEqual(["ports"])
  await vi.advanceTimersByTimeAsync(10)
  expect(await result).toEqual({ failures: [
    { name: "ports", reason: "timeout" },
    { name: "forwarding", reason: "timeout" }
  ] })
  expect(calls).toEqual(["ports", "sftp", "forwarding", "connections"])
  expect(report).toHaveBeenCalledWith("ports", "timeout")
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
