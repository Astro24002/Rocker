import { performance } from "node:perf_hooks"
import { TEST_PASSWORD, TEST_USERNAME } from "./test-fixtures/ssh-server"
import { createSoakFixture, type SoakFixture } from "./test-fixtures/soak-fixture"
import {
  SshConnectionManager,
  type ResolvedConnectionRequest,
  type RetryScheduler
} from "./connection-manager"
import { TerminalSessionManager } from "./terminal-session-manager"
import { ForwardingManager } from "../ports/forwarding-manager"
import {
  runtimeResourcesAtBaseline,
  type ForwardingResourceSnapshot,
  type RuntimeResourceSnapshot,
} from "../runtime/resource-snapshot"
import type { RuntimeOwner } from "../runtime/owner"
import type { RemoteExecOptions } from "./types"

const DEFAULT_DURATION_MS = 1_800_000
const MIN_DURATION_MS = 1_000
const CYCLE_TIMEOUT_MS = 10_000
const MAX_RETRY_DELAY_MS = 100
const owner: RuntimeOwner = { webContentsId: 9001, rendererGeneration: 1 }
const soakExecOptions: RemoteExecOptions = { timeoutMs: 8_000, maxOutputBytes: 1_024 }

export interface TerminalSoakOptions {
  isolateFixture?: boolean
  durationMs?: number
  cycleTimeoutMs?: number
  now?: () => number
  rss?: () => number
  onProgress?: (progress: {
    mode: TerminalSoakSummary["mode"]
    elapsedMs: number; iterations: number; failures: number; reconnects: number
    memory: NodeJS.MemoryUsage
    fixtureMemory?: NodeJS.MemoryUsage
    forwarding: ForwardingResourceSnapshot
    results: ReturnType<ForwardingManager["resultCounts"]>
    ptyRequests: number; ptyResizes: number
  }) => void
}

interface MemoryWindow {
  samples: number
  medians: NodeJS.MemoryUsage
}

interface SoakMemorySummary {
  cycleMemory: { initial: MemoryWindow | null; baseline: MemoryWindow | null; final: MemoryWindow | null }
  rssMedians: { baseline: number | null; final: number | null }
}

export interface TerminalSoakSummary extends SoakMemorySummary {
  mode: "shared" | "isolated-diagnostic"
  finalMemory: NodeJS.MemoryUsage
  fixture?: { pid: number; memory: NodeJS.MemoryUsage } & SoakMemorySummary
  durationMs: number
  iterations: number
  failures: number
  reconnects: number
  maximumResources: RuntimeResourceSnapshot
  finalForwarding: ForwardingResourceSnapshot
  finalResults: ReturnType<ForwardingManager["resultCounts"]>
  finalResourcesAtBaseline: boolean
  finalRssGrowthRatio: number | null
}

interface SoakTerminalEvent {
  kind: "output" | "state"
  sessionId?: string
  channelGeneration?: number
  state?: string
  notice?: string
}

export async function runTerminalSoak(options: TerminalSoakOptions = {}): Promise<TerminalSoakSummary> {
  const durationMs = normalizeDuration(options.durationMs ?? DEFAULT_DURATION_MS)
  const cycleTimeoutMs = normalizeCycleTimeout(options.cycleTimeoutMs ?? CYCLE_TIMEOUT_MS)
  const now = options.now ?? (() => performance.timeOrigin + performance.now())
  const startedAt = now()
  const mode = options.isolateFixture ? "isolated-diagnostic" : "shared"
  const fixture = await createSoakFixture(mode === "isolated-diagnostic")
  let finalFixture: Awaited<ReturnType<SoakFixture["close"]>>
  const fixtureSamples = createSoakMemoryTracker(durationMs)
  const scheduler = new AcceleratedRetryScheduler()
  const trustedFingerprints = new Set<string>()
  const resolved: ResolvedConnectionRequest = {
    host: "127.0.0.1",
    port: fixture.port,
    username: TEST_USERNAME,
    authMethod: "password",
    password: TEST_PASSWORD,
    readyTimeoutMs: 2_000,
    securityContextKey: "terminal-soak"
  }
  const connections = new SshConnectionManager({
    scheduler,
    random: () => 0.5,
    maxRetryAttempts: Number.POSITIVE_INFINITY,
    resolve: async () => resolved,
    inspectHostKey: async (_request, fingerprint) => trustedFingerprints.has(fingerprint)
      ? { status: "match" as const, fingerprint }
      : { status: "unknown" as const, fingerprint },
    promptForHostKey: async () => true,
    trustHostKey: async (_host, _port, fingerprint) => { trustedFingerprints.add(fingerprint) },
  })
  const sessions = new TerminalSessionManager({ connections })
  const forwarding = new ForwardingManager(connections, { onEvent: () => observe() })
  const terminalEvents: SoakTerminalEvent[] = []
  const unsubscribeSessions = sessions.onEvent(({ event }) => {
    if (event.kind === "output") {
      sessions.ackOutput(event.packet.sessionId, event.packet.channelGeneration, event.packet.sequence)
      terminalEvents.push({ kind: event.kind, sessionId: event.packet.sessionId, channelGeneration: event.packet.channelGeneration })
    } else if (event.kind === 'state') {
      terminalEvents.push({ kind: event.kind, sessionId: event.sessionId, channelGeneration: event.channelGeneration, state: event.state, notice: event.notice })
    }
    observe()
  })
  let reconnects = 0
  let iterations = 0
  let failures = 0
  let nextReport = 60_000
  const samples = createSoakMemoryTracker(durationMs)
  let maximumResources = emptyRuntimeResources()

  const observe = (): void => {
    maximumResources = maxRuntimeResources(maximumResources, {
      connection: connections.resourceSnapshot(),
      terminal: sessions.resourceSnapshot(),
      forwarding: forwarding.resourceSnapshot()
    })
  }
  const connectionUnsubscribe = connections.onEvent((event) => {
    if (event.kind === "ready" && event.transportGeneration > 1) reconnects += 1
    observe()
  })

  try {
    while (iterations < 2 || now() - startedAt < durationMs) {
      // Keep only this cycle's test observations; never clear the managers under test.
      terminalEvents.length = 0
      await fixture.reset()
      iterations += 1
      try {
        await runCycle({ fixture, connections, sessions, forwarding, terminalEvents, cycleTimeoutMs }, iterations)
      } catch {
        failures += 1
      }
      observe()
      const sampleTime = Math.max(0, now() - startedAt)
      const usage = process.memoryUsage()
      if (options.rss) usage.rss = options.rss()
      samples.record(sampleTime, usage)
      if (options.isolateFixture) {
        const { memory } = await fixture.snapshot()
        if (!memory) throw new Error("Missing isolated fixture memory")
        fixtureSamples.record(sampleTime, memory)
      }
      await releaseOwnerResources({ fixture, connections, sessions, forwarding, cycleTimeoutMs, observe })
      observe()
      const elapsedMs = Math.round(now() - startedAt)
      if (elapsedMs >= nextReport) {
        const server = await fixture.snapshot()
        options.onProgress?.({
          mode, elapsedMs, iterations, failures, reconnects,
          memory: process.memoryUsage(), fixtureMemory: server.memory, forwarding: forwarding.resourceSnapshot(),
          results: forwarding.resultCounts(), ptyRequests: server.ptyRequests, ptyResizes: server.ptyResizes
        })
        nextReport += 60_000
      }
    }
  } finally {
    unsubscribeSessions()
    connectionUnsubscribe()
    await releaseOwnerResources({ fixture, connections, sessions, forwarding, cycleTimeoutMs, observe }).catch(() => { failures += 1 })
    scheduler.cancelAll()
    finalFixture = await fixture.close()
  }

  const finalResources = {
    connection: connections.resourceSnapshot(),
    terminal: sessions.resourceSnapshot(),
    forwarding: forwarding.resourceSnapshot()
  }
  const finalResourcesAtBaseline = runtimeResourcesAtBaseline(finalResources) &&
    Object.values(finalFixture.resources).every(value => value === 0)
  const { rssMedians, cycleMemory } = samples.summary()
  const finalRssGrowthRatio = rssMedians.baseline !== null && rssMedians.final !== null && rssMedians.baseline > 0
    ? rssMedians.final / rssMedians.baseline
    : null

  return {
    mode,
    finalMemory: process.memoryUsage(),
    fixture: finalFixture.pid && finalFixture.memory ? {
      pid: finalFixture.pid, memory: finalFixture.memory, ...fixtureSamples.summary()
    } : undefined,
    durationMs,
    iterations,
    failures,
    reconnects,
    maximumResources,
    finalForwarding: finalResources.forwarding,
    finalResults: forwarding.resultCounts(),
    finalResourcesAtBaseline,
    finalRssGrowthRatio,
    cycleMemory,
    rssMedians
  }
}

interface CycleContext {
  fixture: SoakFixture
  connections: SshConnectionManager
  sessions: TerminalSessionManager
  forwarding: ForwardingManager
  terminalEvents: SoakTerminalEvent[]
  cycleTimeoutMs: number
}

async function runCycle(context: CycleContext, iteration: number): Promise<void> {
  const firstSessionId = sessionId(iteration, 1)
  const secondSessionId = sessionId(iteration, 2)
  const first = await context.sessions.open({ sessionId: firstSessionId, hostId: "fixture", cols: 100, rows: 30, owner })
  const second = await context.sessions.open({ sessionId: secondSessionId, hostId: "fixture", cols: 100, rows: 30, owner })
  context.sessions.write(first.sessionId, first.channelGeneration, `soak-${iteration}-first\n`)
  context.sessions.write(second.sessionId, second.channelGeneration, `soak-${iteration}-second\n`)
  context.sessions.resize(first.sessionId, first.channelGeneration, { cols: 120, rows: 40 })
  const boundedExecOutput = await context.sessions.exec(second.sessionId, "true", soakExecOptions)
  if (boundedExecOutput.trim() !== "ok") throw new Error("Bounded exec probe returned an unexpected response")

  const connectionId = context.sessions.connectionIdForSession(first.sessionId)
  if (!connectionId) throw new Error("Soak session did not retain its connection")
  const forward = await context.forwarding.start(connectionId, {
    localAddress: "127.0.0.1",
    localPort: 0,
    remoteAddress: "127.0.0.1",
    remotePort: context.fixture.port
  }, owner)

  await context.fixture.dropTransports()
  await waitFor(() => hasTerminalState(context.terminalEvents, first.sessionId, "reconnecting") &&
    hasTerminalState(context.terminalEvents, second.sessionId, "reconnecting"), context.cycleTimeoutMs)
  await waitFor(() => hasReconnectedTerminal(context.terminalEvents, first.sessionId) &&
    hasReconnectedTerminal(context.terminalEvents, second.sessionId), context.cycleTimeoutMs)
  await waitFor(() => context.forwarding.get(forward.id)?.status === "forwarding", context.cycleTimeoutMs)

  await context.forwarding.stop(forward.id)
  await context.sessions.close(first.sessionId)
  await context.sessions.releaseOwner(owner)
}

async function releaseOwnerResources(context: {
  connections: SshConnectionManager
  sessions: TerminalSessionManager
  forwarding: ForwardingManager
  fixture: SoakFixture
  cycleTimeoutMs: number
  observe: () => void
}): Promise<void> {
  await context.forwarding.releaseOwner(owner)
  await context.sessions.releaseOwner(owner)
  await context.connections.releaseOwner(owner)
  try {
    await waitFor(async () => {
      context.observe()
      const clientIdle = runtimeResourcesAtBaseline({
        connection: context.connections.resourceSnapshot(),
        terminal: context.sessions.resourceSnapshot(),
        forwarding: context.forwarding.resourceSnapshot()
      })
      return clientIdle && Object.values((await context.fixture.snapshot()).resources).every(value => value === 0)
    }, context.cycleTimeoutMs)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "Resource cleanup timed out"}: ${JSON.stringify({
      connection: context.connections.resourceSnapshot(),
      terminal: context.sessions.resourceSnapshot(),
      forwarding: context.forwarding.resourceSnapshot(),
      fixture: (await context.fixture.snapshot()).resources
    })}`)
  }
}

class AcceleratedRetryScheduler implements RetryScheduler {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()

  public schedule(delayMs: number, action: () => void): number {
    let timer: ReturnType<typeof setTimeout>
    timer = setTimeout(() => {
      this.timers.delete(timer)
      action()
    }, Math.min(Math.max(0, delayMs), MAX_RETRY_DELAY_MS))
    this.timers.add(timer)
    return timer as unknown as number
  }

  public cancel(id: number): void {
    const timer = id as unknown as ReturnType<typeof setTimeout>
    clearTimeout(timer)
    this.timers.delete(timer)
  }

  public cancelAll(): void {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
}

export function createSoakMemoryTracker(durationMs: number) {
  const initial: NodeJS.MemoryUsage[] = []
  const baseline: NodeJS.MemoryUsage[] = []
  const final: NodeJS.MemoryUsage[] = []
  return {
    record(elapsedMs: number, usage: NodeJS.MemoryUsage): void {
      if (elapsedMs > durationMs) return
      if (elapsedMs < 300_000) initial.push(usage)
      if (durationMs < 600_000) return
      if (elapsedMs >= 300_000 && elapsedMs < 600_000) baseline.push(usage)
      if (elapsedMs >= durationMs - 300_000) final.push(usage)
    },
    summary(): SoakMemorySummary {
      // Calculate only after the run. Post-cleanup minute snapshots never enter these windows.
      const cycleMemory = { initial: summarize(initial), baseline: summarize(baseline), final: summarize(final) }
      return {
        cycleMemory,
        rssMedians: {
          baseline: cycleMemory.baseline?.medians.rss ?? null,
          final: cycleMemory.final?.medians.rss ?? null
        }
      }
    }
  }
}

function hasTerminalState(events: SoakTerminalEvent[], sessionId: string, state: string): boolean {
  return events.some((event) => event.kind === "state" && event.sessionId === sessionId && event.state === state)
}

function hasReconnectedTerminal(events: SoakTerminalEvent[], sessionId: string): boolean {
  return events.some((event) => event.kind === "state" && event.sessionId === sessionId && event.state === "connected" && event.notice === "reconnected" && (event.channelGeneration ?? 0) >= 2)
}

function summarize(samples: NodeJS.MemoryUsage[]): MemoryWindow | null {
  if (!samples.length) return null
  const median = (field: keyof NodeJS.MemoryUsage): number => {
    const sorted = samples.map(sample => sample[field]).sort((a, b) => a - b)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  }
  return {
    samples: samples.length,
    medians: {
      rss: median("rss"), heapTotal: median("heapTotal"), heapUsed: median("heapUsed"),
      external: median("external"), arrayBuffers: median("arrayBuffers")
    }
  }
}

function emptyRuntimeResources(): RuntimeResourceSnapshot {
  return {
    connection: { connections: 0, leases: 0, readyWaiters: 0, retryTimers: 0, connectingTransports: 0, pendingRequests: 0 },
    terminal: { sessions: 0, channels: 0, outputPumps: 0, activeAttempts: 0, recoveryWaiters: 0, queuedShells: 0 },
    forwarding: { forwards: 0, listeners: 0, activationTasks: 0 }
  }
}

function maxRuntimeResources(current: RuntimeResourceSnapshot, next: RuntimeResourceSnapshot): RuntimeResourceSnapshot {
  return {
    connection: maxRecord(current.connection, next.connection),
    terminal: maxRecord(current.terminal, next.terminal),
    forwarding: maxRecord(current.forwarding, next.forwarding)
  }
}

function maxRecord<T extends object>(current: T, next: T): T {
  const result = { ...current }
  for (const key of Object.keys(current)) {
    const left = (current as Record<string, unknown>)[key]
    const right = (next as Record<string, unknown>)[key]
    if (typeof left === "number" && typeof right === "number") {
      (result as Record<string, unknown>)[key] = Math.max(left, right)
    }
  }
  return result
}

function normalizeDuration(value: number): number {
  if (!Number.isSafeInteger(value) || value < MIN_DURATION_MS) throw new Error(`Soak duration must be at least ${MIN_DURATION_MS}ms`)
  return value
}

function normalizeCycleTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 100) throw new Error("Soak cycle timeout is invalid")
  return value
}

function sessionId(iteration: number, slot: number): string {
  const value = Math.max(1, iteration * 2 + slot).toString(16).padStart(12, "0")
  return `00000000-0000-4000-8000-${value}`
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for terminal soak event")
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}
