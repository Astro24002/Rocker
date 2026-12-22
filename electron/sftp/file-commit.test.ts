import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { commitDownload } from "./file-commit"

describe("download commit", () => {
  it.each(["short", "cancel", "failed", "raced", "replaced", "success", "empty"])("protects the destination on %s", async mode => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-file-commit-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const destination = join(directory, "data")
    const controller = new AbortController()
    if (mode !== "raced") await writeFile(destination, "original")
    const commit = commitDownload(destination, {
      signal: controller.signal, overwrite: mode !== "raced", size: mode === "empty" ? 0 : 4,
      write: async path => {
        expect(path).not.toEqual(destination)
        await writeFile(path, mode === "short" ? "xx" : mode === "empty" ? "" : "data")
        if (mode === "cancel") controller.abort()
        if (mode === "failed") throw new Error("connection lost")
        if (mode === "raced" || mode === "replaced") await writeFile(destination, "another writer")
      }
    })
    if (mode === "success" || mode === "empty") await commit
    else await expect(commit).rejects.toThrow()
    const expected = mode === "raced" || mode === "replaced" ? "another writer" :
      mode === "success" ? "data" : mode === "empty" ? "" : "original"
    expect(await readFile(destination, "utf8")).toBe(expected)
    expect(await readdir(directory)).toEqual(["data"])
  })
})
