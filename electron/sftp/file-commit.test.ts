import { EventEmitter } from "node:events"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SFTPWrapper } from "ssh2"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { commitDownload, commitUpload } from "./file-commit"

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

describe("upload commit", () => {
  it.each(["unsupported", "denied", "ignored-mode", "chmod-denied", "changed", "disconnected", "cancelled",
    "cleanup-denied", "lost-ack", "success"])(
    "protects the original and cleans only its own temporary file: %s", async mode => {
      const controller = new AbortController()
      const destination = "/data"
      const files = new Map([[destination, "original"]])
      let permissions = 0o644
      let temporary = ""
      type Done = (error?: Error) => void
      const publish = (from: string, to: string, done: Done) => {
        files.set(to, files.get(from)!)
        files.delete(from)
        done()
      }
      const channel = Object.assign(new EventEmitter(), {
        lstat(path: string, done: (error: null, value: object) => void) {
          done(null, { isFile: () => true, mode: path === destination ? 0o600 : permissions, size: files.get(path)!.length, mtime: 1 })
        },
        open(path: string, flags: string, _mode: number, done: (error: null, handle: Buffer) => void) {
          expect(flags).toBe("wx")
          expect(path).toMatch(/^\/\.rocker-.*-data\.part$/)
          temporary = path
          files.set(path, "")
          done(null, Buffer.from("handle"))
        },
        close: (_handle: Buffer, done: Done) => done(),
        chmod: (_path: string, value: number, done: Done) => {
          if (mode === "chmod-denied") return done(new Error("Permission denied"))
          if (mode !== "ignored-mode") permissions = value
          done()
        },
        ext_openssh_rename: vi.fn((from: string, to: string, done: Done) => {
          if (mode === "unsupported") throw new Error("Server does not support this extended request")
          if (mode === "denied") return done(new Error("Permission denied"))
          if (mode === "cleanup-denied") return done(new Error("Rename failed"))
          if (mode === "lost-ack") {
            publish(from, to, () => channel.emit("close"))
            return
          }
          if (mode === "disconnected") { channel.emit("close"); return }
          publish(from, to, done)
        }),
        rename: vi.fn((_from: string, _to: string, done: Done) => done(new Error("Target exists"))),
        unlink: vi.fn((path: string, done: Done) => {
          if (mode === "cleanup-denied") return done(Object.assign(new Error("Permission denied"), { code: 3 }))
          if (!files.has(path)) return done(Object.assign(new Error("Missing"), { code: 2 }))
          if (mode === "disconnected") return done(new Error("Channel closed"))
          files.delete(path)
          done()
        })
      })
      const cleanup = vi.fn(async (path: string) => { files.delete(path) })
      const result = commitUpload(channel as unknown as SFTPWrapper, destination, {
        signal: controller.signal, overwrite: true, size: 4, cleanupOnFreshChannel: cleanup,
        write: async path => {
          files.set(path, "data")
          if (mode === "changed") files.set(destination, "external edit")
          if (mode === "cancelled") controller.abort()
        }
      })
      if (mode === "success") await expect(result).resolves.toMatchObject({ mode: 0o600, size: 4 })
      else if (mode === "cleanup-denied") await expect(result).rejects.toThrow("Rename failed")
      else if (mode === "lost-ack") await expect(result).rejects.toThrow("channel closed")
      else await expect(result).rejects.toThrow()
      expect(channel.rename).toHaveBeenCalledTimes(mode === "unsupported" ? 1 : 0)
      if (["changed", "ignored-mode", "chmod-denied", "cancelled"].includes(mode)) expect(channel.ext_openssh_rename).not.toHaveBeenCalled()
      if (mode === "disconnected" || mode === "cancelled") expect(cleanup).toHaveBeenCalledExactlyOnceWith(temporary)
      else expect(cleanup).not.toHaveBeenCalled()
      for (const [path] of channel.unlink.mock.calls) expect(path).toBe(temporary)
      const expected = mode === "success" || mode === "lost-ack" ? "data" : mode === "changed" ? "external edit" : "original"
      expect(files.get(destination)).toBe(expected)
      expect([...files.keys()]).toEqual(mode === "cleanup-denied" ? [destination, temporary] : [destination])
    })
})
