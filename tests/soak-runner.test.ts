import { describe, expect, it } from "vitest"
import { parseSoakArgs } from "../scripts/run-soak.mjs"
import { createSoakMemoryTracker } from "../electron/ssh/terminal-soak"

function memory(rss: number): NodeJS.MemoryUsage {
  return { rss, heapTotal: 70, heapUsed: 60, external: 20, arrayBuffers: 10 }
}

function computeRssMedians(samples: { elapsedMs: number; rss: number }[], durationMs: number) {
  const tracker = createSoakMemoryTracker(durationMs)
  for (const sample of samples) tracker.record(sample.elapsedMs, memory(sample.rss))
  return tracker.summary().rssMedians
}

it("reports memory composition for exactly the same cycles as the RSS gate", () => {
  const tracker = createSoakMemoryTracker(1_800_000)
  tracker.record(299_999, memory(90))
  tracker.record(300_000, { ...memory(100), heapUsed: 40, external: 12 })
  tracker.record(599_999, { ...memory(120), heapUsed: 61, arrayBuffers: 6 })
  tracker.record(600_000, memory(999))
  tracker.record(1_499_999, memory(888))
  tracker.record(1_500_000, memory(140))
  tracker.record(1_800_000, memory(130))
  tracker.record(1_800_001, memory(777))
  expect(tracker.summary()).toEqual({
    rssMedians: { baseline: 110, final: 135 },
    cycleMemory: {
      initial: { samples: 1, medians: memory(90) },
      baseline: { samples: 2, medians: { ...memory(110), heapUsed: 50.5, external: 16, arrayBuffers: 8 } },
      final: { samples: 2, medians: memory(135) }
    }
  })
})

it("allows short diagnostic samples without manufacturing RSS gate readings", () => {
  const tracker = createSoakMemoryTracker(180_000)
  tracker.record(178_000, memory(120))
  tracker.record(180_001, memory(999))
  expect(tracker.summary()).toEqual({
    cycleMemory: { initial: { samples: 1, medians: memory(120) }, baseline: null, final: null },
    rssMedians: { baseline: null, final: null }
  })
})

it("uses only minutes 5–10 and the final five minutes, never substituting missing windows", () => {
  const samples = [
    { elapsedMs: 299_999, rss: 10 }, { elapsedMs: 300_000, rss: 100 },
    { elapsedMs: 599_999, rss: 120 }, { elapsedMs: 600_000, rss: 999 },
    { elapsedMs: 1_500_000, rss: 130 }
  ]
  expect(computeRssMedians(samples, 1_800_000)).toEqual({ baseline: 110, final: 130 })
  expect(computeRssMedians(samples.slice(3), 1_800_000)).toEqual({ baseline: null, final: 130 })
  expect(computeRssMedians(samples.slice(0, 3), 1_800_000)).toEqual({ baseline: 110, final: null })
})

it("does not let an overrun replace a missing final window or change its median", () => {
  const overrun = { elapsedMs: 1_800_001, rss: 900 }
  expect(computeRssMedians([overrun], 1_800_000).final).toBeNull()
  expect(computeRssMedians([{ elapsedMs: 1_800_000, rss: 125 }, overrun], 1_800_000).final).toBe(125)
})

describe("terminal soak runner arguments", () => {
  it("defaults to the planned thirty-minute duration", () => {
    expect(parseSoakArgs([])).toEqual({ durationMs: 1_800_000 })
  })

  it("accepts an explicit duration in either CLI form", () => {
    expect(parseSoakArgs(["--duration-ms=3000"])).toEqual({ durationMs: 3_000 })
    expect(parseSoakArgs(["--duration-ms", "3000"])).toEqual({ durationMs: 3_000 })
  })

  it("keeps isolated fixture diagnostics separate from release runs", () => {
    expect(parseSoakArgs(["--isolate-fixture", "--duration-ms=3000"])).toEqual({ durationMs: 3000, isolateFixture: true })
    expect(() => parseSoakArgs(["--isolate-fixture", "--release-gate"])).toThrow("Unknown soak option")
    expect(() => parseSoakArgs(["--release-gate", "--isolate-fixture"])).toThrow("Unknown soak option")
  })

  it.each([
    ["push", "refs/tags/v0.8.1-rc.7", 180_000],
    ["push", "refs/tags/v1.0.0-rc.12", 180_000],
    ["push", "refs/tags/v0.8.1", 1_800_000],
    ["workflow_dispatch", "refs/tags/v0.8.1-rc.7", 1_800_000],
    ["push", "refs/heads/v0.8.1-rc.7", 1_800_000],
    ["push", "refs/tags/v0.8.1-rc.7-extra", 1_800_000],
    ["push", "refs/tags/v0.8.1-beta.1", 1_800_000]
  ])("selects the release gate for %s %s", (event, ref, durationMs) => {
    expect(parseSoakArgs(["--release-gate"], { GITHUB_EVENT_NAME: event, GITHUB_REF: ref })).toEqual({ durationMs })
  })

  it("rejects unsafe or unknown options", () => {
    expect(() => parseSoakArgs(["--release-gate", "--duration-ms=1000"])).toThrow("Unknown soak option")
    expect(() => parseSoakArgs(["--duration-ms=999"])).toThrow("at least 1000ms")
    expect(() => parseSoakArgs(["--unknown"])).toThrow("Unknown soak option")
  })
})
