import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readFile, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { RELEASE_ASSET_SUFFIXES, verifyReleaseAssets } from "./verify-release-assets.mjs"
import { publishCandidate } from "./publish-candidate.mjs"

async function fingerprint(file) {
  const info = await lstat(file)
  if (!info.isFile() || !info.size) throw new Error(`Empty or invalid asset: ${file}`)
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return { name: basename(file), size: info.size, digest: `sha256:${hash.digest("hex")}` }
}

export async function packageProof(directory, platform, source) {
  if (!["Windows", "macOS"].includes(platform)) throw new Error("Unexpected package platform")
  const suffixes = RELEASE_ASSET_SUFFIXES.filter(suffix => suffix.endsWith(".exe") === (platform === "Windows"))
  const assets = []
  for (const suffix of suffixes) assets.push(await fingerprint(join(directory, `Rocker-v${source.version}-${suffix}`)))
  return { ...source, platform, assets }
}

export async function verifyCandidate(directory, proofs, source) {
  const files = await verifyReleaseAssets(source.version, directory)
  const verified = new Map()
  for (const platform of ["Windows", "macOS"]) {
    const proof = proofs.find(item => item.platform === platform)
    if (!proof || proof.commit !== source.commit || proof.runId !== source.runId || proof.version !== source.version) {
      throw new Error(`Source mismatch for ${platform}`)
    }
    for (const file of files.filter(item => item.endsWith(".exe") === (platform === "Windows"))) {
      const asset = await fingerprint(file)
      const expected = proof.assets.filter(item => item.name === asset.name)
      if (expected.length !== 1 || expected[0].digest !== asset.digest || expected[0].size !== asset.size) {
        throw new Error(`Package digest mismatch: ${asset.name}`)
      }
      verified.set(asset.name, { ...asset, file })
    }
  }
  return verified
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(await readFile("package.json", "utf8"))
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const runId = process.env.GITHUB_RUN_ID
  if (!runId || !/^\d+$/.test(runId)) throw new Error("Missing build run ID")
  const source = { version, commit, runId }
  if (process.argv[2] === "record") {
    const proof = await packageProof("release", process.env.RUNNER_OS, source)
    await writeFile(`proof-${proof.platform}.json`, JSON.stringify(proof, null, 2))
  } else if (process.argv[2] === "publish") {
    const tag = `v${version}`
    if (process.env.GITHUB_EVENT_NAME !== "push" || process.env.GITHUB_REF !== `refs/tags/${tag}` || process.env.GITHUB_SHA !== commit) {
      throw new Error("Publishing requires the matching version tag push and commit")
    }
    const proofs = await Promise.all(["Windows", "macOS"].map(async platform =>
      JSON.parse(await readFile(`proofs/proof-${platform}.json`, "utf8"))))
    const candidate = await verifyCandidate("release", proofs, source)
    await publishCandidate(candidate, tag, commit)
  } else throw new Error("Expected record or publish")
}
