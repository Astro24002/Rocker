import { expect, it, vi } from "vitest"
import { copyTimestamp, suggestCopyName } from "./remote-copy"

it("preserves extensions and dotted directories and avoids nested copy suffixes", async () => {
  const unused = async () => false
  expect(await suggestCopyName("project.v1", true, unused)).toBe("project.v1_copy")
  expect(await suggestCopyName(".env", false, unused)).toBe(".env_copy")
  expect(await suggestCopyName("file_copy.txt", false, async n => n === "file_copy.txt")).toBe("file_copy_2.txt")
  expect(await suggestCopyName("build.zip", false, unused)).toBe("build_copy.zip")
})

it("uses the local time down to seconds when the numbered range is full and never reuses an occupied name", async () => {
  const date = new Date(2026, 11, 28, 10, 5, 2)
  expect(copyTimestamp(date)).toBe("261228100502")
  vi.useFakeTimers({ now: date })
  try {
    expect(await suggestCopyName("a.txt", false, async n => n.includes("_copy"))).toBe("a_v261228100502.txt")
    await expect(suggestCopyName("a.txt", false, async () => true)).rejects.toThrow("No copy name")
  } finally {
    vi.useRealTimers()
  }
})
