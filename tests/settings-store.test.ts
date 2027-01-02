import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { SettingsStore } from "../electron/storage/settings-store"

const temporaryPaths: string[] = []

afterEach(async () => Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

describe("desktop settings", () => {
  it("provides defaults and persists bounded updates", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const store = new SettingsStore(join(directory, "settings.json"))
    expect((await store.get()).locale).toBe("en")
    await store.update({ locale: "zh-CN", sidebarWidth: 999 })
    expect(await store.get()).toMatchObject({ locale: "zh-CN", sidebarWidth: 320 })
  })

  it("preserves v0.9.0 terminal preferences across a restart and an unrelated settings write", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const path = join(directory, "settings.json")
    const terminal = { copyOnSelect: false, detectHostOs: false, keepaliveSeconds: 0, terminalType: "vt100" } as const
    await new SettingsStore(path).update(terminal)

    const reopened = new SettingsStore(path)
    expect(await reopened.get()).toMatchObject(terminal)
    await reopened.update({ sidebarFontSize: 12 })
    expect(await new SettingsStore(path).get()).toMatchObject({ ...terminal, sidebarFontSize: 12 })
  })

  it("serializes concurrent updates without losing fields", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const store = new SettingsStore(join(directory, "settings.json"))

    await Promise.all([
      store.update({ terminalFont: "Consolas" }),
      store.update({ connectionTimeout: 30 }),
      store.update({ autoReconnect: false }),
      store.update({ bindAddress: "::1" })
    ])

    expect(await store.get()).toMatchObject({
      terminalFont: "Consolas",
      connectionTimeout: 30,
      autoReconnect: false,
      bindAddress: "::1"
    })
  })
})
