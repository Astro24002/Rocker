import { EventEmitter } from "node:events"
import type { Client, ConnectConfig, HostFingerprintVerifier } from "ssh2"
import { describe, expect, it, vi } from "vitest"
import { ConnectionResolutionError, SshConnectionManager, type RetryScheduler } from "./connection-manager"
import { TerminalSessionManager } from "./terminal-session-manager"
import type { OwnedTerminalSessionEvent } from "./types"
import type { RuntimeOwner } from "../runtime/owner"

const owner7: RuntimeOwner = { webContentsId: 7, rendererGeneration: 1 }
const owner8: RuntimeOwner = { webContentsId: 8, rendererGeneration: 1 }

describe("TerminalSessionManager", () => {
  it.each([true,false])('uses the requested PTY and respects OS detection=%s', async detectHostOs => {
    const {sessions, transport, shellFactory, events} = createSessionHarness({detectHostOs})
    const probe = vi.spyOn(transport.connections,'execOnConnection').mockResolvedValue('ID=ubuntu\nID_LIKE=debian')
    const sessionId = '11111111-1111-4111-8111-111111111111'
    await sessions.open({sessionId,hostId:'host-a',cols:80,rows:24,owner:owner7})
    expect(shellFactory.started[0]).toMatchObject({term:'vt100'})
    expect(probe).toHaveBeenCalledTimes(detectHostOs ? 1 : 0)
    expect(events.filter(e=>e.kind==='platform')).toEqual(detectHostOs ? [{kind:'platform',sessionId,channelGeneration:1,platform:'ubuntu'}] : [])
    await sessions.close(sessionId)
  })

  it.each(['/bin/fish', '/bin/sh'])('falls back to a regular PTY for unsupported shells or denied exec: %s', async shell => {
    const { sessions, transport, channels, shellFactory } = createSessionHarness({ initialDirectory: '/srv/example' })
    const probe = vi.spyOn(transport.connections, 'execOnConnection').mockResolvedValue(shell)
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const info = await sessions.open({ sessionId, hostId: 'host-a', cols: 80, rows: 24, owner: owner7 })
    expect(info.state).toBe('connected')
    expect(probe).toHaveBeenCalledOnce()
    expect(transport.execDenied).toHaveBeenCalledTimes(shell === '/bin/sh' ? 1 : 0)
    expect(shellFactory.started).toHaveLength(1)
    expect(channels.get(1)?.write).not.toHaveBeenCalled()
    await sessions.close(sessionId)
  })

  it("rejects stale, noisy and failed terminal directory probes without writing to the PTY", async () => {
    const { sessions } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 80, rows: 24, owner: owner7 })
    const exec = vi.spyOn(sessions, "exec")
    await expect(sessions.terminalDirectory(sessionId, 2)).resolves.toBeUndefined()
    expect(exec).not.toHaveBeenCalled()
    exec.mockResolvedValueOnce("/opt/with spaces\0")
    await expect(sessions.terminalDirectory(sessionId, 1)).resolves.toBe("/opt/with spaces")
    for (const output of ["", "welcome\n/tmp\0", "/tmp", "/tmp\0/etc\0", "/tmp/../etc\0", "/tmp\n\0", "/tmp (deleted)\0"]) {
      exec.mockResolvedValueOnce(output)
      await expect(sessions.terminalDirectory(sessionId, 1)).resolves.toBeUndefined()
    }
    exec.mockRejectedValueOnce(new Error("exec disabled"))
    await expect(sessions.terminalDirectory(sessionId, 1)).resolves.toBeUndefined()
    exec.mockImplementationOnce(async () => {
      await sessions.close(sessionId)
      return "/old\0"
    })
    await expect(sessions.terminalDirectory(sessionId, 1)).resolves.toBeUndefined()
  })

  it("returns count-only resources and returns to baseline after closing a session", async () => {
    const { sessions } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"

    expect(sessions.resourceSnapshot()).toEqual({
      sessions: 0,
      channels: 0,
      outputPumps: 0,
      activeAttempts: 0,
      recoveryWaiters: 0,
      queuedShells: 0
    })

    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    expect(sessions.resourceSnapshot()).toMatchObject({ sessions: 1, channels: 1, outputPumps: 1 })

    await sessions.close(sessionId)
    expect(sessions.resourceSnapshot()).toEqual({
      sessions: 0,
      channels: 0,
      outputPumps: 0,
      activeAttempts: 0,
      recoveryWaiters: 0,
      queuedShells: 0
    })
  })

  it("opens a PTY, forwards raw output packets, and closes an explicit session", async () => {
    const { sessions, channels, events } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"

    const info = await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    channels.get(1)!.emitter.emit("data", Buffer.from([0xe4, 0xb8, 0xad]))

    expect(info).toMatchObject({ sessionId, hostId: "host-a", channelGeneration: 1, state: "connected" })
    expect(events.at(-1)).toMatchObject({
      kind: "output",
      packet: { sessionId, channelGeneration: 1, sequence: 1, bytes: new Uint8Array([0xe4, 0xb8, 0xad]) }
    })

    await sessions.close(sessionId)
    expect(channels.get(1)?.close).toHaveBeenCalledOnce()
    expect(events.at(-1)).toMatchObject({ kind: "state", sessionId, state: "closing", channelGeneration: 1 })
  })

  it("reports the owner only while a logical session remains open", async () => {
    const { sessions } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })

    expect(sessions.ownerForSession(sessionId)).toEqual(owner7)
    await sessions.close(sessionId)
    expect(sessions.ownerForSession(sessionId)).toBeUndefined()
  })

  it("releases only the matching runtime owner before broad webContents cleanup", async () => {
    const { sessions, ownedEvents } = createSessionHarness()
    const ownerV1: RuntimeOwner = { webContentsId: 7, rendererGeneration: 1 }
    const ownerV2: RuntimeOwner = { webContentsId: 7, rendererGeneration: 2 }
    const sessionId = "11111111-1111-4111-8111-111111111111"

    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: ownerV2 })

    expect(sessions.ownerForSession(sessionId)).toEqual(ownerV2)
    expect(ownedEvents.at(-1)?.owner).toEqual(ownerV2)
    await sessions.releaseOwner(ownerV1)
    expect(sessions.ownerForSession(sessionId)).toEqual(ownerV2)
    await sessions.releaseWebContents(7)
    expect(sessions.ownerForSession(sessionId)).toBeUndefined()
  })

  it("opens a fresh PTY generation for every recovered logical session", async () => {
    const { sessions, transport, retryScheduler, events } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    transport.dropUnexpectedly()
    await retryScheduler.runNext()

    expect(events.filter((event) => event.kind === "state" && event.state === "connected")).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ kind: "state", sessionId, channelGeneration: 2, notice: "reconnected" })
  })

  it("retries the shared transport immediately after desktop resume", async () => {
    const { sessions, transport, retryScheduler, channels } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    transport.dropUnexpectedly()

    sessions.retryAfterResume()

    await waitFor(() => channels.has(2))
    expect(retryScheduler.pendingTimers()).toHaveLength(0)
  })

  it("does not invalidate a ready shell when desktop resume fires during runtime recovery", async () => {
    const { sessions, transport, retryScheduler, shellFactory, channels, events } = createSessionHarness({ deferShellCallbacks: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const initial = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await waitFor(() => shellFactory.started.length === 1)
    shellFactory.settleNext()
    await initial
    transport.dropUnexpectedly()
    await retryScheduler.runNext()
    await waitFor(() => shellFactory.started.length === 2)

    sessions.retryAfterResume()
    shellFactory.settleNext()
    await waitFor(() => events.some((event) => event.kind === "state" && event.state === "connected" && event.channelGeneration === 2))

    expect(events.some((event) => event.kind === "state" && event.state === "restoring")).toBe(false)
    expect(events.at(-1)).toMatchObject({ kind: "state", state: "connected", notice: "reconnected", channelGeneration: 2 })
    expect(channels.get(2)!.end).not.toHaveBeenCalled()
  })

  it("starts a workspace-restored session as restoring before its new shell opens", async () => {
    const { sessions, events } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"

    const opened = await sessions.open({
      sessionId,
      hostId: "host-a",
      cols: 120,
      rows: 40,
      owner: owner7,
      restorePriority: "active"
    })

    expect(events[0]).toMatchObject({ kind: "state", state: "restoring", channelGeneration: 0 })
    expect(events.at(-1)).toMatchObject({
      kind: "state",
      state: "connected",
      channelGeneration: 1,
      notice: "restored-new-shell"
    })
    expect(opened.state).toBe("connected")
  })

  it("retains a session and emits an error when initial and manual connection attempts fail", async () => {
    const authenticationError = new ConnectionResolutionError("Authentication rejected", "authentication")
    const { sessions, events, channels } = createSessionHarness({ resolveFailures: [authenticationError, authenticationError] })
    const sessionId = "11111111-1111-4111-8111-111111111111"

    await expect(sessions.open({
      sessionId,
      hostId: "host-a",
      cols: 120,
      rows: 40,
      owner: owner7,
      restorePriority: "active"
    })).rejects.toThrow("Authentication rejected")
    expect(events.at(-1)).toMatchObject({ kind: "state", state: "error", reason: "authentication" })

    await expect(sessions.reconnect(sessionId)).rejects.toThrow("Authentication rejected")
    expect(events.at(-1)).toMatchObject({ kind: "state", state: "error", reason: "authentication" })

    await sessions.reconnect(sessionId)
    expect(channels).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ kind: "state", state: "connected", notice: "reconnected" })
  })

  it('ends a cancelled login challenge on both open and manual retry without closing the session', async () => {
    const cancelled = new ConnectionResolutionError('SSH interaction cancelled', 'cancelled')
    const { sessions, events, transport } = createSessionHarness({ resolveFailures: [cancelled, cancelled] })
    const sessionId = '11111111-1111-4111-8111-111111111111'
    try {
      for (const attempt of [1, 2]) {
        const pending = attempt === 1
          ? sessions.open({ sessionId, hostId: 'host-a', cols: 80, rows: 24, owner: owner7 })
          : sessions.reconnect(sessionId)
        await expect(pending).rejects.toMatchObject({ reason: 'cancelled' })
        expect(events.at(-1)).toMatchObject({ kind: 'state', state: 'disconnected', reason: 'cancelled' })
        expect(events.filter(e => e.kind === 'state' && e.state === 'disconnected')).toHaveLength(attempt)
        expect(sessions.activeSessions()).toEqual([])
        expect(sessions.resourceSnapshot()).toMatchObject({ sessions: 1, activeAttempts: 0, recoveryWaiters: 0 })
        expect(transport.connections.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0, retryTimers: 0 })
      }
      await sessions.reconnect(sessionId)
      expect(events.at(-1)).toMatchObject({ kind: 'state', state: 'connected' })
    } finally { await sessions.close(sessionId) }
  })

  it("releases a lease acquired after its logical session was closed", async () => {
    const { sessions, transport } = createSessionHarness({ deferConnectionResolution: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await transport.waitForConnectionResolution()

    await sessions.close(sessionId)
    transport.releaseConnectionResolution()

    await expect(opening).rejects.toThrow("Terminal session is closed")
    expect(transport.clients).toHaveLength(0)
  })

  it("ignores a stale shell close after an unexpected transport loss", async () => {
    const { sessions, transport, retryScheduler, channels, events } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })

    transport.dropUnexpectedly()
    channels.get(1)!.emitClose()
    await retryScheduler.runNext()

    expect(events.filter((event) => event.kind === "state" && event.state === "connected")).toHaveLength(2)
  })

  it("waits for recovery when the initial shell callback loses its transport", async () => {
    const { sessions, transport, shellFactory, channels, retryScheduler, events } = createSessionHarness({ deferShellCallbacks: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await waitFor(() => shellFactory.started.length === 1)

    transport.dropUnexpectedly()
    shellFactory.settleNext()
    await retryScheduler.runNext()
    await waitFor(() => shellFactory.started.length === 2)
    shellFactory.settleNext()

    expect(channels.get(1)!.end).toHaveBeenCalledOnce()
    await expect(opening).resolves.toMatchObject({ sessionId, channelGeneration: 1, state: "connected" })
    expect(events.at(-1)).toMatchObject({ kind: "state", state: "connected", channelGeneration: 1 })
  })

  it("waits for recovery when a stale shell callback reports an error", async () => {
    const { sessions, transport, shellFactory, retryScheduler, events } = createSessionHarness({ deferShellCallbacks: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await waitFor(() => shellFactory.started.length === 1)

    transport.dropUnexpectedly()
    await retryScheduler.runNext()
    shellFactory.failNext(new Error("SSH shell channel was not opened"))
    await waitFor(() => shellFactory.started.length === 2)
    shellFactory.settleNext()

    await expect(opening).resolves.toMatchObject({ sessionId, channelGeneration: 1, state: "connected" })
    expect(events.filter((event) => event.kind === "state" && event.state === "connected")).toHaveLength(1)
  })

  it("ends a late stale shell channel without installing its output pump", async () => {
    const { sessions, transport, shellFactory, retryScheduler, channels, events } = createSessionHarness({ deferShellCallbacks: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await waitFor(() => shellFactory.started.length === 1)

    transport.dropUnexpectedly()
    await retryScheduler.runNext()
    shellFactory.settleNext()
    await waitFor(() => shellFactory.started.length === 2)

    expect(channels.get(1)!.end).toHaveBeenCalledOnce()
    channels.get(1)!.emitter.emit("data", Buffer.from("stale output"))
    expect(events.some((event) => event.kind === "output" && new TextDecoder().decode(event.packet.bytes).includes("stale output"))).toBe(false)

    shellFactory.settleNext()
    await expect(opening).resolves.toMatchObject({ sessionId, channelGeneration: 1, state: "connected" })
    channels.get(2)!.emitter.emit("data", Buffer.from("recovered output"))
    expect(events.some((event) => event.kind === "output" && new TextDecoder().decode(event.packet.bytes).includes("recovered output"))).toBe(true)
  })

  it("rejects input, resize, and acknowledgement from a prior channel generation", async () => {
    const { sessions, channels } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })

    sessions.write(sessionId, 0, "stale")
    sessions.resize(sessionId, 0, { cols: 80, rows: 24 })
    sessions.ackOutput(sessionId, 0, 1)

    expect(channels.get(1)!.write).not.toHaveBeenCalled()
    expect(channels.get(1)!.setWindow).not.toHaveBeenCalled()
    expect(channels.get(1)!.pause).not.toHaveBeenCalled()
  })

  it("releases its terminal lease after a normal shell-channel close", async () => {
    const { sessions, channels, events, retryScheduler, transport } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    channels.get(1)!.emitClose()

    expect(events.at(-1)).toMatchObject({ kind: "state", state: "disconnected", reason: "channel-ended" })
    expect(retryScheduler.pendingTimers()).toHaveLength(0)
    await waitFor(() => transport.clients[0]?.end.mock.calls.length === 1)

    transport.dropUnexpectedly()

    expect(retryScheduler.pendingTimers()).toHaveLength(0)
  })

  it("keeps shared recovery alive when one session cancels reconnect", async () => {
    const { sessions, transport, retryScheduler, channels } = createSessionHarness()
    const first = "11111111-1111-4111-8111-111111111111"
    const second = "22222222-2222-4222-8222-222222222222"
    await sessions.open({ sessionId: first, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await sessions.open({ sessionId: second, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })

    transport.dropUnexpectedly()
    sessions.cancelReconnect(first)
    await retryScheduler.runNext()

    expect(channels.has(3)).toBe(true)
    expect(channels.has(4)).toBe(false)
  })

  it("cancels a deferred initial acquire before it resolves and retains the session for retry", async () => {
    const { sessions, transport, events } = createSessionHarness({ deferConnectionResolution: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    let openingSettled = false
    void opening.then(() => { openingSettled = true }, () => { openingSettled = true })
    await transport.waitForAcquire()

    sessions.cancelReconnect(sessionId)
    sessions.cancelReconnect(sessionId)
    await flush()

    try {
      expect(transport.acquireSignals[0]?.aborted).toBe(true)
      expect(openingSettled).toBe(true)
      await expect(opening).rejects.toMatchObject({
        name: "ConnectionFailureError",
        message: "Terminal connection was cancelled",
        reason: "cancelled"
      })
      expect(events.filter((event) => event.kind === "state" && event.state === "disconnected" && event.reason === "cancelled")).toHaveLength(1)
      expect(sessions.ownerForSession(sessionId)).toEqual(owner7)
    } finally {
      transport.releaseConnectionResolution()
      await opening.catch(() => undefined)
    }

    await sessions.reconnect(sessionId)
    expect(sessions.ownerForSession(sessionId)).toEqual(owner7)
  })

  it("cancels a deferred manual retry before acquisition resolves and preserves prior output", async () => {
    const { sessions, transport, channels, events } = createSessionHarness({ deferEachConnectionResolution: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const initial = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await transport.waitForAcquire(1)
    transport.resolveNextConnection()
    await initial
    channels.get(1)!.emitter.emit("data", Buffer.from("before cancellation"))
    transport.dropUnexpectedly()
    sessions.cancelReconnect(sessionId)

    const retry = sessions.reconnect(sessionId)
    let retrySettled = false
    void retry.then(() => { retrySettled = true }, () => { retrySettled = true })
    await transport.waitForAcquire(2)
    sessions.cancelReconnect(sessionId)
    sessions.cancelReconnect(sessionId)
    await flush()

    try {
      expect(transport.acquireSignals[1]?.aborted).toBe(true)
      expect(retrySettled).toBe(true)
      await expect(retry).rejects.toMatchObject({
        name: "ConnectionFailureError",
        message: "Terminal connection was cancelled",
        reason: "cancelled"
      })
      expect(events.some((event) => event.kind === "output" && new TextDecoder().decode(event.packet.bytes) === "before cancellation")).toBe(true)
      expect(sessions.ownerForSession(sessionId)).toEqual(owner7)
    } finally {
      transport.resolveNextConnection()
      await retry.catch(() => undefined)
    }
  })

  it("cancels a deferred acquire before close removes the logical session", async () => {
    const { sessions, transport, events } = createSessionHarness({ deferConnectionResolution: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    let openingSettled = false
    void opening.then(() => { openingSettled = true }, () => { openingSettled = true })
    await transport.waitForAcquire()

    const closing = sessions.close(sessionId)
    await closing

    try {
      expect(transport.acquireSignals[0]?.aborted).toBe(true)
      expect(openingSettled).toBe(true)
      await expect(opening).rejects.toThrow("Terminal session is closed")
      expect(sessions.ownerForSession(sessionId)).toBeUndefined()
      expect(events.filter((event) => event.kind === "state" && event.state === "closing")).toHaveLength(1)
    } finally {
      transport.releaseConnectionResolution()
      await opening.catch(() => undefined)
    }
  })

  it("cancels the original open while an older shell callback is still pending", async () => {
    const { sessions, transport, shellFactory, channels, events } = createSessionHarness({ deferShellCallbacks: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    let openingSettled = false
    void opening.then(() => { openingSettled = true }, () => { openingSettled = true })

    await waitFor(() => shellFactory.started.length === 1)
    transport.dropUnexpectedly()
    sessions.cancelReconnect(sessionId)
    await flush()

    expect(shellFactory.started).toHaveLength(1)

    expect(openingSettled).toBe(true)
    await expect(opening).rejects.toMatchObject({
      name: "ConnectionFailureError",
      message: "Terminal connection was cancelled",
      reason: "cancelled"
    })
    expect(events.filter((event) => event.kind === "state" && event.state === "disconnected" && event.reason === "cancelled")).toHaveLength(1)

    shellFactory.settleNext()
    await flush()
    expect(channels.get(1)!.end).toHaveBeenCalledOnce()
    expect(events.filter((event) => event.kind === "state" && event.reason === "cancelled")).toHaveLength(1)
  })

  it("does not tear down a healthy channel when a stale cancel-reconnect action arrives", async () => {
    const { sessions, channels } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })

    sessions.cancelReconnect(sessionId)
    sessions.write(sessionId, 1, "still-connected")

    expect(channels.get(1)!.end).not.toHaveBeenCalled()
    expect(channels.get(1)!.write).toHaveBeenCalledWith("still-connected")
  })

  it("does not reconnect a session whose PTY is already connected", async () => {
    const { sessions, channels } = createSessionHarness()
    const sessionId = "11111111-1111-4111-8111-111111111111"
    await sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })

    await expect(sessions.reconnect(sessionId)).rejects.toThrow("not reconnectable")

    expect(channels).toHaveLength(1)
    expect(channels.get(1)!.end).not.toHaveBeenCalled()
  })

  it("retains a cancelled connecting session for a later manual reconnect", async () => {
    const { sessions, transport, channels } = createSessionHarness({ deferConnectionResolution: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const opening = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await transport.waitForConnectionResolution()

    sessions.cancelReconnect(sessionId)
    transport.releaseConnectionResolution()
    await expect(opening).rejects.toMatchObject({
      name: "ConnectionFailureError",
      message: "Terminal connection was cancelled",
      reason: "cancelled"
    })

    await sessions.reconnect(sessionId)
    expect(channels).toHaveLength(1)
  })

  it("reports an error when an automatically recovered PTY cannot open", async () => {
    const { sessions, transport, retryScheduler, shellFactory, events } = createSessionHarness({ deferShellCallbacks: true })
    const sessionId = "11111111-1111-4111-8111-111111111111"
    const initial = sessions.open({ sessionId, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await waitFor(() => shellFactory.started.length === 1)
    shellFactory.settleNext()
    await initial

    transport.dropUnexpectedly()
    await retryScheduler.runNext()
    await waitFor(() => shellFactory.started.length === 2)
    shellFactory.failNext(new Error("PTY unavailable"))

    await waitFor(() => events.some((event) => event.kind === "state" && event.state === "error"))
    expect(events.at(-1)).toMatchObject({ kind: "state", state: "error" })
  })

  it("releases every session belonging to a closed owner", async () => {
    const { sessions, channels } = createSessionHarness()
    const owned = "11111111-1111-4111-8111-111111111111"
    const other = "22222222-2222-4222-8222-222222222222"
    await sessions.open({ sessionId: owned, hostId: "host-a", cols: 120, rows: 40, owner: owner7 })
    await sessions.open({ sessionId: other, hostId: "host-a", cols: 120, rows: 40, owner: owner8 })

    await sessions.releaseOwner(owner7)
    expect(channels.get(1)!.end).toHaveBeenCalledOnce()
    expect(channels.get(2)!.end).not.toHaveBeenCalled()
  })

  it("restores active sessions before background sessions with one shell in flight", async () => {
    const { sessions, shellFactory } = createSessionHarness({ deferShellCallbacks: true })
    const background = "11111111-1111-4111-8111-111111111111"
    const active = "22222222-2222-4222-8222-222222222222"
    const backgroundOpen = sessions.open({ sessionId: background, hostId: "host-a", cols: 120, rows: 40, owner: owner7, restorePriority: "background" })
    const activeOpen = sessions.open({ sessionId: active, hostId: "host-a", cols: 121, rows: 40, owner: owner7, restorePriority: "active" })

    await waitFor(() => shellFactory.started.length === 1)
    expect(shellFactory.started.map((entry) => entry.cols)).toEqual([121])
    shellFactory.settleNext()
    await waitFor(() => shellFactory.started.length === 2)
    expect(shellFactory.started.map((entry) => entry.cols)).toEqual([121, 120])
    shellFactory.settleNext()
    await Promise.all([backgroundOpen, activeOpen])
  })

  it("serializes active-priority acquisition and shell creation before background restoration", async () => {
    const { sessions, transport, shellFactory } = createSessionHarness({
      deferShellCallbacks: true,
      deferEachConnectionResolution: true
    })
    const background = "11111111-1111-4111-8111-111111111111"
    const active = "22222222-2222-4222-8222-222222222222"
    const backgroundOpen = sessions.open({ sessionId: background, hostId: "background-host", cols: 120, rows: 40, owner: owner7, restorePriority: "background" })
    const activeOpen = sessions.open({ sessionId: active, hostId: "active-host", cols: 121, rows: 40, owner: owner7, restorePriority: "active" })

    await waitFor(() => transport.connectionRequests.length === 1)
    expect(transport.connectionRequests).toEqual(["active-host"])
    transport.resolveNextConnection()
    await waitFor(() => shellFactory.started.length === 1)
    expect(shellFactory.started.map((entry) => entry.cols)).toEqual([121])
    expect(transport.connectionRequests).toEqual(["active-host"])

    shellFactory.settleNext()
    await waitFor(() => transport.connectionRequests.length === 2)
    expect(transport.connectionRequests).toEqual(["active-host", "background-host"])
    transport.resolveNextConnection()
    await waitFor(() => shellFactory.started.length === 2)
    shellFactory.settleNext()
    await Promise.all([backgroundOpen, activeOpen])
  })

  it("holds a background restore until its predeclared active session enters the queue", async () => {
    const { sessions, transport, shellFactory } = createSessionHarness({
      deferShellCallbacks: true,
      deferEachConnectionResolution: true
    })
    const background = "11111111-1111-4111-8111-111111111111"
    const active = "22222222-2222-4222-8222-222222222222"
    sessions.beginRestore(owner7, active)

    const backgroundOpen = sessions.open({
      sessionId: background,
      hostId: "background-host",
      cols: 120,
      rows: 40,
      owner: owner7,
      restorePriority: "background"
    })
    await flush()
    expect(transport.connectionRequests).toEqual([])

    const activeOpen = sessions.open({
      sessionId: active,
      hostId: "active-host",
      cols: 121,
      rows: 40,
      owner: owner7,
      restorePriority: "active"
    })
    await waitFor(() => transport.connectionRequests.length === 1)
    expect(transport.connectionRequests).toEqual(["active-host"])
    transport.resolveNextConnection()
    await waitFor(() => shellFactory.started.length === 1)
    shellFactory.settleNext()

    await waitFor(() => transport.connectionRequests.length === 2)
    expect(transport.connectionRequests).toEqual(["active-host", "background-host"])
    transport.resolveNextConnection()
    await waitFor(() => shellFactory.started.length === 2)
    shellFactory.settleNext()
    await Promise.all([backgroundOpen, activeOpen])
  })

  it("allows a restore batch to proceed when its active session is unavailable", async () => {
    const { sessions, transport, shellFactory } = createSessionHarness({
      deferShellCallbacks: true,
      deferEachConnectionResolution: true
    })
    const missingActive = "22222222-2222-4222-8222-222222222222"
    const background = "11111111-1111-4111-8111-111111111111"
    sessions.beginRestore(owner7, missingActive)
    const backgroundOpen = sessions.open({
      sessionId: background,
      hostId: "background-host",
      cols: 120,
      rows: 40,
      owner: owner7,
      restorePriority: "background"
    })
    await flush()
    expect(transport.connectionRequests).toEqual([])

    sessions.completeRestore(owner7)
    await waitFor(() => transport.connectionRequests.length === 1)
    transport.resolveNextConnection()
    await waitFor(() => shellFactory.started.length === 1)
    shellFactory.settleNext()
    await backgroundOpen
  })
})

interface FakeChannel {
  emitter: EventEmitter
  write: ReturnType<typeof vi.fn>
  setWindow: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  on: EventEmitter["on"]
  emitClose(): void
}

interface HarnessOptions {
  detectHostOs?: boolean
  initialDirectory?: string
  deferShellCallbacks?: boolean
  deferConnectionResolution?: boolean
  deferEachConnectionResolution?: boolean
  resolveFailures?: Error[]
}

function createSessionHarness(options: HarnessOptions = {}) {
  const events: OwnedTerminalSessionEvent["event"][] = []
  const ownedEvents: OwnedTerminalSessionEvent[] = []
  const channels = new Map<number, FakeChannel>()
  const shellFactory = createShellFactory(channels, options.deferShellCallbacks ?? false)
  const retryScheduler = createRetryScheduler()
  const transport = createTransport(
    shellFactory,
    retryScheduler,
    options.deferConnectionResolution ?? false,
    options.deferEachConnectionResolution ?? false,
    [...(options.resolveFailures ?? [])],
    options.initialDirectory
  )
  const sessions = new TerminalSessionManager({
    readPreferences: options.detectHostOs === undefined ? undefined : async () => ({terminalType:'vt100',detectHostOs:options.detectHostOs}),
    connections: transport.connections,
    onEvent: (event) => ownedEvents.push(event)
  })
  sessions.onEvent(({ event }) => events.push(event))
  return { sessions, transport, retryScheduler, events, ownedEvents, channels, shellFactory }
}

function createShellFactory(channels: Map<number, FakeChannel>, deferred: boolean) {
  const pending: Array<(error?: Error) => void> = []
  const started: Array<{ cols: number }> = []
  let nextGeneration = 1
  return {
    started,
    shell: (shellOptions: { cols: number }, callback: (error: Error | undefined, channel?: FakeChannel) => void) => {
      const generation = nextGeneration++
      const channel = createFakeChannel()
      channels.set(generation, channel)
      const start = (error?: Error) => callback(error, error ? undefined : channel)
      started.push({...shellOptions})
      if (deferred) pending.push(start)
      else queueMicrotask(start)
    },
    settleNext: () => pending.shift()?.(),
    failNext: (error: Error) => pending.shift()?.(error)
  }
}

function createFakeChannel(): FakeChannel {
  const emitter = new EventEmitter()
  return {
    emitter,
    write: vi.fn(),
    setWindow: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    end: vi.fn(),
    close: vi.fn(),
    on: emitter.on.bind(emitter),
    emitClose: () => emitter.emit("close")
  }
}

function createRetryScheduler() {
  const timers = new Map<number, () => void>()
  let nextId = 1
  return {
    schedule: (_delay: number, action: () => void) => {
      const id = nextId++
      timers.set(id, action)
      return id
    },
    cancel: (id: number) => timers.delete(id),
    pendingTimers: () => [...timers.keys()],
    runNext: async () => {
      const next = timers.entries().next().value as [number, () => void] | undefined
      if (!next) throw new Error("No retry timer is scheduled")
      timers.delete(next[0])
      next[1]()
      await waitFor(() => timers.size > 0 || true)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }
}

function createTransport(
  shellFactory: ReturnType<typeof createShellFactory>,
  retryScheduler: ReturnType<typeof createRetryScheduler>,
  deferConnectionResolution: boolean,
  deferEachConnectionResolution = false,
  resolveFailures: Error[] = [],
  initialDirectory?: string
) {
  const execDenied = vi.fn((_command: string, _options: unknown, done: (error: Error) => void) => done(new Error('exec denied')))
  const clients: Array<{ emitter: EventEmitter; end: ReturnType<typeof vi.fn> }> = []
  let releaseConnectionResolution: (() => void) | undefined
  let signalConnectionResolution: (() => void) | undefined
  const connectionResolution = new Promise<void>((resolve) => { releaseConnectionResolution = resolve })
  const connectionResolutionStarted = new Promise<void>((resolve) => { signalConnectionResolution = resolve })
  const connectionRequests: string[] = []
  const acquireSignals: Array<AbortSignal | undefined> = []
  const pendingConnectionResolutions: Array<() => void> = []
  const connections = new SshConnectionManager({
    createClient: () => {
      const emitter = new EventEmitter()
      const end = vi.fn()
      clients.push({ emitter, end })
      return {
        connect: (config: ConnectConfig) => {
          const verify = (accepted: boolean) => { if (accepted) emitter.emit("ready") }
          ;(config.hostVerifier as HostFingerprintVerifier)("fingerprint-a", verify)
        },
        exec: execDenied,
        shell: (shellOptions: { cols: number }, callback: (error: Error | undefined, channel?: FakeChannel) => void) => {
          shellFactory.shell(shellOptions, callback)
        },
        end,
        on: emitter.on.bind(emitter),
        once: emitter.once.bind(emitter)
      } as unknown as Client
    },
    scheduler: retryScheduler satisfies RetryScheduler,
    random: () => 0.5,
    resolve: async (request) => {
      if (request.terminalLogin) request.terminalLogin.initialDirectory = initialDirectory
      connectionRequests.push(request.hostId)
      acquireSignals.push(request.signal)
      signalConnectionResolution?.()
      const failure = resolveFailures.shift()
      if (failure) throw failure
      if (deferConnectionResolution) await connectionResolution
      if (deferEachConnectionResolution) {
        await new Promise<void>((resolve) => pendingConnectionResolutions.push(resolve))
      }
      return {
        host: "127.0.0.1",
        port: 22,
        username: "rock",
        authMethod: "agent",
        readyTimeoutMs: 15_000,
        securityContextKey: "test"
      }
    },
    inspectHostKey: async (_request, fingerprint) => ({ status: "match" as const, fingerprint }),
    promptForHostKey: async () => false
  })
  return {
    execDenied,
    clients,
    connections,
    dropUnexpectedly: () => clients.at(-1)?.emitter.emit("close"),
    connectionRequests,
    acquireSignals,
    releaseConnectionResolution: () => releaseConnectionResolution?.(),
    resolveNextConnection: () => pendingConnectionResolutions.shift()?.(),
    waitForConnectionResolution: () => connectionResolutionStarted,
    waitForAcquire: (count = 1) => waitFor(() => acquireSignals.length >= count)
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (condition()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("Timed out waiting for expected behavior")
}
