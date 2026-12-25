import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_SOAK_DURATION_MS, parseSoakArgs } from './run-soak.mjs'

const positive = value => Number.isSafeInteger(value) && value > 0

function checkCycleMemory({ cycleMemory, iterations, rssMedians }) {
  if (cycleMemory === undefined) return // Archived summaries predate per-window diagnostics.
  let count = 0
  for (const name of ['initial', 'baseline', 'final']) {
    const window = cycleMemory?.[name]
    if (name !== 'initial' && rssMedians[name] === null) {
      if (window !== null) throw new Error('Unexpected short-run cycle memory window')
      continue
    }
    const memory = window?.medians
    if (!positive(window?.samples) || !positive(memory?.rss) ||
        (name !== 'initial' && memory.rss !== rssMedians[name])) {
      throw new Error('Missing or inconsistent SSH cycle memory')
    }
    // Even sample counts can produce half-byte medians.
    for (const field of ['heapTotal', 'heapUsed', 'external', 'arrayBuffers']) {
      const value = memory[field]
      if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(value * 2)) {
        throw new Error('Invalid SSH cycle memory median')
      }
    }
    count += window.samples
  }
  if (count > iterations) throw new Error('Invalid SSH cycle memory sample count')
}

function checkCycle(record, forwarding, results) {
  if (record.mode !== 'shared' || record.fixture || record.fixtureMemory) throw new Error('Expected shared SSH soak')
  if (record.failures !== 0 || !positive(record.iterations) || record.reconnects !== record.iterations) {
    throw new Error('Incomplete SSH recovery cycles')
  }
  if (forwarding?.forwards !== 0 || forwarding.listeners !== 0 || forwarding.activationTasks !== 0 ||
      results?.saved !== 0 || !Number.isSafeInteger(results.temporary) || results.temporary < 0 || results.temporary > 64) {
    throw new Error('Unexpected forwarding resources after cleanup')
  }
}

export function checkSoakLog(text, env = process.env) {
  const { durationMs } = parseSoakArgs(['--release-gate'], env)
  let summary
  let minutes = 0
  let lastIteration = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('ROCKER_SOAK_')) continue
    if (summary) throw new Error('Unexpected evidence after SSH summary')
    const match = /^ROCKER_SOAK_(PROGRESS|SUMMARY)=(.+)$/.exec(line)
    if (!match) throw new Error('Unexpected SSH soak record')
    const record = JSON.parse(match[2])
    if (!record || typeof record !== 'object') throw new Error('Invalid SSH soak record')
    if (match[1] === 'SUMMARY') {
      summary = record
      continue
    }
    checkCycle(record, record.forwarding, record.results)
    minutes++
    if (!positive(record.elapsedMs) || Math.floor(record.elapsedMs / 60_000) !== minutes ||
        record.iterations <= lastIteration || !positive(record.memory?.rss)) {
      throw new Error(`Missing or invalid SSH progress at minute ${minutes}`)
    }
    lastIteration = record.iterations
  }
  if (summary?.durationMs !== durationMs || minutes * 60_000 !== durationMs) {
    throw new Error(`Expected one complete ${durationMs}ms SSH soak log`)
  }
  checkCycle(summary, summary.finalForwarding, summary.finalResults)
  if (summary.finalResourcesAtBaseline !== true || summary.iterations < Math.max(2, lastIteration)) {
    throw new Error('Incomplete SSH cleanup or iteration count')
  }
  // Progress is sampled after cleanup; only the per-cycle medians define the RSS gate.
  const { baseline, final } = summary.rssMedians ?? {}
  if (durationMs === DEFAULT_SOAK_DURATION_MS) {
    if (!positive(baseline) || !positive(final) || final / baseline !== summary.finalRssGrowthRatio || final / baseline > 1.25) {
      throw new Error('Missing, inconsistent or excessive SSH RSS growth')
    }
  } else if (baseline !== null || final !== null || summary.finalRssGrowthRatio !== null) {
    throw new Error('Short SSH checks cannot establish RSS growth')
  }
  checkCycleMemory(summary)
  return summary
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Expected a single SSH soak log')
  const { durationMs, iterations, finalRssGrowthRatio } = checkSoakLog(readFileSync(process.argv[2], 'utf8'))
  console.log('SSH soak log verified:', { durationMs, iterations, finalRssGrowthRatio })
}
