import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { JsonHostKeyStore } from "./host-key-store"
import type { HostKeyStore } from "./host-keys"

const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe("JsonHostKeyStore", () => {
  it("does not revive removed or superseded trust when the primary is truncated", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-trust-recovery-"))
    temporaryPaths.push(directory)
    const path = join(directory, "host-keys.json")
    const store = new JsonHostKeyStore(path)
    await store.trust("server", 22, "old")
    await store.replace("server", 22, "old", "current")
    await writeFile(path, "{")
    const recovered = new JsonHostKeyStore(path)
    expect(await recovered.get("server", 22)).toBe("current")
    await recovered.remove("server", 22, "current")
    await writeFile(path, "{")
    expect(await new JsonHostKeyStore(path).entries()).toEqual([])
  })

  it("blocks malformed protected Host Key storage and exposes health without values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const filePath = join(directory, "host-keys.json")
    await writeFile(filePath, JSON.stringify({ fingerprints: "invalid" }), "utf8")

    const store: HostKeyStore = new JsonHostKeyStore(filePath)
    if (!store.health) throw new Error("Host Key store health API is missing")
    const health = await store.health()

    expect(health).toMatchObject({ store: "hostKeys", status: "blocked", reason: "corrupt" })
    expect(JSON.stringify(health)).not.toContain("fingerprint")
  })

  it("serializes concurrent replacement confirmations against the stored fingerprint", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const store = new JsonHostKeyStore(join(directory, "host-keys.json"))
    await store.trust("host.example", 22, "old-fingerprint")

    const firstReplacement = store.replace("host.example", 22, "old-fingerprint", "new-fingerprint-a")
    const secondReplacement = store.replace("host.example", 22, "old-fingerprint", "new-fingerprint-b")

    await expect(firstReplacement).resolves.toBeUndefined()
    await expect(secondReplacement).rejects.toThrow("Host Key changed while awaiting replacement confirmation")
    await expect(store.get("host.example", 22)).resolves.toBe("new-fingerprint-a")
  })

  it("serializes replacements from equivalent backing-file paths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const filePath = join(directory, "host-keys.json")
    const absoluteStore = new JsonHostKeyStore(filePath)
    const relativeStore = new JsonHostKeyStore(relative(process.cwd(), filePath))
    await absoluteStore.trust("host.example", 22, "old-fingerprint")

    const firstReplacement = absoluteStore.replace("host.example", 22, "old-fingerprint", "new-fingerprint-a")
    const secondReplacement = relativeStore.replace("host.example", 22, "old-fingerprint", "new-fingerprint-b")

    await expect(firstReplacement).resolves.toBeUndefined()
    await expect(secondReplacement).rejects.toThrow("Host Key changed while awaiting replacement confirmation")
    await expect(absoluteStore.get("host.example", 22)).resolves.toBe("new-fingerprint-a")
  })

  it("exports validated Host Key records for encrypted migration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const store = new JsonHostKeyStore(join(directory, "host-keys.json"))
    await store.trust("2001:db8::1", 2222, "SHA256:fingerprint")

    await expect(store.entries()).resolves.toEqual([
      { host: "2001:db8::1", port: 2222, fingerprint: "fingerprint" }
    ])
  })

  it("removes only the Host Key fingerprint expected by a rollback", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const store = new JsonHostKeyStore(join(directory, "host-keys.json"))
    await store.trust("host.example", 22, "trusted-fingerprint")

    await expect(store.remove("host.example", 22, "different-fingerprint")).rejects.toThrow("Host Key changed while awaiting removal confirmation")
    await expect(store.remove("host.example", 22, "trusted-fingerprint")).resolves.toBeUndefined()
    await expect(store.get("host.example", 22)).resolves.toBeUndefined()
  })

  it("records trust, replacement, and removal audit entries without storing raw key material", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const store = new JsonHostKeyStore(join(directory, "host-keys.json"))

    await store.trust("host.example", 22, "old-fingerprint")
    await store.replace("host.example", 22, "old-fingerprint", "new-fingerprint")
    await store.remove("host.example", 22, "new-fingerprint")

    await expect(store.auditEntries()).resolves.toEqual([
      expect.objectContaining({ action: "trusted", host: "host.example", port: 22, fingerprint: "old-fingerprint" }),
      expect.objectContaining({ action: "replaced", host: "host.example", port: 22, fingerprint: "new-fingerprint", previousFingerprint: "old-fingerprint" }),
      expect.objectContaining({ action: "removed", host: "host.example", port: 22, fingerprint: "new-fingerprint" })
    ])
    const serialized = await import("node:fs/promises").then(({ readFile }) => readFile(join(directory, "host-keys.json"), "utf8"))
    expect(serialized).not.toContain("private-key")
  })

  it("returns an empty audit history for a legacy fingerprint document", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-host-key-store-"))
    temporaryPaths.push(directory)
    const filePath = join(directory, "host-keys.json")
    await writeFile(filePath, JSON.stringify({ fingerprints: { "host.example:22": "legacy-fingerprint" } }), "utf8")
    const store = new JsonHostKeyStore(filePath)

    await expect(store.auditEntries()).resolves.toEqual([])
  })
})
