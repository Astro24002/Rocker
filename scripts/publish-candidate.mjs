import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"

function missingAssets(candidate, release) {
  const remaining = new Map(candidate)
  for (const remote of release.assets) {
    const local = remaining.get(remote.name)
    if (!local || remote.state !== "uploaded" || remote.digest !== local.digest || remote.size !== local.size) {
      throw new Error(`Unexpected or conflicting remote asset: ${remote.name}`)
    }
    remaining.delete(remote.name)
  }
  if (!release.draft && remaining.size) throw new Error("Published release is incomplete; manual review required")
  return [...remaining.values()]
}

function run(command, ...args) {
  return execFileSync(command, args, { encoding: "utf8" }).trim()
}

export async function publishCandidate(candidate, tag, commit, execute = run, wait = delay) {
  const gh = (...args) => execute("gh", ...args)
  const verifyTag = () => {
    const ref = `refs/tags/${tag}`
    const refs = new Map(execute("git", "ls-remote", "--tags", "origin", ref, `${ref}^{}`)
      .split("\n").map(line => line.split("\t").reverse()))
    if ((refs.get(`${ref}^{}`) ?? refs.get(ref)) !== commit) throw new Error("Release tag moved or is missing")
  }
  const readRelease = () => {
    const result = gh("api", "--paginate", "repos/{owner}/{repo}/releases?per_page=100", "--jq",
      `.[] | select(.tag_name == ${JSON.stringify(tag)}) | {id, draft, prerelease, assets}`)
    return result ? JSON.parse(result) : undefined
  }
  // The releases list may lag a successful write. Retry reads only, never uploads or edits.
  const readAfterWrite = async (pending = () => false) => {
    let result = readRelease()
    for (const ms of [1000, 2000, 4000, 8000]) {
      if (result && !pending(result)) break
      await wait(ms)
      result = readRelease()
    }
    return result
  }
  verifyTag()
  let release = readRelease()
  if (!release) {
    const notes = `docs/releases/${tag}-notes.md`
    gh("release", "create", tag, "--verify-tag", "--draft", "--title", `Rocker ${tag}`,
      ...(tag.includes("-") ? ["--prerelease"] : []),
      ...(existsSync(notes) ? ["--notes-file", notes] : ["--generate-notes"]))
    release = await readAfterWrite()
  }
  if (!release) throw new Error("Release not visible after draft creation")
  if (release.prerelease !== tag.includes("-")) throw new Error("Release prerelease flag mismatch")
  const missing = missingAssets(candidate, release)
  if (!release.draft) return
  for (const asset of missing) gh("release", "upload", tag, asset.file)
  const uploaded = await readAfterWrite(item => item.id === release.id && item.draft &&
    item.prerelease === release.prerelease && missingAssets(candidate, item).length > 0)
  if (!uploaded?.draft || uploaded.id !== release.id || uploaded.prerelease !== release.prerelease || missingAssets(candidate, uploaded).length) {
    throw new Error("Draft changed or upload incomplete")
  }
  verifyTag()
  gh("release", "edit", tag, "--draft=false", "--verify-tag",
    ...(release.prerelease ? ["--prerelease", "--latest=false"] : []))
  const published = await readAfterWrite(item => item.id === release.id && item.draft && item.prerelease === release.prerelease)
  if (!published || published.id !== release.id || published.draft || published.prerelease !== release.prerelease) {
    throw new Error("Published release identity or status mismatch")
  }
  missingAssets(candidate, published)
}
