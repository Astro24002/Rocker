import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, it } from "vitest"

const load = (name: string) => import(pathToFileURL(resolve("scripts", `${name}.mjs`)).href)
const { checkEvidence, checkRelease, releaseBranch } = await load("check-release")
const { releaseFindings } = await load("audit-release")
const sha = "a".repeat(40)

it("retains branch protection for the development trunk and release lines", () => {
  const policy = JSON.parse(readFileSync(".github/rulesets/stable-branches.json", "utf8"))
  expect(policy).toMatchObject({
    target: "branch", enforcement: "active", bypass_actors: [],
    conditions: { ref_name: { include: ["refs/heads/main", "refs/heads/release/*"], exclude: [] } }
  })
  expect(policy.rules).toEqual(expect.arrayContaining([{ type: "deletion" }, { type: "non_fast_forward" }]))
})

it("protects version tags against updates and deletion without preventing creation in the ruleset snapshot", () => {
  const policy = JSON.parse(readFileSync(".github/rulesets/version-tags.json", "utf8"))
  expect(policy).toMatchObject({
    target: "tag", enforcement: "active", bypass_actors: [],
    conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } }
  })
  expect(policy.rules).toHaveLength(2)
  expect(policy.rules).toEqual(expect.arrayContaining([{ type: "update" }, { type: "deletion" }]))
})

function fixture(version = "0.8.2-rc.1") {
  const pass = { status: "PASS", evidence: "fixture" }
  const admission = { version, blockers: [], windows: pass, macos: pass, externalHosts: pass }
  const lock = { version, packages: { "": { version } } }
  const notes = `# Rocker v${version}\n\nFixture change`
  const tag = `refs/tags/v${version}`
  const branch = "release/v0.8.2"
  const env = { GITHUB_EVENT_NAME: "push", GITHUB_SHA: sha, GITHUB_REF: tag }
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ version }), "package-lock.json": JSON.stringify(lock),
    [`docs/releases/v${version}-notes.md`]: notes,
    [`docs/releases/v${version}-admission.json`]: JSON.stringify(admission)
  }
  const refs: Record<string, string> = { "rev-parse": sha, branch, status: "", "ls-remote": `${sha}\trefs/heads/${branch}` }
  const check = (push: boolean) => checkRelease(push, env, (cmd: string) => refs[cmd], (path: string) => files[path])
  return { admission, lock, notes, tag, env, refs, check, version }
}

it.each(["0.8.2", "0.8.2-rc.1"])("accepts only a clean, frozen source for %s", version => {
  const { check, refs, tag, env } = fixture(version)
  expect(check(false).commit).toBe(sha)
  for (const branch of ["main", "bugfix/v0.8.2/sftp", "release/v0.8.1"]) {
    refs.branch = branch
    expect(() => check(false)).toThrow("clean release/v0.8.2")
  }
  refs.branch = "release/v0.8.2"
  refs.status = " M package.json"
  expect(() => check(false)).toThrow("clean")
  refs.status = ""
  expect(() => check(true)).toThrow("missing")
  refs["ls-remote"] += `\n${sha}\t${tag}`
  expect(check(true).commit).toBe(sha)
  expect(() => check(false)).toThrow("already exists")
  refs["ls-remote"] = refs["ls-remote"].replace(sha, "b".repeat(40))
  expect(() => check(true)).toThrow("frozen")
  env.GITHUB_EVENT_NAME = "workflow_dispatch"
  expect(() => check(true)).toThrow("tag push")
})

it.each(["v0.8.2", "0.8.2-beta.1", "0.8.2-rc.0", "0.8.2-rc.01", "0.08.2", "0.8.2+build"])("rejects unsupported version %s", version => {
  expect(() => releaseBranch(version)).toThrow()
})

it("requires matching metadata, evidence and visible exceptions", () => {
  const { version, lock, notes, admission } = fixture("0.8.2")
  const exception = { status: "EXCEPTION", evidence: "decision-123", disclosure: "Windows pending" }
  const pending = { ...admission, windows: exception }
  expect(() => checkEvidence(version, lock, notes, pending)).toThrow("Undisclosed")
  expect(checkEvidence(version, lock, `${notes}\nWindows pending`, pending)).toBe("release/v0.8.2")
  expect(() => checkEvidence(version, lock, notes, { ...admission, windows: undefined })).toThrow("windows")
  expect(() => checkEvidence(version, lock, notes, { ...admission, blockers: ["H01"] })).toThrow("blockers")
  expect(() => checkEvidence(version, lock, "", admission)).toThrow("notes")
  expect(() => checkEvidence(version, { ...lock, version: "1.0.0" }, notes, admission)).toThrow("Lockfile")
})

const cleanCounts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }

it("rejects broken audits and distinguishes runtime packages from build-only warnings", () => {
  const manifest = { dependencies: { ssh2: "1" }, devDependencies: { electron: "1", "@xterm/xterm": "1" } }
  const high = { severity: "high" }
  const report = { auditReportVersion: 2, metadata: { vulnerabilities: { ...cleanCounts, critical: 1, high: 4, total: 5 } },
    vulnerabilities: { electron: high, "@xterm/xterm": high, ssh2: high, vite: { severity: "critical" }, tar: high } }
  const lock = { packages: { 'node_modules/@xterm/xterm': {} } }
  expect(releaseFindings(report, manifest, lock)).toEqual(["electron", "@xterm/xterm", "ssh2", "vite"])
  expect(() => releaseFindings({ ...report, metadata: { vulnerabilities: { ...cleanCounts, high: 5, total: 5 } } }, manifest, lock)).toThrow('Incomplete')
  expect(() => releaseFindings({ ...report, vulnerabilities: {} }, manifest)).toThrow("Incomplete")
  expect(() => releaseFindings({ error: "offline" }, manifest)).toThrow("Incomplete")
})

it('does not coerce malformed severity values or silently omit a required renderer peer', () => {
  const manifest = { dependencies: {}, devDependencies: { 'react-dom': '1' } }
  const renderer = { peerDependencies: { react: '1', extra: '1' },
    peerDependenciesMeta: { extra: { optional: true } }, optionalDependencies: { helper: '1' } }
  const packages = { 'node_modules/react-dom': renderer, 'node_modules/react': {} }
  const report = { auditReportVersion: 2, metadata: { vulnerabilities: { ...cleanCounts, high: 1, total: 1 } },
    vulnerabilities: { react: { severity: 'high' } } }
  expect(releaseFindings(report, manifest, { packages })).toEqual(['react'])
  expect(() => releaseFindings(report, manifest, { packages: { 'node_modules/react-dom': renderer } })).toThrow(/dependency: react/)
  expect(() => releaseFindings({ ...report, vulnerabilities: { react: { severity: ['high'] } } }, manifest, { packages })).toThrow('severity')
})

it('covers the renderer dependency tree without counting Electron installer tools as bundled code', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  const high = { severity: 'high' }
  const report = { auditReportVersion: 2, metadata: { vulnerabilities: { ...cleanCounts, high: 3, total: 3 } },
    vulnerabilities: { scheduler: high, '@electron/get': high, nested: high } }
  expect(releaseFindings(report, manifest, lock)).toEqual(['scheduler'])
  lock.packages['node_modules/scheduler'].dependencies = { nested: '1' }
  lock.packages['node_modules/scheduler/node_modules/nested'] = { dependencies: { scheduler: '1' } }
  expect(releaseFindings(report, manifest, lock)).toEqual(['scheduler', 'nested'])
  delete lock.packages['node_modules/scheduler/node_modules/nested']
  expect(() => releaseFindings(report, manifest, lock)).toThrow(/nested/)
})
