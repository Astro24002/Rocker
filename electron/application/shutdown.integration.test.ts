import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { JsonStore } from "../storage/json-store"
import { ForwardingProfileStore } from "../storage/forwarding-profile-store"
import { WorkspaceSnapshotStore } from "../storage/workspace-store"
import { DiagnosticLogger } from "../diagnostics/diagnostic-logger"
import { finishShutdown } from "./shutdown"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it("reports a real diagnostic persistence failure after releasing the other shutdown resources", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rocker-shutdown-diagnostics-"))
  try {
    const logDirectory = join(directory, "logs")
    await writeFile(logDirectory, "file")
    const logger = new DiagnosticLogger(logDirectory)
    logger.record({ category: "system", action: "shutdown-started" })
    const releaseWindows = vi.fn(async () => undefined)
    const flushHistory = vi.fn(async () => undefined)
    const report = vi.fn()
    const result = await finishShutdown({
      flushWorkspace: async () => undefined,
      discardSessions: async () => undefined,
      flushForwardingProfiles: async () => undefined,
      releaseWindows,
      flushHistory,
      closeDiagnostics: () => logger.close()
    }, report)

    expect(result).toEqual({ failures: [{ name: "diagnostics-close", reason: "failed" }] })
    expect(report).toHaveBeenCalledWith("diagnostics-close", "failed")
    expect(JSON.stringify(report.mock.calls)).not.toContain(directory)
    expect(releaseWindows).toHaveBeenCalledOnce()
    expect(flushHistory).toHaveBeenCalledOnce()
    expect(logger.snapshot()).toMatchObject([{ category: "system", action: "shutdown-started" }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it("keeps a delayed workspace write ahead of session discard in the real storage queue", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rocker-shutdown-"))
  const filePath = join(directory, "workspace.json")
  let finishWrite!: () => void
  let writeStarted!: () => void
  const started = new Promise<void>((resolve) => { writeStarted = resolve })
  const gate = new Promise<void>((resolve) => { finishWrite = resolve })
  let discard: Promise<void> | undefined
  try {
    const store = new WorkspaceSnapshotStore(filePath)
    await store.load()
    store.saveWindow({
      workspaceId: "11111111-1111-4111-8111-111111111111",
      maximized: false,
      sessions: [{ sessionId: "22222222-2222-4222-8222-222222222222", hostId: "host-a", label: "G11", cols: 80, rows: 24 }]
    })
    const originalWrite = JsonStore.prototype.write
    vi.spyOn(JsonStore.prototype, "write").mockImplementationOnce(async function (this: JsonStore<unknown>, value: unknown) {
      writeStarted()
      await gate
      return originalWrite.call(this, value)
    })
    vi.useFakeTimers()
    const pending = finishShutdown({
      flushWorkspace: () => store.flush(),
      discardSessions: () => { discard = store.discardSessionRecords(); return discard },
      flushForwardingProfiles: async () => undefined,
      releaseWindows: async () => undefined,
      flushHistory: async () => undefined,
      closeDiagnostics: async () => undefined
    }, () => undefined)
    await started
    await vi.advanceTimersByTimeAsync(5_010)
    const result = await pending
    expect(result.failures).toEqual([
      { name: "workspace-flush", reason: "timeout" },
      { name: "workspace-discard-sessions", reason: "timeout" }
    ])
    expect(discard).toBeDefined()
    vi.useRealTimers()
    finishWrite()
    await discard
    const saved: unknown = JSON.parse(await readFile(filePath, "utf8"))
    expect(saved).toEqual({ version: 1, windows: [{ workspaceId: "11111111-1111-4111-8111-111111111111", maximized: false, sessions: [] }] })
  } finally {
    vi.useRealTimers()
    finishWrite()
    await discard?.catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)

it("waits for a pending forwarding profile save during shutdown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rocker-shutdown-profiles-"))
  const filePath = join(directory, "forwarding.json")
  const store = new ForwardingProfileStore(filePath)
  let finish!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  const saveStarted = new Promise<void>((resolve) => { started = resolve })
  const originalUpdate = JsonStore.prototype.update
  vi.spyOn(JsonStore.prototype, "update").mockImplementationOnce(async function (this: JsonStore<unknown>, mutation) {
    started()
    await gate
    return originalUpdate.call(this, mutation)
  })
  const saving = store.save({
    id: "profile-a", hostId: "host-a", name: "Dashboard", localAddress: "127.0.0.1", localPort: 8080,
    remoteAddress: "127.0.0.1", remotePort: 3000, autoStart: false, createdAt: "2026-11-04", updatedAt: "2026-11-04"
  })
  await saveStarted
  let finished = false
  const shutdown = finishShutdown({
    flushWorkspace: async () => undefined,
    discardSessions: async () => undefined,
    flushForwardingProfiles: () => store.flush(),
    releaseWindows: async () => undefined,
    flushHistory: async () => undefined,
    closeDiagnostics: async () => undefined
  }, () => undefined).then((result) => { finished = true; return result })
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finished).toBe(false)
    finish()
    expect((await shutdown).failures).toEqual([])
    await saving
    expect(await new ForwardingProfileStore(filePath).list()).toMatchObject([{ id: "profile-a", localPort: 8080 }])
  } finally {
    finish()
    await Promise.allSettled([saving, shutdown])
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)
