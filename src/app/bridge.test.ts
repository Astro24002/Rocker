import { afterEach, describe, expect, it, vi } from "vitest"
import { getRockerBridge } from "./bridge"
import type { HostProfile } from "./types"

describe("browser preview bridge", () => {
  afterEach(() => {
    setPreviewWindowBridge(undefined)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("rejects a missing desktop bridge even when the Electron user agent is absent", () => {
    setPreviewWindowBridge(undefined)
    vi.stubEnv("ROCKER_RENDERER", "desktop")

    expect(() => getRockerBridge()).toThrow("Rocker desktop bridge is unavailable")
  })

  it("never substitutes preview data for a missing Electron bridge during development", () => {
    setPreviewWindowBridge(undefined)
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 Electron/43.4.0")

    expect(() => getRockerBridge()).toThrow("Rocker desktop bridge is unavailable")
  })

  it("continues to use the injected bridge in a desktop build", () => {
    const injected = getRockerBridge()
    setPreviewWindowBridge(injected)
    vi.stubEnv("ROCKER_RENDERER", "desktop")

    expect(getRockerBridge()).toBe(injected)
  })

  it("exposes the reduced bridge without host monitoring", () => {
    setPreviewWindowBridge(undefined)
    expect("monitor" in getRockerBridge()).toBe(false)
  })

  it("redacts identity file paths from preview bootstrap hosts", async () => {
    setPreviewWindowBridge(undefined)
    const bridge = getRockerBridge()
    const profile: HostProfile = {
      id: "preview-private-key",
      name: "Preview private key",
      host: "preview.example.test",
      port: 22,
      username: "rock",
      authMethod: "privateKey",
      identityFile: "/private/user-data/.ssh/id_ed25519",
      favorite: false,
      notes: ""
    }

    try {
      await bridge.hosts.save({ profile })
      const snapshot = await bridge.bootstrap.load()
      const host = snapshot.hosts.value?.find((candidate) => candidate.id === profile.id)

      expect(host).toMatchObject({ id: profile.id, hasIdentityFile: true })
      expect(host).not.toHaveProperty("identityFile")
    } finally {
      await bridge.hosts.remove(profile.id)
    }
  })

  it("preserves an existing identity file when saving a redacted bootstrap host", async () => {
    setPreviewWindowBridge(undefined)
    const bridge = getRockerBridge()
    const profile: HostProfile = {
      id: "preview-round-trip",
      name: "Preview round trip",
      host: "preview.example.test",
      port: 22,
      username: "rock",
      authMethod: "privateKey",
      identityFile: "/private/user-data/.ssh/id_ed25519",
      favorite: false,
      notes: ""
    }

    try {
      await bridge.hosts.save({ profile })
      const snapshot = await bridge.bootstrap.load()
      const redacted = snapshot.hosts.value?.find((candidate) => candidate.id === profile.id)
      if (!redacted) throw new Error("Preview host was not bootstrapped")

      await bridge.hosts.save({ profile: { ...redacted, favorite: true } })
      const roundTrip = await bridge.bootstrap.load()
      const roundTripped = roundTrip.hosts.value?.find((candidate) => candidate.id === profile.id)
      const stored = (await bridge.hosts.list()).find((candidate) => candidate.id === profile.id)

      expect(roundTripped).toMatchObject({ id: profile.id, favorite: true, hasIdentityFile: true })
      expect(roundTripped).not.toHaveProperty("identityFile")
      expect(stored).toEqual(roundTripped)
      const updated = await bridge.hosts.setFavorite(profile.id, false)
      expect(updated).toMatchObject({ hasIdentityFile: true, favorite: false })
      expect(updated).not.toHaveProperty("identityFile")
    } finally {
      await bridge.hosts.remove(profile.id)
    }
  })

  it("duplicates hosts without carrying authentication material and toggles favorites", async () => {
    setPreviewWindowBridge(undefined)
    const bridge = getRockerBridge()
    const profile: HostProfile = {
      id: "preview-duplicate",
      name: "Preview duplicate",
      host: "preview.example.test",
      port: 22,
      username: "rock",
      authMethod: "privateKey",
      identityFile: "/private/user-data/.ssh/id_ed25519",
      environment: "production",
      tags: ["core", "linux"],
      favorite: true,
      notes: "preview"
    }

    let duplicate: HostProfile | undefined
    try {
      await bridge.hosts.save({ profile })
      duplicate = await bridge.hosts.duplicate(profile.id)

      expect(duplicate).toMatchObject({
        name: "Preview duplicate copy",
        hasIdentityFile: false,
        authMethod: "password",
        favorite: false,
        environment: "production",
        tags: ["core", "linux"]
      })
      expect(duplicate).not.toHaveProperty("identityFile")

      await expect(bridge.hosts.setFavorite(duplicate.id, true)).resolves.toMatchObject({ favorite: true })
    } finally {
      await bridge.hosts.remove(profile.id)
      if (duplicate) await bridge.hosts.remove(duplicate.id)
    }
  })

  it("returns a safe deterministic connection-test result in browser preview", async () => {
    setPreviewWindowBridge(undefined)
    const bridge = getRockerBridge()

    await expect(bridge.hosts.testConnection("demo-g11")).resolves.toEqual({ status: "reachable", latencyMs: 24 })
  })

})

function setPreviewWindowBridge(bridge: Window["rocker"] | undefined): void {
  (window as unknown as { rocker?: Window["rocker"] }).rocker = bridge
}
