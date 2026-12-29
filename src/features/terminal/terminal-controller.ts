import type { TerminalDimensions, TerminalOutputPacket } from "../../../electron/ssh/types"

export type TerminalScrollback = 1000 | 5000 | 10000 | 25000 | 50000
export type TerminalCursorStyle = "block" | "underline" | "bar"

export interface TerminalPreferences {
  locale?: 'en' | 'zh-CN'
  copyOnSelect?: boolean
  brightBold?: boolean
  highlightKeywords?: boolean
  keywordColors?: readonly string[]
  fontFamily: string
  fontSize: number
  scrollback: TerminalScrollback
  cursorStyle: TerminalCursorStyle
  cursorBlink: boolean
  terminalBell: boolean
}

export interface TerminalWriteAdapter {
  write(bytes: Uint8Array, done: () => void): void
  focus(): void
  dispose(): void
  setDisableStdin(disabled: boolean): void
  resetPasteMode?(): void
  setPreferences(preferences: TerminalPreferences): void
}

export interface TerminalFitAdapter {
  fit(): void
  dimensions(): TerminalDimensions | undefined
}

export interface TerminalControllerCallbacks {
  onInput(data: string): void
  onResize(dimensions: TerminalDimensions): void
  onAck(channelGeneration: number, sequence: number): void
}

interface QueuedWrite {
  bytes: Uint8Array
  packet?: Pick<TerminalOutputPacket, "channelGeneration" | "sequence">
}

export class TerminalController {
  private channelGeneration = 0
  private nextSequence = 1
  private connected = false
  private disposed = false
  private writing = false
  private writingGeneration?: number
  private directory?: { authority: string; path: string }
  private readonly queue: QueuedWrite[] = []
  private lastDimensions?: TerminalDimensions
  private lastPreferences?: TerminalPreferences

  public constructor(
    private readonly sessionId: string,
    private readonly terminal: TerminalWriteAdapter,
    private readonly fitAddon: TerminalFitAdapter,
    private readonly callbacks: TerminalControllerCallbacks
  ) {}

  public attach(): void {
    if (this.disposed) return
    this.terminal.setDisableStdin(!this.connected)
  }

  public setChannelGeneration(generation: number): void {
    if (this.disposed || !Number.isSafeInteger(generation) || generation < 0 || generation <= this.channelGeneration) return
    if (this.channelGeneration > 0) this.terminal.resetPasteMode?.()
    this.channelGeneration = generation
    this.directory = undefined
    this.nextSequence = 1
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const item = this.queue[index]
      if (item.packet) this.queue.splice(index, 1)
    }
  }

  public acceptOutput(packet: TerminalOutputPacket): boolean {
    if (
      this.disposed ||
      packet.sessionId !== this.sessionId ||
      packet.channelGeneration !== this.channelGeneration ||
      packet.sequence !== this.nextSequence ||
      packet.bytes.byteLength === 0
    ) return false
    this.nextSequence += 1
    this.queue.push({
      bytes: packet.bytes,
      packet: { channelGeneration: packet.channelGeneration, sequence: packet.sequence }
    })
    this.flush()
    return true
  }

  // An OSC 7 URI is an untrusted hint for a remote directory read, never a local URL.
  public reportDirectory(uri: string): void {
    if (this.disposed || !this.connected || this.writingGeneration !== this.channelGeneration) return
    this.directory = undefined
    if (uri.length > 4096) return
    const match = /^file:\/\/([a-zA-Z0-9._-]+|\[[a-fA-F0-9:]+\])(\/[^?#]*)$/.exec(uri)
    if (!match || /%2f/i.test(match[2])) return
    try {
      const path = decodeURIComponent(match[2])
      if (path.startsWith("//") || path.trim() !== path || /[\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(path)) return
      if (path.split("/").some(segment => segment === "." || segment === "..")) return
      this.directory = { authority: match[1].toLowerCase(), path }
    } catch {
      // Malformed percent escapes invalidate an earlier report as well.
    }
  }

  public remoteDirectory(host: string, generation: number): string | undefined {
    if (this.disposed || !this.connected || generation !== this.channelGeneration || !this.directory) return
    const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
    return authority.toLowerCase() === this.directory.authority ? this.directory.path : undefined
  }

  public writeLocalNotice(kind: "reconnected" | "restored-new-shell", message?: string): void {
    if (this.disposed) return
    const defaultMessage = kind === "reconnected" ? "[Rocker] Reconnected" : "[Rocker] Restored a new shell"
    this.queue.push({ bytes: new TextEncoder().encode(`\r\n${message ?? defaultMessage}\r\n`) })
    this.flush()
  }

  public setConnected(connected: boolean): void {
    if (this.disposed) return
    this.connected = connected
    if (!connected) this.directory = undefined
    this.terminal.setDisableStdin(!connected)
  }

  public sendInput(data: string): void {
    if (!this.disposed && this.connected && data.length > 0) this.callbacks.onInput(data)
  }

  public applyPreferences(preferences: TerminalPreferences): void {
    if (this.disposed) return
    if (samePreferences(this.lastPreferences, preferences)) return
    this.lastPreferences = { ...preferences }
    this.terminal.setPreferences(preferences)
  }

  public fit(): TerminalDimensions | undefined {
    if (this.disposed) return undefined
    this.fitAddon.fit()
    const dimensions = this.fitAddon.dimensions()
    if (!isValidDimensions(dimensions)) return undefined
    if (!sameDimensions(this.lastDimensions, dimensions)) {
      this.lastDimensions = dimensions
      this.callbacks.onResize(dimensions)
    }
    return dimensions
  }

  public focus(): void {
    if (!this.disposed) this.terminal.focus()
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    this.terminal.dispose()
  }

  private flush(): void {
    if (this.disposed || this.writing) return
    const item = this.queue.shift()
    if (!item) return
    this.writing = true
    this.writingGeneration = item.packet?.channelGeneration
    this.terminal.write(item.bytes, () => {
      this.writing = false
      this.writingGeneration = undefined
      if (this.disposed) return
      if (item.packet && item.packet.channelGeneration === this.channelGeneration) {
        this.callbacks.onAck(item.packet.channelGeneration, item.packet.sequence)
      }
      this.flush()
    })
  }
}

function isValidDimensions(value: TerminalDimensions | undefined): value is TerminalDimensions {
  return value !== undefined &&
    Number.isInteger(value.cols) && value.cols >= 1 && value.cols <= 500 &&
    Number.isInteger(value.rows) && value.rows >= 1 && value.rows <= 500
}

function sameDimensions(left: TerminalDimensions | undefined, right: TerminalDimensions): boolean {
  return left?.cols === right.cols && left.rows === right.rows
}

function samePreferences(left: TerminalPreferences | undefined, right: TerminalPreferences): boolean {
  return left?.fontFamily === right.fontFamily &&
    left.fontSize === right.fontSize &&
    left.scrollback === right.scrollback &&
    left.cursorStyle === right.cursorStyle &&
    left.cursorBlink === right.cursorBlink &&
    left.terminalBell === right.terminalBell && left.brightBold === right.brightBold
}
