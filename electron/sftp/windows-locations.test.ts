import { expect, it } from "vitest"
import { windowsLocations } from "./windows-locations"

it("reads relocated Windows folders and only uses actual, distinct drive roots", async () => {
  const result = await windowsLocations(key => {
    if (key === "videos") throw new Error("Unavailable")
    return key === "downloads" ? "\\\\server\\share\\Inbox" : `F:\\${key}`
  }, async () => ["F:\\系统", "p:\\", "P:\\", "Z:relative", "noise"])
  expect(result.locations?.map(item => item.kind)).toEqual(["desktop", "downloads", "documents", "pictures", "music", "drive", "drive"])
  expect(result.locations?.[1].path).toBe("\\\\server\\share\\Inbox")
  expect(result.locations?.slice(-2)).toEqual([{ kind: "drive", path: "F:\\", label: "系统" }, { kind: "drive", path: "P:\\" }])
  expect(result.drivesUnavailable).toBe(false)
})

it("retains known folders if drive enumeration fails", async () => {
  const result = await windowsLocations(key => `E:\\${key}`, async () => { throw new Error("Blocked") })
  expect(result.locations).toHaveLength(6)
  expect(result.drivesUnavailable).toBe(true)
  expect(result.path).toBe("")
})
