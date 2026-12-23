import { expect, it } from "vitest"
import { runTerminalSoak } from "./terminal-soak"
import { createSoakFixture } from "./test-fixtures/soak-fixture"

it("waits for the isolated server to exit and does not reuse its last snapshot", async () => {
  const fixture = await createSoakFixture(true)
  const closed = await fixture.close()
  expect(Object.values(closed.resources).every(count => count === 0)).toBe(true)
  await expect(fixture.snapshot()).rejects.toThrow("disconnected")
}, 15000)

it("isolates the fixture RSS while exercising the same recovery and cleanup cycle", async () => {
  const result = await runTerminalSoak({ durationMs: 1000, isolateFixture: true })
  expect(result.mode).toBe("isolated-diagnostic")
  expect(result.failures).toBe(0)
  expect(result.reconnects).toBe(result.iterations)
  expect(result.iterations).toBeGreaterThanOrEqual(2)
  expect(result.finalResourcesAtBaseline).toBe(true)
  expect(result.finalMemory.rss).toBeGreaterThan(0)
  expect(result.finalResults.temporary).toBe(result.iterations)
  expect(result.fixture?.pid).not.toBe(process.pid)
  expect(result.fixture?.memory.rss).toBeGreaterThan(0)
  expect(result.fixture?.rssMedians).toEqual({ baseline: null, final: null })
  expect(result.cycleMemory).toMatchObject({ baseline: null, final: null })
  expect(result.fixture?.cycleMemory).toMatchObject({ baseline: null, final: null })
  expect(result.finalRssGrowthRatio).toBeNull()
}, 20000)

it("uses the same cycle windows but separate memory for the isolated server", async () => {
  // Three real recovery cycles with a synthetic clock; this is not a duration test.
  const times = [0, 100, 200, 300_000, 300_500, 1_499_999, 1_500_000, 1_800_000]
  const readings = [90, 100, 125]
  const result = await runTerminalSoak({
    isolateFixture: true, durationMs: 1_800_000,
    now: () => times.shift() ?? 1_800_000,
    rss: () => readings.shift() ?? 999
  })
  expect(result.iterations).toBe(3)
  expect(result.failures).toBe(0)
  expect(result.rssMedians).toEqual({ baseline: 100, final: 125 })
  expect(result.finalRssGrowthRatio).toBe(1.25)
  for (const name of ["initial", "baseline", "final"] as const) {
    expect(result.cycleMemory[name]?.samples).toBe(1)
    expect(result.fixture?.cycleMemory[name]?.samples).toBe(1)
    expect(result.fixture?.cycleMemory[name]?.medians.rss).toBeGreaterThan(999)
  }
  expect(result.fixture?.rssMedians.final).toBe(result.fixture?.cycleMemory.final?.medians.rss)
}, 30000)
