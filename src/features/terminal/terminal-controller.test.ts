import { describe, expect, it, vi } from "vitest"
import { TerminalController, type TerminalPreferences, type TerminalWriteAdapter } from "./terminal-controller"

const sessionId = "11111111-1111-4111-8111-111111111111"

describe("TerminalController", () => {
  it('does not grant a background OSC write access when only its terminator arrives in the foreground', () => {
    const {controller, callbacks, terminal} = createHarness()
    controller.setChannelGeneration(1)
    controller.setConnected(true)
    let sequence = 0
    const send = (text: string, foreground: boolean, allowed: boolean) => {
      callbacks.isForeground.mockReturnValue(foreground)
      controller.acceptOutput({sessionId, channelGeneration: 1, sequence: ++sequence, bytes: new TextEncoder().encode(text)})
      expect(controller.canWriteClipboard()).toBe(allowed)
      terminal.completeNextWrite()
    }
    send('\x1b]52;c;YQ', false, false)
    send('==', true, false)
    send('\x07', true, false)
    send('\x1b]52;c;YQ==\x07', true, true)
    send('\x1b]52;c;', true, true)
    send('YQ==', false, false)
    send('\x1b\\', true, false)
    send('\x1b]52;c;', true, true)
    send('YQ==\x1b\\', true, true)
    send('\x1b]52;c;YQ==', true, true)
    controller.revokeClipboard()
    send('\x07', true, false)
    send('\u009d52;c;YQ==', false, false)
    send('\u009c', true, false)
    send('\x1b]52;c;YQ==\x07', true, true)
  })

  it('denies clipboard access to queued background, local and stale output', () => {
    const {controller, callbacks, terminal} = createHarness()
    controller.setChannelGeneration(1)
    controller.setConnected(true)
    const send = (sequence: number) => controller.acceptOutput({sessionId, channelGeneration: 1, sequence, bytes: Uint8Array.of(7)})
    send(1)
    expect(controller.canWriteClipboard()).toBe(true)
    callbacks.isForeground.mockReturnValue(false)
    expect(controller.canWriteClipboard()).toBe(false)
    send(2)
    callbacks.isForeground.mockReturnValue(true)
    terminal.completeNextWrite()
    expect(controller.canWriteClipboard()).toBe(false)
    terminal.completeNextWrite()
    controller.writeLocalNotice('reconnected')
    expect(controller.canWriteClipboard()).toBe(false)
    terminal.completeNextWrite()
    send(3)
    expect(controller.canWriteClipboard()).toBe(true)
    controller.setChannelGeneration(2)
    expect(controller.canWriteClipboard()).toBe(false)
    terminal.completeNextWrite()
    expect(callbacks.onAck).toHaveBeenCalledTimes(2)
  })

  it("accepts only matching remote directory reports during the current PTY write", () => {
    const { controller, terminal, callbacks } = createHarness()
    controller.setChannelGeneration(1)
    controller.setConnected(true)
    controller.acceptOutput({ sessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(1) })
    controller.reportDirectory("file://HOST/var/log%20data")
    expect(controller.remoteDirectory("host", 1)).toBe("/var/log data")
    expect(controller.remoteDirectory("nested", 1)).toBeUndefined()
    for (const invalid of ["file:///tmp", "https://host/a", "file://user@host/a", "file://host/%2e%2e/etc", "file://host/%00", "file://host/%ZZ", "file://host//etc", "file://host/a%2fb"]) {
      controller.reportDirectory("file://host/valid")
      controller.reportDirectory(invalid)
      expect(controller.remoteDirectory("host", 1)).toBeUndefined()
    }
    controller.reportDirectory("file://host/old")
    controller.setChannelGeneration(2)
    controller.reportDirectory("file://host/stale")
    terminal.completeNextWrite()
    expect(controller.remoteDirectory("host", 2)).toBeUndefined()
    expect(callbacks.onInput).not.toHaveBeenCalled()
  })

  it("acknowledges a packet only after xterm accepts it", () => {
    const { controller, terminal, callbacks } = createHarness()
    controller.setChannelGeneration(2)

    controller.acceptOutput({ sessionId, channelGeneration: 2, sequence: 1, bytes: Uint8Array.of(0xe4) })

    expect(callbacks.onAck).not.toHaveBeenCalled()
    terminal.completeNextWrite()
    expect(callbacks.onAck).toHaveBeenCalledWith(2, 1)
  })

  it("writes matching packets serially and never writes a stale or duplicate packet", () => {
    const { controller, terminal } = createHarness()
    controller.setChannelGeneration(2)
    controller.acceptOutput({ sessionId, channelGeneration: 1, sequence: 99, bytes: Uint8Array.of(0x61) })
    controller.acceptOutput({ sessionId, channelGeneration: 2, sequence: 1, bytes: Uint8Array.of(0x62) })
    controller.acceptOutput({ sessionId, channelGeneration: 2, sequence: 2, bytes: Uint8Array.of(0x63) })
    terminal.completeNextWrite()
    controller.acceptOutput({ sessionId, channelGeneration: 2, sequence: 1, bytes: Uint8Array.of(0x64) })
    terminal.completeNextWrite()

    expect(terminal.writes.map((bytes) => Buffer.from(bytes).toString("utf8"))).toEqual(["b", "c"])
  })

  it("ignores a state event that moves the channel generation backwards", () => {
    const { controller, terminal } = createHarness()
    controller.setChannelGeneration(2)
    controller.setConnected(true)
    controller.setChannelGeneration(1)
    controller.acceptOutput({ sessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(0x73) })

    expect(terminal.writes).toHaveLength(0)
  })

  it("sends a resize only for a changed valid fitted grid", () => {
    const { controller, fit, callbacks } = createHarness()
    fit.dimensions
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ cols: 120, rows: 40 })
      .mockReturnValue({ cols: 120, rows: 40 })

    controller.fit()
    controller.fit()
    controller.fit()

    expect(fit.fit).toHaveBeenCalledTimes(3)
    expect(callbacks.onResize).toHaveBeenCalledTimes(1)
    expect(callbacks.onResize).toHaveBeenCalledWith({ cols: 120, rows: 40 })
  })

  it("renders local notices without sending terminal input or output acknowledgements", () => {
    const { controller, terminal, callbacks } = createHarness()

    controller.writeLocalNotice("reconnected")
    terminal.completeNextWrite()

    expect(Buffer.from(terminal.writes[0]).toString("utf8")).toContain("Reconnected")
    expect(callbacks.onInput).not.toHaveBeenCalled()
    expect(callbacks.onAck).not.toHaveBeenCalled()
  })

  it("gates input by connection state and applies all terminal preferences without disposal", () => {
    const { controller, terminal, callbacks } = createHarness()
    controller.setConnected(false)
    controller.sendInput("blocked")
    controller.setConnected(true)
    controller.sendInput("accepted")
    const preferences: TerminalPreferences = {
      fontFamily: "Cascadia Mono",
      fontSize: 15,
      scrollback: 25000,
      cursorStyle: "underline",
      cursorBlink: false,
      terminalBell: false
    }
    controller.applyPreferences(preferences)

    expect(terminal.setDisableStdin).toHaveBeenLastCalledWith(false)
    expect(callbacks.onInput).toHaveBeenCalledWith("accepted")
    expect(terminal.setPreferences).toHaveBeenCalledWith(preferences)
    expect(callbacks.onResize).not.toHaveBeenCalled()
    expect(terminal.dispose).not.toHaveBeenCalled()
  })
})

function createHarness() {
  const terminal = new FakeTerminal()
  const fit = {
    fit: vi.fn(),
    dimensions: vi.fn()
  }
  const callbacks = {
    isForeground: vi.fn(() => true),
    onInput: vi.fn(),
    onResize: vi.fn(),
    onAck: vi.fn()
  }
  return {
    controller: new TerminalController(sessionId, terminal, fit, callbacks),
    terminal,
    fit,
    callbacks
  }
}

class FakeTerminal implements TerminalWriteAdapter {
  public readonly writes: Uint8Array[] = []
  private readonly completions: Array<() => void> = []
  public readonly focus = vi.fn()
  public readonly dispose = vi.fn()
  public readonly setDisableStdin = vi.fn()
  public readonly setPreferences = vi.fn()

  public write(bytes: Uint8Array, done: () => void): void {
    this.writes.push(bytes)
    this.completions.push(done)
  }

  public completeNextWrite(): void {
    this.completions.shift()?.()
  }
}
