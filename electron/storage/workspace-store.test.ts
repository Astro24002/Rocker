import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { JsonStore } from "./json-store"
import { WorkspaceSnapshotStore } from "./workspace-store"
import type { StoredWorkspaceWindow } from "./types"

const workspaceId = "11111111-1111-4111-8111-111111111111"
const sessionId = "22222222-2222-4222-8222-222222222222"
const secondSessionId = "33333333-3333-4333-8333-333333333333"
const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("WorkspaceSnapshotStore", () => {
  it("retries an unsaved workspace after a transient write failure", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    await store.load()
    store.saveWindow({ workspaceId, maximized: false, sessions: [] })
    vi.spyOn(JsonStore.prototype, "write").mockRejectedValueOnce(new Error("temporary failure"))

    await expect(store.flush()).rejects.toThrow("temporary failure")
    await expect(store.flush()).resolves.toBeUndefined()
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, windows: [{ workspaceId, maximized: false, sessions: [] }] })
  })

  it("preserves a newer queued workspace write when an older write fails", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    await store.load()
    let rejectFirst!: (error: Error) => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    const write = vi.spyOn(JsonStore.prototype, "write").mockImplementationOnce(() => {
      started()
      return new Promise<void>((_resolve, reject) => { rejectFirst = reject })
    })
    store.saveWindow({ workspaceId, maximized: false, sessions: [] })
    const first = store.flush()
    const firstResult = first.then(() => undefined, (error: unknown) => error)
    await firstStarted
    store.saveWindow({ workspaceId, maximized: true, sessions: [] })
    const second = store.flush()
    rejectFirst(new Error("older write failed"))

    expect(await firstResult).toMatchObject({ message: "older write failed" })
    await second
    await store.flush()
    expect(write).toHaveBeenCalledTimes(2)
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, windows: [{ workspaceId, maximized: true, sessions: [] }] })
  })

  it("persists only normalized workspace metadata", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath)

    store.saveWindow({
      workspaceId,
      bounds: { x: 10, y: 20, width: 1440, height: 900 },
      maximized: false,
      activeSessionId: sessionId,
      sessions: [{
        sessionId,
        hostId: "host-a",
        label: "G11",
        cols: 120,
        rows: 40,
        output: "must not persist",
        connectionId: "runtime-only",
        channelGeneration: 4,
        password: "must not persist"
      }, {
        sessionId: secondSessionId,
        hostId: "host-b",
        label: "G12",
        cols: 100,
        rows: 30
      }],
      layout: {
        kind: "split",
        direction: "horizontal",
        ratio: 0.05,
        first: { kind: "leaf", sessionId },
        second: { kind: "leaf", sessionId: secondSessionId }
      },
      credentials: { password: "must not persist" }
    } as unknown as StoredWorkspaceWindow)
    await store.flush()

    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      version: 1,
      windows: [{
        workspaceId,
        bounds: { x: 10, y: 20, width: 1440, height: 900 },
        maximized: false,
        activeSessionId: sessionId,
        sessions: [
          { sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 },
          { sessionId: secondSessionId, hostId: "host-b", label: "G12", cols: 100, rows: 30 }
        ],
        layout: {
          kind: "split",
          direction: "horizontal",
          ratio: 0.2,
          first: { kind: "leaf", sessionId },
          second: { kind: "leaf", sessionId: secondSessionId }
        }
      }]
    })
  })

  it("keeps SFTP and PF workspace metadata without treating it as a terminal", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath)
    store.saveWindow({
      workspaceId,
      maximized: false,
      activeSessionId: secondSessionId,
      sessions: [
        { sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 },
        { sessionId: secondSessionId, hostId: "host-a", label: "G11 files", kind: "sftp", path: "/srv" },
        { sessionId: "44444444-4444-4444-8444-444444444444", hostId: "host-a", label: "Web", kind: "pf", profileId: "profile-a", applicationProtocol: "https" },
        { sessionId: "55555555-5555-4555-8555-555555555555", hostId: "host-a", label: "G11", kind: "pf" }
      ]
    })
    await store.flush()

    expect((await store.load()).windows[0].sessions).toEqual([
      { sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 },
      { sessionId: secondSessionId, hostId: "host-a", label: "G11 files", kind: "sftp", path: "/srv" },
      { sessionId: "44444444-4444-4444-8444-444444444444", hostId: "host-a", label: "Web", kind: "pf", profileId: "profile-a", applicationProtocol: "https" },
      { sessionId: "55555555-5555-4555-8555-555555555555", hostId: "host-a", label: "G11", kind: "pf" }
    ])
  })

  it("drops an invalid layout leaf without blocking startup", async () => {
    const filePath = await temporaryFilePath()
    await writeFile(filePath, JSON.stringify({
      version: 1,
      windows: [{
        workspaceId,
        maximized: false,
        sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }],
        layout: { kind: "leaf", sessionId: "missing-session" }
      }]
    }), "utf8")

    expect((await new WorkspaceSnapshotStore(filePath).load()).windows).toEqual([])
  })

  it("keeps valid windows when another persisted entry is malformed", async () => {
    const filePath = await temporaryFilePath()
    const validWindow: StoredWorkspaceWindow = {
      workspaceId,
      maximized: false,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }],
      layout: { kind: "leaf", sessionId }
    }
    await writeFile(filePath, JSON.stringify({
      version: 1,
      windows: [validWindow, { workspaceId: "not-a-uuid", maximized: false, sessions: [] }]
    }), "utf8")

    expect((await new WorkspaceSnapshotStore(filePath).load()).windows).toEqual([validWindow])
  })

  it("starts with an empty document when the persisted JSON is unreadable", async () => {
    const filePath = await temporaryFilePath()
    await writeFile(filePath, "{not json", "utf8")

    expect(await new WorkspaceSnapshotStore(filePath).load()).toEqual({ version: 1, windows: [] })
  })

  it("reports a malformed top-level document as defaulted while preserving the value shape", async () => {
    const filePath = await temporaryFilePath()
    await writeFile(filePath, JSON.stringify({ version: 2, windows: [] }), "utf8")

    expect(await new WorkspaceSnapshotStore(filePath).loadWithStatus()).toEqual({
      status: "defaulted",
      value: { version: 1, windows: [] },
      reason: "corrupt"
    })
  })

  it("reloads a repaired backup after a cached defaulted result", async () => {
    const filePath = await temporaryFilePath()
    await writeFile(filePath, "{not json", "utf8")
    const store = new WorkspaceSnapshotStore(filePath)
    const cached = await store.loadWithStatus()
    expect(cached).toMatchObject({ status: "defaulted", reason: "corrupt" })

    const repaired: StoredWorkspaceWindow = {
      workspaceId,
      maximized: false,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }]
    }
    await writeFile(`${filePath}.bak`, JSON.stringify({ version: 1, windows: [repaired] }), "utf8")

    expect(await store.loadWithStatus({ reload: true })).toEqual({
      status: "recovered",
      value: { version: 1, windows: [repaired] },
      source: "backup"
    })
  })

  it("keeps a cached defaulted notice when reload does not consume health", async () => {
    const filePath = await temporaryFilePath()
    await writeFile(filePath, "{not json", "utf8")
    const store = new WorkspaceSnapshotStore(filePath)
    expect(await store.loadWithStatus()).toMatchObject({ status: "defaulted", reason: "corrupt" })

    await writeFile(filePath, JSON.stringify({ version: 1, windows: [] }), "utf8")

    expect(await store.loadWithStatus({ reload: true })).toEqual({
      status: "defaulted",
      value: { version: 1, windows: [] },
      reason: "corrupt"
    })
    expect(await store.loadWithStatus()).toEqual({
      status: "defaulted",
      value: { version: 1, windows: [] },
      reason: "corrupt"
    })
  })

  it("consumes a still-corrupt defaulted notice across both reload reads", async () => {
    const filePath = await temporaryFilePath()
    await writeFile(filePath, "{not json", "utf8")
    const store = new WorkspaceSnapshotStore(filePath)
    expect(await store.loadWithStatus()).toMatchObject({ status: "defaulted", reason: "corrupt" })

    expect(await store.loadWithStatus({ reload: true, consumeHealth: true })).toEqual({
      status: "defaulted",
      value: { version: 1, windows: [] },
      reason: "corrupt"
    })
    expect(await store.loadWithStatus()).toEqual({
      status: "ok",
      value: { version: 1, windows: [] }
    })
  })

  it("preserves and writes pending changes when a blocked primary is repaired", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    const original: StoredWorkspaceWindow = {
      workspaceId,
      maximized: false,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }]
    }
    store.saveWindow(original)
    await store.flush()

    await rm(filePath, { recursive: true, force: true })
    await mkdir(filePath)
    store.saveWindow({
      ...original,
      workspaceId: secondSessionId
    })
    await expect(store.flush()).rejects.toThrow()

    await rm(filePath, { recursive: true, force: true })
    await writeFile(filePath, JSON.stringify({ version: 1, windows: [original] }), "utf8")

    expect(await store.loadWithStatus({ reload: true })).toEqual({
      status: "ok",
      value: { version: 1, windows: [original, { ...original, workspaceId: secondSessionId }] }
    })
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, windows: [original, { ...original, workspaceId: secondSessionId }] })
  })

  it("blocks recovery without overwriting externally changed workspace data", async () => {
    const filePath = await temporaryFilePath()
    const report = vi.fn()
    const store = new WorkspaceSnapshotStore(filePath, 60_000, report)
    const original: StoredWorkspaceWindow = { workspaceId, maximized: false, sessions: [] }
    const pending: StoredWorkspaceWindow = { workspaceId: secondSessionId, maximized: true, sessions: [] }
    store.saveWindow(original)
    await store.flush()
    await rm(filePath, { recursive: true, force: true })
    await mkdir(filePath)
    store.saveWindow(pending)
    await expect(store.flush()).rejects.toThrow()
    await rm(filePath, { recursive: true, force: true })
    const external = { version: 1, windows: [{ ...original, maximized: true }] }
    await writeFile(filePath, JSON.stringify(external), "utf8")

    expect(await store.loadWithStatus({ reload: true })).toMatchObject({ status: "blocked", issue: { store: "workspace", reason: "conflict" } })
    expect(await store.loadWithStatus({ reload: true })).toMatchObject({ status: "blocked", issue: { reason: "conflict" } })
    const conflicts = report.mock.calls.filter(([event]) => event.reason === "conflict")
    expect(conflicts).toEqual([[{ store: "workspace", action: "recovery-failed", reason: "conflict", phase: "reload-conflict" }]])
    await expect(store.flush()).rejects.toThrow()
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual(external)

    await writeFile(filePath, JSON.stringify({ version: 1, windows: [original] }), "utf8")
    expect(await store.loadWithStatus({ reload: true })).toMatchObject({ status: "ok", value: { windows: [original, pending] } })
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, windows: [original, pending] })
  })

  it("serializes simultaneous reloads while a pending workspace write is being recovered", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    await store.load()
    const pending: StoredWorkspaceWindow = { workspaceId, maximized: true, sessions: [] }
    const originalWrite = JsonStore.prototype.write
    let finish!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const writeStarted = new Promise<void>((resolve) => { started = resolve })
    vi.spyOn(JsonStore.prototype, "write")
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockImplementationOnce(async function (this: JsonStore<unknown>, value: unknown) {
        started()
        await gate
        await originalWrite.call(this, value)
      })
    store.saveWindow(pending)
    await expect(store.flush()).rejects.toThrow("temporary failure")
    const first = store.loadWithStatus({ reload: true })
    let secondFinished = false
    const second = store.loadWithStatus({ reload: true }).then((result) => { secondFinished = true; return result })
    await writeStarted
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(secondFinished).toBe(false)
    } finally {
      finish()
      await Promise.allSettled([first, second])
    }
    const results = await Promise.all([first, second])
    expect(results).toEqual([
      { status: "defaulted", reason: "missing", value: { version: 1, windows: [pending] } },
      { status: "ok", value: { version: 1, windows: [pending] } }
    ])
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, windows: [pending] })
  })

  it("keeps pending changes blocked if the recovery write also fails", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    await store.load()
    const pending: StoredWorkspaceWindow = { workspaceId, maximized: false, sessions: [] }
    store.saveWindow(pending)
    vi.spyOn(JsonStore.prototype, "write")
      .mockRejectedValueOnce(new Error("initial failure"))
      .mockRejectedValueOnce(new Error("recovery failure"))
    await expect(store.flush()).rejects.toThrow("initial failure")
    expect(await store.loadWithStatus({ reload: true })).toMatchObject({ status: "blocked", issue: { store: "workspace" } })
    expect(await store.loadWithStatus({ reload: true })).toMatchObject({ value: { windows: [pending] } })
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, windows: [pending] })
  })

  it("does not replace a newer saved workspace with a stale reload result", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    const original: StoredWorkspaceWindow = { workspaceId, maximized: false, sessions: [] }
    const updated = { ...original, maximized: true }
    store.saveWindow(original)
    await store.flush()
    let finish!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const readStarted = new Promise<void>((resolve) => { started = resolve })
    const originalLoad = JsonStore.prototype.load
    vi.spyOn(JsonStore.prototype, "load").mockImplementationOnce(async function (this: JsonStore<unknown>, options) {
      const result = await originalLoad.call(this, options)
      started()
      await gate
      return result
    })
    const reloading = store.loadWithStatus({ reload: true })
    await readStarted
    try {
      store.saveWindow(updated)
      await store.flush()
    } finally {
      finish()
    }
    expect(await reloading).toMatchObject({ status: "ok", value: { windows: [updated] } })
    expect(await store.load()).toMatchObject({ windows: [updated] })
  })

  it("preserves a backup recovery notice when a stale reload must be repeated", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath, 60_000)
    const original: StoredWorkspaceWindow = { workspaceId, maximized: false, sessions: [] }
    const updated = { ...original, maximized: true }
    store.saveWindow(original)
    await store.flush()
    await writeFile(filePath, "{corrupt", "utf8")
    let finish!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const readStarted = new Promise<void>((resolve) => { started = resolve })
    const originalLoad = JsonStore.prototype.load
    vi.spyOn(JsonStore.prototype, "load").mockImplementationOnce(async function (this: JsonStore<unknown>, options) {
      const result = await originalLoad.call(this, options)
      started()
      await gate
      return result
    })
    const reloading = store.loadWithStatus({ reload: true, consumeHealth: true })
    await readStarted
    try {
      store.saveWindow(updated)
      await store.flush()
    } finally {
      finish()
    }
    expect(await reloading).toMatchObject({ status: "recovered", source: "backup", value: { windows: [updated] } })
    expect(await store.loadWithStatus()).toMatchObject({ status: "ok", value: { windows: [updated] } })
  })

  it("flushes pending saves and removes one workspace without disturbing another", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath)
    const secondWorkspaceId = "33333333-3333-4333-8333-333333333333"
    store.saveWindow({
      workspaceId,
      maximized: false,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }]
    })
    store.saveWindow({
      workspaceId: secondWorkspaceId,
      maximized: true,
      sessions: []
    })
    await store.flush()

    store.removeWindow(workspaceId)
    await store.flush()

    expect((await store.load()).windows).toEqual([{
      workspaceId: secondWorkspaceId,
      maximized: true,
      sessions: []
    }])
  })

  it("discards session records while preserving window placement metadata", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath)
    store.saveWindow({
      workspaceId,
      bounds: { x: 10, y: 20, width: 1440, height: 900 },
      maximized: true,
      activeSessionId: sessionId,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }],
      layout: { kind: "leaf", sessionId }
    })
    await store.flush()

    await store.discardSessionRecords()

    expect(await store.load()).toEqual({
      version: 1,
      windows: [{
        workspaceId,
        bounds: { x: 10, y: 20, width: 1440, height: 900 },
        maximized: true,
        sessions: []
      }]
    })
  })

  it("updates persisted native bounds without receiving a new renderer workspace", async () => {
    const filePath = await temporaryFilePath()
    const store = new WorkspaceSnapshotStore(filePath)
    store.saveWindow({
      workspaceId,
      bounds: { x: 10, y: 20, width: 1200, height: 800 },
      maximized: false,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }]
    })
    await store.flush()

    store.updateWindowBounds(workspaceId, {
      bounds: { x: 42, y: 56, width: 1520, height: 940 },
      maximized: true
    })
    await store.flush()

    expect((await store.load()).windows).toEqual([{
      workspaceId,
      bounds: { x: 42, y: 56, width: 1520, height: 940 },
      maximized: true,
      sessions: [{ sessionId, hostId: "host-a", label: "G11", cols: 120, rows: 40 }]
    }])
  })
})

async function temporaryFilePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "rocker-workspace-store-"))
  temporaryDirectories.push(directory)
  return join(directory, "workspace.json")
}
