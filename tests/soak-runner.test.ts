import { describe, expect, it } from "vitest"
import { parseSoakArgs } from "../scripts/run-soak.mjs"

describe("terminal soak runner arguments", () => {
  it("defaults to the planned thirty-minute duration", () => {
    expect(parseSoakArgs([])).toEqual({ durationMs: 1_800_000 })
  })

  it("accepts an explicit duration in either CLI form", () => {
    expect(parseSoakArgs(["--duration-ms=3000"])).toEqual({ durationMs: 3_000 })
    expect(parseSoakArgs(["--duration-ms", "3000"])).toEqual({ durationMs: 3_000 })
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
