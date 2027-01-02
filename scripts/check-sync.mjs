import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const record = /^docs\/releases\/changes\/[a-z0-9][a-z0-9.-]*\.json$/
const test = /^(?:electron\/.*\.test\.ts|(?:src|tests)\/.*\.test\.tsx?)$/
const doc = /^(?:README(?:\.zh-CN)?\.md|CONTRIBUTING\.md|docs\/(?!(?:archive|design|releases|superpowers)\/).+\.md)$/
const source = /^(?:(?:electron|src|scripts|build|containers|\.github\/workflows)\/|[^/]+\.(?:ts|js|mjs|html|json|ya?ml)$|\.dockerignore$)/

function withoutVersion(text, path) {
  const data = JSON.parse(text)
  delete data.version
  if (path === 'package-lock.json' && data.packages?.['']) delete data.packages[''].version
  return JSON.stringify(data)
}

// Git paths are repository-relative. Only read files from the actual diff, never arbitrary paths from a record.
export function checkChanges(changes, read, previous) {
  const errors = []
  const code = new Set()
  const updated = new Set()
  const records = []
  let versionChanged = false
  for (const [path, status] of changes) {
    if (status !== 'D') updated.add(path)
    if (record.test(path)) {
      if (status === 'A') records.push(path)
      continue
    }
    if (test.test(path) || !source.test(path)) continue
    if (status === 'M' && ['package.json', 'package-lock.json'].includes(path)) {
      const before = previous(path)
      const after = read(path)
      if (JSON.parse(before).version !== JSON.parse(after).version) versionChanged = true
      if (withoutVersion(after, path) === withoutVersion(before, path)) continue
    }
    code.add(path)
  }
  const covered = new Set()
  if (versionChanged) {
    const { version } = JSON.parse(read('package.json'))
    const notes = `docs/releases/v${version}-notes.md`
    if (!updated.has(notes) || !read(notes).startsWith(`# Rocker v${version}\n`)) errors.push(`Missing matching ${notes}`)
  }
  for (const path of records) {
    const entry = JSON.parse(read(path))
    for (const field of ['summary', 'verification', 'risk']) {
      const value = entry?.[field]
      if (typeof value !== 'string' || !value.trim() || /^(TODO|TBD|N\/A)$/i.test(value.trim())) {
        errors.push(`${path}: missing ${field}`)
      }
    }
    for (const field of ['code', 'docs', 'tests']) {
      const paths = entry?.[field]
      // Maintenance records may coexist with fixes. Check implementation coverage across all records below.
      if (!Array.isArray(paths) || (field !== 'code' && !paths.length)) {
        errors.push(`${path}: missing ${field}`)
        continue
      }
      for (const file of paths) {
        if (field === 'code' && code.has(file)) covered.add(file)
        else if (field === 'code' || !updated.has(file) || !(field === 'docs' ? doc : test).test(file) || !read(file).trim()) {
          errors.push(`${path}: expected changed ${field} file: ${file}`)
        }
      }
    }
  }
  for (const path of code) {
    if (!covered.has(path)) errors.push(`No new docs/releases/changes/*.json covers ${path}`)
  }
  if (errors.length) throw new Error(`${errors.join('\n')}\nSee docs/maintenance/change-policy.md`)
  return { code: code.size, records: records.length }
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

export function baseline(env, args, run = git, read = path => readFileSync(path, 'utf8')) {
  if (args.length > 1 || args[0]?.startsWith('-')) throw new Error('Expected one base ref')
  const mergeBase = ref => run('merge-base', ref, 'HEAD').trim()
  if (env.GITHUB_ACTIONS !== 'true') {
    if (args.length) return mergeBase(args[0])
    const branch = run('branch', '--show-current').trim()
    const release = /^release\/(v\d+\.\d+\.\d+)$/.exec(branch) ?? /^bugfix\/(v\d+\.\d+\.\d+)\/.+/.exec(branch)
    return mergeBase(release ? `origin/release/${release[1]}` : 'origin/main')
  }
  if (args.length) throw new Error('CI must use the event baseline')
  const event = JSON.parse(read(env.GITHUB_EVENT_PATH))
  if (env.GITHUB_EVENT_NAME === 'pull_request') return mergeBase(event.pull_request.base.sha)
  if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF?.startsWith('refs/heads/') && !event.created) {
    if (!/^[a-f0-9]{40}$/.test(event.before) || /^0+$/.test(event.before)) throw new Error('Missing push baseline')
    return event.before
  }
  // A new branch/tag has no usable before SHA. Check the candidate against its previous stable ancestor.
  const stable = run('tag', '--merged', 'HEAD', '--sort=-version:refname').split('\n')
    .find(tag => /^v\d+\.\d+\.\d+$/.test(tag) && `refs/tags/${tag}` !== env.GITHUB_REF)
  if (!stable) throw new Error('Missing stable ancestor; fetch full history and tags')
  return mergeBase(stable)
}

export function changedPaths(base, run = git) {
  const changes = new Map()
  const parts = run('diff', '--no-renames', '--name-status', '-z', base, '--').split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) changes.set(parts[i + 1], parts[i])
  for (const file of run('ls-files', '--others', '--exclude-standard', '-z').split('\0')) {
    if (file) changes.set(file, 'A')
  }
  return changes
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = baseline(process.env, process.argv.slice(2))
  const result = checkChanges(changedPaths(base), path => {
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`)
    return readFileSync(path, 'utf8')
  }, path => git('show', `${base}:${path}`))
  console.log('Rocker change sync:', { base, ...result })
}
