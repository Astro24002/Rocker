import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { defaultSettings, normalizeSettings, SettingsStore } from "./settings-store"

const temporaryPaths: string[] = []

afterEach(async () => Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

describe("SettingsStore", () => {
  it.each([[10, 12], [12, 12], [14.7, 15], [18, 18], [24, 18], [NaN, 13]])(
    'normalizes legacy terminal size %s to %i without changing other preferences', (terminalFontSize, expected) => {
      expect(normalizeSettings({ ...defaultSettings, terminalFontSize })).toEqual({ ...defaultSettings, terminalFontSize: expected })
    })

  it('defaults only new or empty preferences to bundled JetBrains Mono', () => {
    expect(defaultSettings.terminalFont).toBe('Rocker JetBrains Mono')
    for (const terminalFont of [undefined, '  ']) {
      expect(normalizeSettings({ ...defaultSettings, terminalFont })?.terminalFont).toBe(defaultSettings.terminalFont)
    }
    for (const terminalFont of ['Consolas', 'Cascadia Mono', 'Rocker Cascadia Mono', 'monospace']) {
      expect(normalizeSettings({ ...defaultSettings, terminalFont })?.terminalFont).toBe(terminalFont)
    }
    const normalized = normalizeSettings({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1"
    })

    expect(normalized?.terminalFont).toBe("JetBrains Mono")
    expect(normalized?.sidebarFontSize).toBe(14)
    expect(normalizeSettings({ ...normalized, sidebarFontSize: 12 })).toMatchObject({ sidebarFontSize: 12, terminalFontSize: 13 })
    expect(normalizeSettings({ ...normalized, sidebarFontSize: 16 })?.sidebarFontSize).toBe(14)
  })

  it.each([
    [58, 58],
    [119, 58],
    [120, 180],
    [179, 180],
    [180, 180],
    [320, 320],
    [321, 320]
  ])("normalizes legacy sidebar width %s to %s", (sidebarWidth, expected) => {
    const normalized = normalizeSettings({
      locale: "en",
      sidebarWidth,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1"
    })

    expect(normalized?.sidebarWidth).toBe(expected)
  })

  it.each([1000, 5000, 10000, 25000, 50000] as const)("keeps approved scrollback value %s", (scrollback) => {
    const normalized = normalizeSettings({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1",
      scrollback
    })

    expect(normalized?.scrollback).toBe(scrollback)
  })

  it.each([
    ["unknown", "unknown"],
    ["non-integer", 1000.5],
    ["out-of-range", 999]
  ])("normalizes %s scrollback to the approved default", (_label, scrollback) => {
    const normalized = normalizeSettings({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1",
      scrollback
    })

    expect(normalized?.scrollback).toBe(defaultSettings.scrollback)
  })

  it.each(["block", "underline", "bar"] as const)("keeps approved cursor style %s", (cursorStyle) => {
    const normalized = normalizeSettings({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1",
      cursorStyle
    })

    expect(normalized?.cursorStyle).toBe(cursorStyle)
  })

  it("normalizes invalid cursor and bell preferences to safe defaults", () => {
    const normalized = normalizeSettings({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1",
      cursorStyle: "beam",
      cursorBlink: "yes",
      terminalBell: 1
    })

    expect(normalized).toMatchObject({ cursorStyle: "bar", cursorBlink: true, terminalBell: false })
  })

  it.each([true, false, undefined])('preserves explicit legacy values without disabling paste safety (%s)', confirmMultilinePaste => {
    const saved = normalizeSettings({ ...defaultSettings, confirmMultilinePaste, cursorBlink:false, terminalBell:true,
      keepaliveSeconds:0, terminalType:'vt100', brightBold:false, detectHostOs:false, copyOnSelect:false })
    expect(saved).toMatchObject({cursorBlink:false, terminalBell:true, keepaliveSeconds:0, terminalType:'vt100',
      brightBold:false, detectHostOs:false, copyOnSelect:false, confirmMultilinePaste:confirmMultilinePaste ?? true})
    expect(normalizeSettings(saved)).toEqual(saved)
  })

  it('rejects malformed terminal fields independently', () => {
    expect(normalizeSettings({...defaultSettings, keepaliveSeconds:-1, terminalType:'bad', keywordColors:['red'],
      brightBold:'no', copyOnSelect:0, detectHostOs:0, highlightKeywords:false})).toMatchObject({keepaliveSeconds:15,
      terminalType:'xterm-256color', keywordColors:defaultSettings.keywordColors, brightBold:true, copyOnSelect:true,
      detectHostOs:true, highlightKeywords:false})
  })

  it("materializes optional appearance defaults when reading a legacy snapshot", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const settingsPath = join(directory, "settings.json")
    await writeFile(settingsPath, JSON.stringify({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1"
    }), "utf8")

    const result = await new SettingsStore(settingsPath).loadWithStatus()

    expect(result).toMatchObject({
      status: "ok",
      value: {
        globalThemeId: "forest",
        hostThemeOverrides: {},
        hostSort: "name-asc",
        hostFavoritesOnly: false,
        connectionsTab: "history",
        scrollback: 10000,
        cursorStyle: "bar",
        cursorBlink: true,
        terminalBell: false
      }
    })
  })

  it("keeps only known Theme and workspace preference values", () => {
    const normalized = normalizeSettings({
      locale: "zh-CN",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      bindAddress: "127.0.0.1",
      globalThemeId: "dracula",
      hostThemeOverrides: { "host-a": "paper", bad: "invalid" },
      hostSort: "recent",
      hostFavoritesOnly: true,
      connectionsTab: "trust"
    })

    expect(normalized?.hostThemeOverrides).toEqual({})
    expect(normalized).toMatchObject({
      globalThemeId: "forest",
      hostSort: "recent",
      hostFavoritesOnly: true,
      connectionsTab: "trust"
    })
  })

  it.each(['paper', 'dracula'])('retires %s without changing explicit Forest, fonts or highlights', async theme => {
    const directory = await mkdtemp(join(tmpdir(), 'rocker-themes-'))
    temporaryPaths.push(directory)
    const path = join(directory, 'settings.json')
    const store = new SettingsStore(path)
    const original = {...await store.get(), globalThemeId:theme, hostThemeOverrides:{a:theme,b:'forest'}, terminalFont:'Source Code Pro'}
    await writeFile(path, JSON.stringify(original))
    const expected = {...original, globalThemeId:'forest',hostThemeOverrides:{b:'forest'}}
    expect(await store.get()).toEqual(expected)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(original)
    await store.update({sidebarWidth:250})
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({...expected,sidebarWidth:250})
  })

  it("reports corrupt top-level settings as a defaulted load", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const settingsPath = join(directory, "settings.json")
    await writeFile(settingsPath, JSON.stringify({ locale: "en" }), "utf8")

    const result = await new SettingsStore(settingsPath).loadWithStatus()

    expect(result).toEqual({
      status: "defaulted",
      value: expect.objectContaining({ locale: "en" }),
      reason: "corrupt"
    })
  })

  it("serializes concurrent partial updates without losing either setting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const store = new SettingsStore(join(directory, "settings.json"))

    await Promise.all([
      store.update({ terminalFontSize: 14 }),
      store.update({ sidebarWidth: 280 })
    ])

    expect(await store.get()).toMatchObject({ terminalFontSize: 14, sidebarWidth: 280 })
  })

  it("drops the obsolete scan interval while normalizing a legacy document", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-settings-"))
    temporaryPaths.push(directory)
    const settingsPath = join(directory, "settings.json")
    await writeFile(settingsPath, JSON.stringify({
      locale: "en",
      sidebarWidth: 220,
      terminalFont: "JetBrains Mono",
      terminalFontSize: 13,
      connectionTimeout: 15,
      autoReconnect: true,
      portScanInterval: 15,
      bindAddress: "127.0.0.1"
    }), "utf8")

    const store = new SettingsStore(settingsPath)
    const settings = await store.get()

    expect(settings).not.toHaveProperty("portScanInterval")
    await store.update({})
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).not.toHaveProperty("portScanInterval")
  })
})
