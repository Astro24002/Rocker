import { EventEmitter } from "node:events"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { SFTPWrapper } from "ssh2"
import { expect, it, vi } from "vitest"
import { commitDownload } from "./file-commit"
import { verifyCopy } from "./integrity"
import { TransferQueue } from "./transfer-queue"

it("rejects equal-length corruption before replacing a download", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "rocker-digest-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "file")
  await writeFile(path, "original")
  const signal = new AbortController().signal
  const close = vi.fn((_h, done) => done())
  const sftp = Object.assign(new EventEmitter(), {
    close,
    lstat: vi.fn((_path, done) => done(null, { size: 4, isFile: () => true })),
    open: vi.fn((_path, _flags, done) => done(null, Buffer.from("handle"))),
    read: vi.fn((_handle, buffer: Buffer, _off, _len, _pos, done) => done(null, buffer.write("good")))
  }) as unknown as SFTPWrapper
  await expect(commitDownload(path, { overwrite: true, signal, size: 4, write: async temp => {
    await writeFile(temp, "oops")
    await verifyCopy(sftp, temp, "/file", 4, signal)
  } })).rejects.toThrow("SHA-256")
  expect(close).toHaveBeenCalledOnce()
  expect(await readFile(path, "utf8")).toBe("original")
  expect(await readdir(dir)).toEqual(["file"])
})

it("aborts a stalled verification read, removes listeners and discards the staging file", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "rocker-digest-stop-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "file")
  await writeFile(path, "original")
  const controller = new AbortController()
  const channel = Object.assign(new EventEmitter(), {
    destroy: vi.fn(),
    lstat: vi.fn((_path, done) => done(null, { size: 4, isFile: () => true })),
    open: vi.fn((_path, _flags, done) => done(null, Buffer.from("handle"))),
    read: vi.fn(() => controller.abort())
  })
  await expect(commitDownload(path, { overwrite: true, signal: controller.signal, size: 4, write: async temp => {
    await writeFile(temp, "test")
    await verifyCopy(channel as unknown as SFTPWrapper, temp, "/file", 4, controller.signal)
  } })).rejects.toThrow("cancelled")
  expect(channel.destroy).toHaveBeenCalledOnce()
  expect(channel.eventNames()).toEqual([])
  expect(await readFile(path, "utf8")).toBe("original")
  expect(await readdir(dir)).toEqual(["file"])
})

it("limits concurrent transfers, removes cancelled jobs and releases a failed slot", async () => {
  const queue = new TransferQueue(1)
  const active = new AbortController()
  const pending = new AbortController()
  let reject!: (error: Error) => void
  const first = queue.run(active.signal, () => new Promise((_, fail) => { reject = fail }))
  const skipped = vi.fn()
  const second = queue.run(pending.signal, skipped)
  const last = vi.fn()
  const third = queue.run(active.signal, last)
  pending.abort()
  await second
  expect(last).not.toHaveBeenCalled()
  reject(new Error("disk full"))
  await expect(first).rejects.toThrow("disk full")
  await third
  expect(skipped).not.toHaveBeenCalled()
  expect(last).toHaveBeenCalledOnce()
})
