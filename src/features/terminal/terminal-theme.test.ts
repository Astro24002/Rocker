import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it } from "vitest"
import { readRockerTerminalTheme, ROCKER_TERMINAL_TOKEN_NAMES } from "./terminal-theme"

describe("Rocker terminal theme", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("style")
  })

  it("reads Forest and host overrides from the shipped palette on the same terminal", () => {
    const style = document.createElement("style")
    style.textContent = readFileSync("src/styles/tokens.css", "utf8")
    const surface = document.createElement("div")
    document.head.append(style)
    document.body.append(surface)
    const theme = (id: string) => {
      surface.dataset.theme = id
      return readRockerTerminalTheme(surface)
    }
    try {
      const forest = theme("forest")
      expect(forest).toMatchObject({
        background: "#1f1f1f", foreground: "#64bd86", selectionBackground: "#204d32",
        green: "#59b97f", blue: "#71a8d8", red: "#ef9196", magenta: "#c995db", brightBlack: "#a1acb3"
      })
      expect(theme("paper")).toMatchObject({ background: "#f9fbf9", foreground: "#1d2c23" })
      expect(theme("dracula")).toMatchObject({ background: "#282a36", foreground: "#f8f8f2" })
      expect(theme("forest")).toEqual(forest)
    } finally {
      surface.remove()
      style.remove()
    }
  })

  it("maps every terminal token to the xterm theme contract", () => {
    for (const [index, token] of ROCKER_TERMINAL_TOKEN_NAMES.entries()) {
      document.documentElement.style.setProperty(token, "value-" + index)
    }

    expect(readRockerTerminalTheme()).toEqual({
      background: "value-0",
      foreground: "value-1",
      cursor: "value-2",
      selectionBackground: "value-3",
      black: "value-4",
      red: "value-5",
      green: "value-6",
      yellow: "value-7",
      blue: "value-8",
      magenta: "value-9",
      cyan: "value-10",
      white: "value-11",
      brightBlack: "value-12",
      brightRed: "value-13",
      brightGreen: "value-14",
      brightYellow: "value-15",
      brightBlue: "value-16",
      brightMagenta: "value-17",
      brightCyan: "value-18",
      brightWhite: "value-19"
    })
  })

  it("fails with the missing token name instead of inventing a fallback color", () => {
    for (const token of ROCKER_TERMINAL_TOKEN_NAMES.slice(0, -1)) {
      document.documentElement.style.setProperty(token, "#ffffff")
    }

    expect(() => readRockerTerminalTheme()).toThrow("--terminal-bright-white")
  })
})
