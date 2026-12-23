import { describe, expect, it } from "vitest"
import { runTerminalSoak } from "./terminal-soak"

const soak = process.env.ROCKER_SOAK === "1" ? describe : describe.skip
const durationMs = Number(process.env.ROCKER_SOAK_DURATION_MS ?? 1_800_000)
const isolateFixture = process.env.ROCKER_SOAK_ISOLATE_FIXTURE === "1"

soak("terminal reliability soak", () => {
  it("returns to the exact resource baseline after repeated recovery cycles", async () => {
    const summary = await runTerminalSoak({
      durationMs,
      isolateFixture,
      onProgress: progress => process.stdout.write(`ROCKER_SOAK_PROGRESS=${JSON.stringify(progress)}\n`)
    })

    const prefix = isolateFixture ? "ROCKER_SOAK_DIAGNOSTIC" : "ROCKER_SOAK_SUMMARY"
    process.stdout.write(`${prefix}=${JSON.stringify(summary)}\n`)
    expect(summary.mode).toBe(isolateFixture ? "isolated-diagnostic" : "shared")

    expect(summary.failures).toBe(0)
    expect(summary.iterations).toBeGreaterThanOrEqual(2)
    expect(summary.reconnects).toBeGreaterThanOrEqual(1)
    expect(summary.finalResourcesAtBaseline).toBe(true)
    expect(summary.finalResults.saved).toBe(0)
    expect(summary.finalResults.temporary).toBeLessThanOrEqual(64)
    if (durationMs >= 1_800_000) expect(summary.finalRssGrowthRatio).not.toBeNull()
    if (summary.finalRssGrowthRatio !== null) expect(summary.finalRssGrowthRatio).toBeLessThanOrEqual(1.25)
  }, durationMs + 180_000)
})
