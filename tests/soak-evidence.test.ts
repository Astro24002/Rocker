import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const { checkSoakLog } = await import(pathToFileURL(resolve('scripts/check-soak-log.mjs')).href)
const push = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v0.8.2' }
const rc = { ...push, GITHUB_REF: 'refs/tags/v0.8.2-rc.1' }
const forwarding = { forwards: 0, listeners: 0, activationTasks: 0 }
const results = { saved: 0, temporary: 64 }

function evidence(minutes = 30) {
  const progress = Array.from({ length: minutes }, (_, index) => ({
    mode: 'shared', elapsedMs: (index + 1) * 60_000 + 250, iterations: (index + 1) * 100,
    reconnects: (index + 1) * 100, failures: 0, memory: { rss: 999 }, forwarding, results
  }))
  const summary = {
    mode: 'shared', durationMs: minutes * 60_000, iterations: 100 * minutes, reconnects: 100 * minutes,
    failures: 0, finalResourcesAtBaseline: true, finalForwarding: forwarding, finalResults: results,
    finalRssGrowthRatio: minutes === 30 ? 1.25 : null,
    rssMedians: minutes === 30 ? { baseline: 100, final: 125 } : { baseline: null, final: null }
  }
  const log = () => ['Vitest', ...progress.map(p => `ROCKER_SOAK_PROGRESS=${JSON.stringify(p)}`),
    `ROCKER_SOAK_SUMMARY=${JSON.stringify(summary)}`, 'Tests passed'].join('\r\n')
  return { progress, summary, log }
}

it('accepts exactly the release limit using cycle medians rather than progress RSS', () => {
  expect(checkSoakLog(evidence().log(), push).finalRssGrowthRatio).toBe(1.25)
  expect(checkSoakLog(evidence(3).log(), rc).finalRssGrowthRatio).toBeNull()
  expect(() => checkSoakLog(evidence(3).log(), push)).toThrow()
  expect(() => checkSoakLog(evidence(3).log(), { ...rc, GITHUB_EVENT_NAME: 'workflow_dispatch' })).toThrow()
})

it('rejects malformed, duplicate, truncated and mixed-mode reports', () => {
  const log = evidence().log()
  for (const invalid of ['', 'ROCKER_SOAK_SUMMARY={', `${log}\n${log}`, `${log}\nROCKER_SOAK_DIAGNOSTIC={}`,
    log.replace('ROCKER_SOAK_SUMMARY=', ''), log.replace('"shared"', '"isolated-diagnostic"')]) {
    expect(() => checkSoakLog(invalid, push)).toThrow()
  }
})

it.each([
  { failures: 1 }, { reconnects: 0 }, { iterations: 1 }, { mode: 'isolated-diagnostic' },
  { finalResourcesAtBaseline: false }, { finalForwarding: { ...forwarding, listeners: 1 } },
  { finalResults: { saved: 0, temporary: 65 } }, { finalRssGrowthRatio: 1 },
  { rssMedians: { baseline: 0, final: 100 } }, { rssMedians: { baseline: 100, final: null } },
  { rssMedians: { baseline: 100, final: 126 }, finalRssGrowthRatio: 1.26 }
])('rejects failed or inconsistent summaries: %j', patch => {
  const { summary, log } = evidence()
  Object.assign(summary, patch)
  expect(() => checkSoakLog(log(), push)).toThrow()
})

it('does not allow a short run to claim a full RSS comparison', () => {
  const { summary, log } = evidence(3)
  Object.assign(summary, { rssMedians: { baseline: 100, final: 100 }, finalRssGrowthRatio: 1 })
  expect(() => checkSoakLog(log(), rc)).toThrow()
})

it('cross-checks cycle memory when present without invalidating earlier logs', () => {
  const window = (rss: number) => ({ samples: 500, medians: { rss, heapTotal: 50, heapUsed: 30.5, external: 20, arrayBuffers: 0 } })
  const cycleMemory = { initial: window(80), baseline: window(100), final: window(125) }
  const { summary, log } = evidence()
  expect(checkSoakLog(log(), push).cycleMemory).toBeUndefined()
  Object.assign(summary, { cycleMemory })
  expect(checkSoakLog(log(), push).cycleMemory).toEqual(cycleMemory)
  for (const patch of [
    { baseline: null }, { final: window(124) }, { initial: { ...window(80), samples: 0 } },
    { baseline: { ...window(100), samples: 2500 } }, { final: { samples: 500, medians: { rss: 125 } } },
    { baseline: window(101) }, { initial: { samples: 1, medians: { ...window(80).medians, external: -1 } } }
  ]) {
    Object.assign(summary, { cycleMemory: { ...cycleMemory, ...patch } })
    expect(() => checkSoakLog(log(), push)).toThrow(/cycle memory/)
  }
  const short = evidence(3)
  const initial = { ...window(80), samples: 299 }
  Object.assign(short.summary, { cycleMemory: { initial, baseline: null, final: null } })
  expect(checkSoakLog(short.log(), rc).cycleMemory.initial.samples).toBe(299)
  Object.assign(short.summary, { cycleMemory: { initial, baseline: window(100), final: null } })
  expect(() => checkSoakLog(short.log(), rc)).toThrow(/cycle memory/)
})

it('requires distinct, ordered minute samples and cleaned-up resources', () => {
  const { progress, log } = evidence()
  const minute = progress[6]
  for (const patch of [{ elapsedMs: progress[5].elapsedMs }, { iterations: 1 }, { failures: 1 },
    { memory: { rss: 0 } }, { forwarding: { ...forwarding, forwards: 1 } }]) {
    progress[6] = { ...minute, ...patch }
    expect(() => checkSoakLog(log(), push)).toThrow()
  }
  progress.splice(6, 1)
  expect(() => checkSoakLog(log(), push)).toThrow()
})
