import { expect, it } from "vitest"
import { isDownloadName } from "./download-name"

it("rejects ambiguous automatic Windows download names instead of trimming them", () => {
  for (const name of ["item ", "item.", ".. ", "a\\b", "item:part", "NUL.txt", "com1", "LPT².txt", "aux .log", "a\tb"]) {
    expect(isDownloadName(name, "win32"), name).toBe(false)
    expect(isDownloadName(name, "linux"), name).toBe(true)
  }
  for (const name of [" leading", "a b.txt", "COM10.log", ".config", "计划.md"]) {
    expect(isDownloadName(name, "win32"), name).toBe(true)
  }
})

it("requires one nonempty path component on all targets", () => {
  for (const name of ["", ".", "..", "a/b", "a\u0000b"]) {
    expect(isDownloadName(name, "linux")).toBe(false)
    expect(isDownloadName(name, "win32")).toBe(false)
  }
})
