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
  expect(result.finalRssGrowthRatio).toBeNull()
}, 20000)
