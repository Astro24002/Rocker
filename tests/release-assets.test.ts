import { execFile as execFileCallback } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const execFile = promisify(execFileCallback)
const assetSuffixes = ["x64.exe", "arm64.exe", "x64.dmg", "arm64.dmg", "x64.zip", "arm64.zip"]
const scriptPath = resolve(process.cwd(), "scripts/verify-release-assets.mjs")

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("release asset allow-list", () => {
  it("accepts exactly the six versioned installer and archive assets", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-release-assets-"))
    directories.push(directory)
    await Promise.all(assetSuffixes.map((suffix: string) => writeFile(join(directory, `Rocker-v0.3.1-${suffix}`), "asset")))

    await expect(execFile(process.execPath, [scriptPath, "0.3.1", directory])).resolves.toBeTruthy()
  })

  it("accepts installers nested under downloaded artifact directories", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-release-assets-"))
    directories.push(directory)
    await Promise.all(
      assetSuffixes.map(async (suffix: string) => {
        const artifactDirectory = suffix.endsWith(".exe") ? "rocker-Windows" : "rocker-macOS"
        const nestedDirectory = join(directory, artifactDirectory)
        await mkdir(nestedDirectory, { recursive: true })
        await writeFile(join(nestedDirectory, `Rocker-v0.3.1-${suffix}`), "asset")
      })
    )

    await expect(execFile(process.execPath, [scriptPath, "0.3.1", directory])).resolves.toBeTruthy()
  })

  it("rejects debug metadata, blockmaps, and unpacked application directories", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-release-assets-"))
    directories.push(directory)
    await Promise.all(assetSuffixes.map((suffix: string) => writeFile(join(directory, `Rocker-v0.3.1-${suffix}`), "asset")))
    await writeFile(join(directory, "builder-debug.yml"), "debug")
    await writeFile(join(directory, "Rocker-v0.3.1-x64.dmg.blockmap"), "blockmap")
    await mkdir(join(directory, "Rocker.app"))

    await expect(execFile(process.execPath, [scriptPath, "0.3.1", directory])).rejects.toThrow("allow-list failed")
  })
})

describe("release candidate retry", () => {
  const tag = "v0.8.1-rc.7"
  const source = { version: tag.slice(1), runId: "567", commit: "a".repeat(40) }
  const load = (name: string) => import(pathToFileURL(resolve("scripts", `${name}.mjs`)).href)

  it("rejects missing, duplicated, modified and mismatched build inputs before publishing", async () => {
    const { packageProof, verifyCandidate } = await load("release-candidate")
    const directory = await mkdtemp(join(tmpdir(), "rocker-release-assets-"))
    directories.push(directory)
    const file = `Rocker-${tag}-arm64.exe`
    for (const suffix of assetSuffixes) await writeFile(join(directory, `Rocker-${tag}-${suffix}`), suffix)
    const proofs = await Promise.all(["Windows", "macOS"].map(os => packageProof(directory, os, source)))
    expect((await verifyCandidate(directory, proofs, source)).size).toBe(6)
    for (const field of ["commit", "version", "runId"]) {
      await expect(verifyCandidate(directory, [{ ...proofs[0], [field]: "wrong" }, proofs[1]], source)).rejects.toThrow("Source mismatch")
    }
    await writeFile(join(directory, file), "replaced!")
    await expect(verifyCandidate(directory, proofs, source)).rejects.toThrow("digest mismatch")
    await mkdir(join(directory, "extra"))
    await writeFile(join(directory, "extra", file), "duplicate")
    await expect(verifyCandidate(directory, proofs, source)).rejects.toThrow("duplicates")
    await rm(join(directory, "extra", file))
    await rm(join(directory, file))
    await expect(verifyCandidate(directory, proofs, source)).rejects.toThrow("missing")
  })

  it("reuses only matching draft files, refuses changed tags and never mutates published assets", async () => {
    const { publishCandidate } = await load("publish-candidate")
    const files = assetSuffixes.map(name => ({ name, file: name, digest: `sha256:${name}`, size: 42 }))
    const candidate = new Map(files.map(file => [file.name, file]))
    const release = { id: 1, draft: true, prerelease: true, assets: [] as Array<typeof files[number] & { state: string }> }
    let commit = source.commit
    let created = false
    let staleReads = 2
    const waits: number[] = []
    let fail = true
    const writes: string[] = []
    function execute(command: string, ...args: string[]) {
      if (command === "git") return `${commit}\trefs/tags/${tag}`
      if (args[0] === "api") return created && staleReads-- <= 0 ? JSON.stringify(release) : ""
      expect(args[0]).toBe("release")
      expect(args).not.toContain("--clobber")
      if (args[1] === "create") {
        expect(args).toContain("--draft")
        expect(args).toContain("--prerelease")
        created = true
      } else if (args[1] === "upload") {
        if (fail && release.assets.length === 2) throw new Error("upload interrupted")
        release.assets.push({ ...candidate.get(args[3])!, state: "uploaded" })
      } else {
        expect(args[1]).toBe("edit")
        expect(args).toContain("--draft=false")
        expect(args).toContain("--prerelease")
        expect(args).toContain("--latest=false")
        expect(release.assets).toHaveLength(6)
        release.draft = false
      }
      writes.push(args[1])
      return ""
    }
    const publish = () => publishCandidate(candidate, tag, source.commit, execute, async (ms: number) => { waits.push(ms) })
    await expect(publish()).rejects.toThrow("upload interrupted")
    expect(waits).toEqual([1000, 2000])
    expect(release.draft).toBe(true)
    fail = false
    commit = "b".repeat(40)
    await expect(publish()).rejects.toThrow("tag moved")
    commit = source.commit
    release.prerelease = false
    await expect(publish()).rejects.toThrow("prerelease flag mismatch")
    release.prerelease = true
    release.assets[0].digest = "changed"
    await expect(publish()).rejects.toThrow("conflicting")
    expect(writes).toEqual(["create", "upload", "upload"])
    release.assets[0].digest = files[0].digest
    await publish()
    await publish()
    expect(writes).toEqual(["create", ...assetSuffixes.map(() => "upload"), "edit"])
    release.assets.pop()
    await expect(publish()).rejects.toThrow("incomplete")
  })
})
