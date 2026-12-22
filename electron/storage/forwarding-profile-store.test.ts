import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { JsonStore } from "./json-store"
import { ForwardingProfileStore, normalizeForwardingDocument, normalizeForwardingProfile } from "./forwarding-profile-store"
import type { ForwardingProfile } from "./types"

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const profileA: ForwardingProfile = {
  id: "profile-a",
  hostId: "host-a",
  name: "Dashboard",
  description: "Local dashboard",
  localAddress: "127.0.0.1",
  localPort: 3000,
  remoteAddress: "127.0.0.1",
  remotePort: 3000,
  autoStart: false,
  createdAt: "2026-09-15T00:00:00.000Z",
  updatedAt: "2026-09-15T00:00:00.000Z"
}

const profileB: ForwardingProfile = {
  ...profileA,
  id: "profile-b",
  hostId: "host-b",
  name: "API",
  localPort: 8080,
  remotePort: 8080
}

describe("forwarding profile normalization", () => {
  it("normalizes valid fields and rejects malformed profiles", () => {
    expect(normalizeForwardingProfile({ ...profileA, description: "  Local dashboard  " })).toEqual({
      ...profileA,
      description: "Local dashboard"
    })
    expect(normalizeForwardingProfile({ ...profileA, localPort: 0 })).toBeUndefined()
    expect(normalizeForwardingProfile({ ...profileA, localAddress: "192.168.1.1" })).toBeUndefined()
    expect(normalizeForwardingProfile({ ...profileA, name: "" })).toBeUndefined()
  })

  it("keeps valid records while dropping malformed records", () => {
    expect(normalizeForwardingDocument({
      version: 1,
      profiles: [profileA, { hostId: "", localPort: 0 }]
    })).toEqual({ version: 1, profiles: [profileA] })
  })
})

describe("ForwardingProfileStore", () => {
  it("records activation separately from edits, tolerating missing or malformed activity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-forwarding-profiles-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "forwarding.json")
    const store = new ForwardingProfileStore(path)
    await store.save(profileA)
    expect(normalizeForwardingProfile({ ...profileA, lastForwardedAt: "invalid" })).toEqual(profileA)
    const at = "2026-12-21T12:00:00.000Z"
    await store.recordForwarded(profileA.id, profileB.hostId, at)
    expect(await store.get(profileA.id)).toEqual(profileA)
    await store.recordForwarded(profileA.id, profileA.hostId, at)
    expect(await new ForwardingProfileStore(path).list()).toEqual([{ ...profileA, lastForwardedAt: at }])
    await store.remove(profileA.id)
    await store.recordForwarded(profileA.id, profileA.hostId, at)
    expect(await store.list()).toEqual([])
  })

  it("waits for a pending profile save before flush completes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-forwarding-profiles-"))
    temporaryDirectories.push(directory)
    const filePath = join(directory, "forwarding-profiles.json")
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
    const saving = store.save(profileA)
    await saveStarted
    let flushed = false
    const flushing = store.flush().then(() => { flushed = true })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(flushed).toBe(false)
    } finally {
      finish()
      await Promise.all([saving, flushing])
    }
    expect(await new ForwardingProfileStore(filePath).list()).toEqual([profileA])
  })

  it("reports an in-flight profile save failure when flushing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-forwarding-profiles-"))
    temporaryDirectories.push(directory)
    const store = new ForwardingProfileStore(join(directory, "forwarding-profiles.json"))
    let rejectSave!: (error: Error) => void
    vi.spyOn(JsonStore.prototype, "update").mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject }))
    const saving = store.save(profileA)
    const saveFailure = expect(saving).rejects.toThrow("save failed")
    const flushing = store.flush()
    const flushFailure = expect(flushing).rejects.toThrow("Forwarding profile writes failed")
    rejectSave(new Error("save failed"))
    await Promise.all([saveFailure, flushFailure])
  })

  it("filters by Host and persists replacement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-forwarding-profiles-"))
    temporaryDirectories.push(directory)
    const filePath = join(directory, "forwarding-profiles.json")
    const store = new ForwardingProfileStore(filePath)

    await store.save(profileA)
    await store.save(profileB)

    await expect(store.list("host-a")).resolves.toEqual([profileA])
    await store.replace([profileB])
    await store.flush()
    await expect(new ForwardingProfileStore(filePath).list()).resolves.toEqual([profileB])
  })

  it("loads a document and exposes an idempotent remove", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-forwarding-profiles-load-"))
    temporaryDirectories.push(directory)
    const filePath = join(directory, "forwarding-profiles.json")
    await writeFile(filePath, JSON.stringify({ version: 1, profiles: [profileA] }), "utf8")
    const store = new ForwardingProfileStore(filePath)

    await expect(store.get("profile-a")).resolves.toEqual(profileA)
    await store.remove("profile-a")
    await store.remove("profile-a")
    await store.flush()
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({ version: 1, profiles: [] })
  })
})
