import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DiagnosticLogger } from "./diagnostic-logger"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, rename: vi.fn(actual.rename), mkdir: vi.fn(actual.mkdir) }
})

const directories: string[] = []

afterEach(async () => {
  vi.resetAllMocks()
  vi.useRealTimers()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function createDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "rocker-diagnostic-logger-"))
  directories.push(directory)
  return directory
}

function event(action: string): Parameters<DiagnosticLogger["record"]>[0] {
  return { category: "session", action, sessionId: "session-1", state: "connected" }
}

describe("DiagnosticLogger", () => {
  it("appends sanitized events with timestamps from the injected clock", async () => {
    const directory = await createDirectory()
    const clock = vi.fn(() => new Date("2026-08-28T12:00:00.000Z"))
    const logger = new DiagnosticLogger({ directory, clock })

    logger.record({
      ...event("connected"),
      details: { retryable: true, password: "secret" } as Record<string, string | number | boolean>
    })
    await logger.flush()

    expect(logger.snapshot()).toEqual([{
      at: "2026-08-28T12:00:00.000Z",
      category: "session",
      action: "connected",
      state: "connected",
      sessionId: "session-1",
      details: { retryable: true }
    }])
    expect(await readFile(join(directory, "diagnostics.jsonl"), "utf8")).toBe(
      `${JSON.stringify(logger.snapshot()[0])}\n`
    )
    expect(clock).toHaveBeenCalled()
  })

  it("keeps only the newest bounded ring entries on disk", async () => {
    const directory = await createDirectory()
    const logger = new DiagnosticLogger({ directory, clock: () => new Date("2026-08-28T12:00:00.000Z") })

    for (let index = 0; index < 505; index += 1) logger.record(event(`event-${index}`))
    await logger.flush()

    const lines = (await readFile(join(directory, "diagnostics.jsonl"), "utf8")).trimEnd().split("\n")
    expect(lines).toHaveLength(500)
    expect(JSON.parse(lines[0]).action).toBe("event-5")
    expect(JSON.parse(lines.at(-1) as string).action).toBe("event-504")
    expect(logger.snapshot()).toHaveLength(500)
  })

  it("reloads complete lines after restart and ignores a partial final line", async () => {
    const directory = await createDirectory()
    const clock = () => new Date("2026-08-28T12:00:00.000Z")
    const first = new DiagnosticLogger({ directory, clock })
    first.record(event("first"))
    await first.close()

    await appendFile(join(directory, "diagnostics.jsonl"), '{"at":"partial"')
    const restarted = new DiagnosticLogger({ directory, clock })

    expect(restarted.snapshot().map((item) => item.action)).toEqual(["first"])
  })

  it("flushes pending events and close is idempotent", async () => {
    const directory = await createDirectory()
    const logger = new DiagnosticLogger({ directory, clock: () => new Date("2026-08-28T12:00:00.000Z") })

    logger.record(event("before-close"))
    await logger.close()
    await logger.close()
    logger.record(event("after-close"))

    expect((await readFile(join(directory, "diagnostics.jsonl"), "utf8")).match(/\n/g)).toHaveLength(1)
    expect(logger.snapshot().map((item) => item.action)).toEqual(["before-close"])
  })

  it("keeps lifecycle flush fail-open but reports a final close failure", async () => {
    const parent = await createDirectory()
    const directory = join(parent, "not-a-directory")
    await writeFile(directory, "file")
    const logger = new DiagnosticLogger({ directory, clock: () => new Date("2026-08-28T12:00:00.000Z") })

    logger.record(event("connected"))

    await expect(logger.flush()).resolves.toBeUndefined()
    await expect(logger.close()).rejects.toThrow(/^Diagnostics could not be saved\.$/)
    await expect(logger.close()).rejects.toThrow(/^Diagnostics could not be saved\.$/)
    expect(logger.snapshot().map((item) => item.action)).toEqual(["connected"])
  })

  it("retries pending events after the log directory becomes writable without a new event", async () => {
    const parent = await createDirectory()
    const directory = join(parent, "logs")
    await writeFile(directory, "file")
    const logger = new DiagnosticLogger(directory)
    logger.record(event("connected"))
    await logger.flush()

    await rm(directory)
    await mkdir(directory)
    await logger.flush()

    const restarted = new DiagnosticLogger(directory)
    expect(restarted.snapshot().map((item) => item.action)).toEqual(["connected"])
    await logger.close()
  })

  it("makes a final close attempt for events that failed to flush earlier", async () => {
    const parent = await createDirectory()
    const directory = join(parent, "logs")
    await writeFile(directory, "file")
    const logger = new DiagnosticLogger(directory)
    logger.record(event("before-exit"))
    await logger.flush()

    await rm(directory)
    await logger.close()

    expect(new DiagnosticLogger(directory).snapshot().map((item) => item.action)).toEqual(["before-exit"])
  })

  it("preserves the previous log after a temporary-file failure and retries the bounded latest events", async () => {
    const directory = await createDirectory()
    const logger = new DiagnosticLogger({ directory, maxEvents: 2 })
    logger.record(event("saved"))
    await logger.flush()
    const saved = await readFile(join(directory, "diagnostics.jsonl"), "utf8")
    const temporaryPath = join(directory, "diagnostics.jsonl.tmp")
    await mkdir(temporaryPath)
    logger.record(event("pending-one"))
    logger.record(event("pending-two"))
    await logger.flush()
    expect(await readFile(join(directory, "diagnostics.jsonl"), "utf8")).toBe(saved)

    await rm(temporaryPath, { recursive: true })
    await logger.flush()

    expect(new DiagnosticLogger(directory).snapshot().map((item) => item.action)).toEqual(["pending-one", "pending-two"])
    await logger.close()
  })

  it("serializes concurrent flush and close while retaining events recorded during a write", async () => {
    const directory = await createDirectory()
    const logger = new DiagnosticLogger(directory)
    let finishWrite!: () => void
    let markStarted!: () => void
    let finishLatestWrite!: () => void
    let markLatestStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    const gate = new Promise<void>((resolve) => { finishWrite = resolve })
    const latestStarted = new Promise<void>((resolve) => { markLatestStarted = resolve })
    const latestGate = new Promise<void>((resolve) => { finishLatestWrite = resolve })
    const originalRename = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename
    vi.mocked(fs.rename).mockImplementationOnce(async (...args) => {
      markStarted()
      await gate
      return originalRename(...args)
    }).mockImplementationOnce(async (...args) => {
      markLatestStarted()
      await latestGate
      return originalRename(...args)
    })
    logger.record(event("first"))
    const first = logger.flush()
    await started
    logger.record(event("during-write"))
    let closeFinished = false
    const second = logger.flush()
    const closing = logger.close().then(() => { closeFinished = true })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(closeFinished).toBe(false)
      finishWrite()
      await latestStarted
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(closeFinished).toBe(false)
      expect(new DiagnosticLogger(directory).snapshot().map((item) => item.action)).toEqual(["first"])
      finishLatestWrite()
      await Promise.all([first, second, closing])

      expect(new DiagnosticLogger(directory).snapshot().map((item) => item.action)).toEqual(["first", "during-write"])
      expect(fs.rename).toHaveBeenCalledTimes(2)
    } finally {
      finishWrite()
      finishLatestWrite()
      await Promise.allSettled([first, second, closing])
    }
  })

  it("retries the latest bounded snapshot after an earlier write fails during a new event", async () => {
    const directory = await createDirectory()
    const logger = new DiagnosticLogger({ directory, maxEvents: 2 })
    let failWrite!: () => void
    let markStarted!: () => void
    const gate = new Promise<void>((resolve) => { failWrite = resolve })
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    vi.mocked(fs.rename).mockImplementationOnce(async () => {
      markStarted()
      await gate
      throw new Error("private failure /home/user/diagnostics.jsonl")
    })
    logger.record(event("old"))
    const first = logger.flush()
    await started
    logger.record(event("newer"))
    logger.record(event("latest"))
    const closing = logger.close()
    try {
      failWrite()
      await Promise.all([first, closing])
      expect(new DiagnosticLogger(directory).snapshot().map((item) => item.action)).toEqual(["newer", "latest"])
    } finally {
      failWrite()
      await Promise.allSettled([first, closing])
    }
  })

  it("does not repeatedly retry a failed automatic flush until requested", async () => {
    const parent = await createDirectory()
    const directory = join(parent, "logs")
    await writeFile(directory, "file")
    const logger = new DiagnosticLogger(directory)
    const create = vi.mocked(fs.mkdir).mockClear()
    vi.useFakeTimers()
    logger.record(event("pending"))
    await vi.advanceTimersByTimeAsync(100)
    await logger.flush()
    expect(create).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(create).toHaveBeenCalledTimes(2)
    await rm(directory)
    await logger.close()
    expect(new DiagnosticLogger(directory).snapshot().map((item) => item.action)).toEqual(["pending"])
  })

  it("does not reject connection or session lifecycle work when writes fail", async () => {
    const parent = await createDirectory()
    const directory = join(parent, "not-a-directory")
    await writeFile(directory, "file")
    const logger = new DiagnosticLogger({ directory, clock: () => new Date("2026-08-28T12:00:00.000Z") })

    const connectionOperation = recordAndComplete(logger, "connection", "ready")
    const sessionOperation = recordAndComplete(logger, "session", "connected")

    await expect(Promise.all([connectionOperation, sessionOperation])).resolves.toEqual(["ready", "connected"])
  })
})

async function recordAndComplete(logger: DiagnosticLogger, category: "connection" | "session", action: string): Promise<string> {
  logger.record({ category, action })
  await logger.flush()
  return action
}
