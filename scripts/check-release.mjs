import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const versionPattern = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-rc\.[1-9]\d*)?$/

export function releaseBranch(version) {
  const match = typeof version === "string" && versionPattern.exec(version)
  if (!match || match[0] !== version) throw new Error("Expected X.Y.Z or X.Y.Z-rc.N")
  return `release/v${match[1]}`
}

export function checkEvidence(version, lock, notes, admission) {
  const branch = releaseBranch(version)
  if (lock.version !== version || lock.packages?.[""]?.version !== version) throw new Error("Lockfile version mismatch")
  if (!notes.startsWith(`# Rocker v${version}\n`) || !notes.split("\n").slice(1).join("").trim()) {
    throw new Error("Missing or mismatched release notes")
  }
  if (admission.version !== version || !Array.isArray(admission.blockers) || admission.blockers.length) {
    throw new Error("Missing release decision or unresolved blockers")
  }
  for (const area of ["windows", "macos", "externalHosts"]) {
    const entry = admission[area]
    if (!["PASS", "EXCEPTION"].includes(entry?.status) || typeof entry.evidence !== "string" || !entry.evidence.trim()) {
      throw new Error(`Missing acceptance evidence: ${area}`)
    }
    if (entry.status === "EXCEPTION" && (!entry.disclosure?.trim() || !notes.includes(entry.disclosure))) {
      throw new Error(`Undisclosed exception: ${area}`)
    }
  }
  return branch
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", timeout: 30_000 }).trim()
}

export function checkRelease(tagPush, env = process.env, run = git, read = path => readFileSync(path, "utf8")) {
  const { version } = JSON.parse(read("package.json"))
  const branch = releaseBranch(version)
  const tag = `v${version}`
  const commit = run("rev-parse", "HEAD")
  if (tagPush) {
    if (env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== `refs/tags/${tag}` || env.GITHUB_SHA !== commit) {
      throw new Error("Publishing requires the matching version tag push and commit")
    }
  } else if (run("branch", "--show-current") !== branch || run("status", "--porcelain")) {
    throw new Error(`Expected a clean ${branch} checkout`)
  }
  checkEvidence(version, JSON.parse(read("package-lock.json")),
    read(`docs/releases/${tag}-notes.md`).replaceAll("\r\n", "\n"),
    JSON.parse(read(`docs/releases/${tag}-admission.json`)))
  const head = `refs/heads/${branch}`
  const ref = `refs/tags/${tag}`
  const refs = new Map(run("ls-remote", "origin", head, ref, `${ref}^{}`)
    .split("\n").map(line => line.split("\t").reverse()))
  if (refs.get(head) !== commit) throw new Error(`HEAD is not the frozen remote ${branch} tip`)
  const remoteTag = refs.get(`${ref}^{}`) ?? refs.get(ref)
  if (tagPush && remoteTag !== commit) throw new Error("Release tag moved or is missing")
  if (!tagPush && remoteTag) throw new Error("Release tag already exists; never replace it")
  return { tag, branch, commit }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== "--tag-push")) throw new Error("Unexpected release check arguments")
  console.log(checkRelease(args.length === 1))
}
