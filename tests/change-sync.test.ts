import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const { checkChanges, baseline, changedPaths } = await import(pathToFileURL(resolve('scripts/check-sync.mjs')).href)
const entry = 'docs/releases/changes/terminal.json'
const code = 'src/Terminal.tsx'
const docs = 'docs/architecture.md'
const tests = 'src/Terminal.test.tsx'
const record = { code: [code], docs: [docs], tests: [tests], summary: 'Terminal resize', verification: 'Resize regression', risk: 'DPI' }

function fixture() {
  const changes = new Map([[code, 'M'], [docs, 'M'], [tests, 'A'], [entry, 'A']])
  const check = (data = record) => checkChanges(changes, (file: string) => file === entry ? JSON.stringify(data) : 'content')
  return { changes, check }
}

it('accepts a complete change, including removal of old implementation code', () => {
  const { changes, check } = fixture()
  expect(check()).toEqual({ code: 1, records: 1 })
  changes.set(code, 'D')
  expect(check().code).toBe(1)
})

it.each([docs, tests, entry])('rejects missing or deleted evidence: %s', file => {
  const { changes, check } = fixture()
  changes.delete(file)
  expect(() => check()).toThrow()
  changes.set(file, 'D')
  expect(() => check()).toThrow()
})

it('rejects recycled records, placeholder results and files in the wrong category', () => {
  const { changes, check } = fixture()
  expect(() => check({ ...record, verification: 'TODO' })).toThrow('verification')
  expect(() => check({ ...record, tests: [docs] })).toThrow('changed tests')
  expect(() => check({ ...record, docs: [entry] })).toThrow('changed docs')
  changes.set(entry, 'M')
  expect(() => check()).toThrow('No new')
})

it.each(['electron/main.ts', 'src/styles/base.css', '.github/workflows/build.yml', 'scripts/release.mjs', 'electron-builder.yml'])('flags uncovered %s', file => {
  const { changes, check } = fixture()
  changes.set(file, 'M')
  expect(() => check()).toThrow(file)
})

it('does not require artificial source changes for documentation or test maintenance', () => {
  expect(checkChanges(new Map([[docs, 'A'], [tests, 'M']])).code).toBe(0)
})

it('allows an explicit empty code list for synchronized docs-only records', () => {
  const entryPath = 'docs/releases/changes/docs-only.json'
  const changes = new Map<string, string>([
    ['CONTRIBUTING.md', 'M'],
    ['docs/maintenance/change-policy.md', 'M'],
    [tests, 'M'],
    [entryPath, 'A']
  ])
  const entryData = {
    code: [],
    docs: ['CONTRIBUTING.md', 'docs/maintenance/change-policy.md'],
    tests: [tests],
    summary: 'Document the UI preview gate',
    verification: 'Policy test passes',
    risk: 'No product behavior changes'
  }
  expect(checkChanges(changes, (path: string) => path === entryPath ? JSON.stringify(entryData) : 'content')).toEqual({ code: 0, records: 1 })
})

it('accepts implementation and test-only records together without exempting uncovered code', () => {
  const { changes } = fixture()
  const review = 'docs/releases/changes/auth-review.json'
  const reviewTest = 'electron/ipc/register.test.ts'
  const reviewDoc = 'docs/product-roadmap.md'
  changes.set(review, 'A')
  changes.set(reviewTest, 'M')
  changes.set(reviewDoc, 'M')
  const reviewRecord = { ...record, code: [], docs: [reviewDoc], tests: [reviewTest], summary: 'Authentication review' }
  const check = () => checkChanges(changes, (path: string) => {
    if (path === review) return JSON.stringify(reviewRecord)
    if (path === entry) return JSON.stringify(record)
    return 'content'
  })
  expect(check()).toEqual({ code: 1, records: 2 })
  changes.delete(entry)
  expect(check).toThrow(`No new docs/releases/changes/*.json covers ${code}`)
})

it.each([
  [{ code: undefined }, 'code'], [{ code: null }, 'code'], [{ code: '' }, 'code'],
  [{ code: [], docs: [] }, 'docs'], [{ code: [], tests: [] }, 'tests']
] as const)('rejects incomplete maintenance records: %j', (fields, missing) => {
  const changes = new Map([[entry, 'A'], [docs, 'M'], [tests, 'M']])
  const read = (file: string) => file === entry ? JSON.stringify({ ...record, ...fields }) : 'content'
  expect(() => checkChanges(changes, read)).toThrow(`${entry}: missing ${missing}`)
})

it.each(['design/specs', 'design/plans', 'archive/implementation-reports', 'superpowers/specs', 'releases'])(
  'does not count docs/%s as current documentation for an implementation change', folder => {
    const { changes, check } = fixture()
    const file = `docs/${folder}/example.md`
    changes.set(file, 'A')
    expect(() => check({ ...record, docs: [file] })).toThrow('changed docs')
  }
)

it('distinguishes version-only metadata from dependency changes and requires matching release notes', () => {
  const changes = new Map([['package.json', 'M']])
  const before = () => '{"version":"1.0.0"}'
  const read = (path: string) => path === 'package.json' ? '{"version":"1.0.1"}' : '# Rocker v1.0.1\nFix'
  expect(() => checkChanges(changes, read, before)).toThrow('Missing matching')
  changes.set('docs/releases/v1.0.1-notes.md', 'A')
  expect(checkChanges(changes, read, before).code).toBe(0)
  expect(() => checkChanges(changes, read, () => '{"version":"1.0.1","dependencies":{}}')).toThrow('No new')
})

it('includes untracked files and handles whitespace without parsing display-formatted paths', () => {
  const paths = changedPaths('base', (cmd: string) => cmd === 'diff' ? 'D\0src/old name.ts\0' : 'src/new file.ts\0')
  expect([...paths]).toEqual([['src/old name.ts', 'D'], ['src/new file.ts', 'A']])
})

it.each([
  ['feature/terminal', 'origin/main'],
  ['main', 'origin/main'],
  ['', 'origin/main'],
  ['release/v0.8.2', 'origin/release/v0.8.2'],
  ['bugfix/v0.8.2/sftp', 'origin/release/v0.8.2']
])('checks local %s against its integration target', (branch, expected) => {
  const run = (cmd: string, ref: string) => cmd === 'branch' ? branch : ref
  expect(baseline({}, [], run)).toBe(expected)
  expect(baseline({}, ['v0.8.1'], run)).toBe('v0.8.1')
})

it('chooses the PR base, previous push SHA or previous stable tag, never a release candidate', () => {
  const sha = 'a'.repeat(40)
  const run = (cmd: string, ref: string) => cmd === 'tag' ? 'v1.0.1-rc.1\nv1.0.0\n' : ref
  const read = () => JSON.stringify({ pull_request: { base: { sha } }, before: sha })
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }
  expect(baseline(env, [], run, read)).toBe(sha)
  expect(baseline({ ...env, GITHUB_EVENT_NAME: 'pull_request' }, [], run, read)).toBe(sha)
  expect(baseline({ ...env, GITHUB_REF: 'refs/tags/v1.0.1' }, [], run, read)).toBe('v1.0.0')
  expect(() => baseline(env, ['HEAD'], run, read)).toThrow('event baseline')
  expect(() => baseline(env, [], run, () => '{}')).toThrow('Missing push')
})

it('keeps routine main pushes covered by CI and documented for new sessions', () => {
  const workflow = readFileSync('.github/workflows/build.yml', 'utf8')
  expect(workflow).toMatch(/^  push:\s*branches: \[[^\]]*\bmain\b/m)
  for (const path of ['AGENTS.md', 'CONTRIBUTING.md', 'docs/maintenance/release-process.md']) {
    expect(readFileSync(path, 'utf8'), path).toContain('直接在 `main`')
  }
})

it('requires browser preview and user confirmation before UI specs, plans or implementation', () => {
  for (const path of ['AGENTS.md', 'CONTRIBUTING.md', 'docs/design/README.md', 'README.md', 'README.zh-CN.md']) {
    const text = readFileSync(path, 'utf8')
    expect(text, path).toMatch(/原型|prototype/i)
    expect(text, path).toMatch(/确认|confirmation/i)
  }
  expect(readFileSync('AGENTS.md', 'utf8')).toContain('用户确认之前')
  expect(readFileSync('docs/design/README.md', 'utf8')).toContain('`plans/`')
})

it('runs the gate before local verification and before CI installs dependencies', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  expect(scripts.verify).toMatch(/^npm run check:sync && /)
  expect(scripts['check:sync']).toBe('node scripts/check-sync.mjs')
  const workflow = readFileSync('.github/workflows/build.yml', 'utf8')
  expect(workflow).toMatch(/run: npm run check:sync[\s\S]*?run: npm ci/)
})

it('includes a stable tag on HEAD for new branches but never compares a release with itself', () => {
  const run = (cmd: string, ref: string, head: string) => {
    if (cmd !== 'tag') return ref
    expect(head).toBe('HEAD')
    return 'v1.0.1\nv1.0.0\n'
  }
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/release/v1.0.2' }
  const read = () => JSON.stringify({ created: true })
  expect(baseline(env, [], run, read)).toBe('v1.0.1')
  expect(baseline({ ...env, GITHUB_REF: 'refs/tags/v1.0.1' }, [], run, read)).toBe('v1.0.0')
  expect(() => baseline(env, [], () => '', read)).toThrow('Missing stable')
})

it('keeps the new-session entry points connected to the same policy', () => {
  for (const path of ['README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md']) {
    const text = readFileSync(path, 'utf8')
    expect(text, path).toContain('AGENTS.md')
    expect(text, path).toContain('docs/maintenance/change-policy.md')
  }
  const instructions = readFileSync('AGENTS.md', 'utf8')
  expect(instructions).toContain('代码、文档、测试、发布记录四者同步演进')
  expect(instructions).toContain('npm run check:sync')
  expect(readFileSync('docs/maintenance/change-policy.md', 'utf8')).toContain('docs/releases/changes/')
})
