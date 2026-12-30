import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SshWorkspaceSession } from "./session-state"
import { TerminalView } from "./TerminalView"
import type { TerminalController, TerminalPreferences } from "./terminal-controller"
import "../../styles/base.css"
import { ROCKER_TERMINAL_TOKEN_NAMES } from "./terminal-theme"

const xterm = vi.hoisted(() => {
  const terminals: FakeTerminal[] = []

  class FakeTerminal {
    public readonly osc = new Map<number, (data: string) => boolean>()
    public readonly parser = {
      registerOscHandler: (id: number, handler: (data: string) => boolean) => {
        this.osc.set(id, handler)
        return {dispose: () => this.osc.delete(id)}
      }
    }
    public readonly element = document.createElement('div')
    public readonly buffer = {
      onBufferChange: vi.fn((_change: (buffer: {type: 'normal' | 'alternate'}) => void) => ({ dispose: vi.fn() }))
    }
    public modes = { bracketedPasteMode: false }
    public paste = vi.fn((text: string) => this.emitData(this.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text))
    public readonly options: Record<string, unknown>
    public readonly loadAddon = vi.fn((addon: {activate?: () => void}) => addon.activate?.())
    public readonly onWriteParsed = vi.fn(() => ({ dispose: vi.fn() }))
    public readonly onBell = vi.fn((_listener: () => void) => ({ dispose: vi.fn() }))
    public readonly onResize = vi.fn(() => ({ dispose: vi.fn() }))
    public readonly open = vi.fn()
    public readonly focus = vi.fn()
    public readonly dispose = vi.fn()
    public readonly selectAll = vi.fn()
    public readonly clear = vi.fn()
    public readonly write = vi.fn((_data: Uint8Array | string, done?: () => void) => done?.())
    public readonly hasSelection = vi.fn(() => false)
    public readonly getSelection = vi.fn(() => "")
    public readonly attachCustomKeyEventHandler = vi.fn((handler: (event: KeyboardEvent) => boolean) => {
      this.customKeyHandler = handler
    })
    private dataListener?: (data: string) => void
    private customKeyHandler?: (event: KeyboardEvent) => boolean

    public constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options }
      terminals.push(this)
    }

    public onData(listener: (data: string) => void) {
      this.dataListener = listener
      return { dispose: vi.fn() }
    }

    public emitData(data: string): void {
      this.dataListener?.(data)
    }

    public emitCustomKey(event: KeyboardEvent): boolean | undefined {
      return this.customKeyHandler?.(event)
    }
  }

  return { terminals, Terminal: FakeTerminal }
})

const fit = vi.hoisted(() => {
  const addons: FakeFitAddon[] = []

  class FakeFitAddon {
    public readonly fit = vi.fn()
    public readonly dispose = vi.fn()
    public readonly proposeDimensions = vi.fn(() => ({ cols: 120, rows: 40 }))

    public constructor() {
      addons.push(this)
    }
  }

  return { addons, FitAddon: FakeFitAddon }
})

const search = vi.hoisted(() => {
  const addons: FakeSearchAddon[] = []

  class FakeSearchAddon {
    public readonly dispose = vi.fn()
    public readonly findNext = vi.fn(() => true)
    public readonly findPrevious = vi.fn(() => true)
    public readonly clearDecorations = vi.fn()
    public readonly onDidChangeResults = vi.fn(() => ({ dispose: vi.fn() }))

    public constructor() {
      addons.push(this)
    }
  }

  return { addons, SearchAddon: FakeSearchAddon }
})

const webgl = vi.hoisted(() => {
  const addons: FakeWebglAddon[] = []
  const activate = vi.fn()
  class FakeWebglAddon {
    readonly activate = activate
    readonly dispose = vi.fn()
    readonly onContextLoss = vi.fn((_listener: () => void) => ({dispose: vi.fn()}))
    constructor() { addons.push(this) }
  }
  return { addons, activate, WebglAddon: FakeWebglAddon }
})

vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: webgl.WebglAddon }))
vi.mock("@xterm/xterm", () => ({ Terminal: xterm.Terminal }))
vi.mock("@xterm/addon-fit", () => ({ FitAddon: fit.FitAddon }))
vi.mock("@xterm/addon-search", () => ({ SearchAddon: search.SearchAddon }))

const session: SshWorkspaceSession = {
  id: "11111111-1111-4111-8111-111111111111",
  hostId: "host-a",
  label: "G11",
  state: "connected",
  channelGeneration: 1,
  dimensions: { cols: 120, rows: 40 }
}

describe("TerminalView", () => {
  beforeEach(() => {
    for (const token of ROCKER_TERMINAL_TOKEN_NAMES) document.documentElement.style.setProperty(token, "#ffffff")
    xterm.terminals.length = 0
    fit.addons.length = 0
    search.addons.length = 0
    webgl.addons.length = 0
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['a\nb','a\rb','a\r\n','a\n','a\r'])("guards unbracketed paste %j independently of copy preferences", (text) => {
    const onInput = vi.fn()
    render(<TerminalView {...createProps({ onInput })} />)
    const surface = screen.getByTestId("terminal-surface")
    const paste = () => fireEvent.paste(surface, { clipboardData: { getData: () => text } })
    paste()
    expect(onInput).not.toHaveBeenCalled()
    expect(screen.getByText('Cancel')).toHaveFocus()
    fireEvent.click(screen.getByText('Cancel'))
    expect(onInput).not.toHaveBeenCalled()
    paste()
    fireEvent.click(screen.getByText('Paste anyway'))
    fireEvent.keyDown(surface, { key: "c", ctrlKey: true })
    expect(onInput).toHaveBeenNthCalledWith(1, text)
    expect(onInput).toHaveBeenNthCalledWith(2, "\u0003")
  })

  it('invalidates the open warning when the channel changes and blocks input while disconnected', () => {
    const props = createProps()
    const {rerender} = render(<TerminalView {...props}/>)
    const paste = () => fireEvent.paste(screen.getByTestId('terminal-surface'), {clipboardData:{getData:()=> 'danger\n'}})
    paste()
    expect(screen.getByRole('dialog')).toBeVisible()
    rerender(<TerminalView {...props} session={{...session,channelGeneration:session.channelGeneration+1}}/>)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(xterm.terminals[0].write).toHaveBeenCalledWith('\x18\x1b[?47l\x1b[?2004l',expect.any(Function))
    rerender(<TerminalView {...props} session={{...session,state:'disconnected'}}/>)
    paste()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.onInput).not.toHaveBeenCalled()
  })

  it('guards escape sequences even when the application accepts bracketed paste', () => {
    const props = createProps()
    render(<TerminalView {...props}/>)
    xterm.terminals[0].modes.bracketedPasteMode = true
    fireEvent.paste(screen.getByTestId('terminal-surface'),{clipboardData:{getData:()=> '\x1b[201~\n'}})
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(props.onInput).not.toHaveBeenCalled()
  })

  it('delegates exactly one unmodified block to xterm when bracketed mode is active', () => {
    const onInput = vi.fn()
    render(<TerminalView {...createProps({ onInput })} />)
    const terminal = xterm.terminals[0]
    terminal.modes.bracketedPasteMode = true
    const text = 'a\n  b\n\nc\n'
    fireEvent.paste(screen.getByTestId('terminal-surface'), {clipboardData:{getData:()=>text}})
    expect(terminal.paste).toHaveBeenCalledExactlyOnceWith(text)
    expect(onInput).toHaveBeenCalledExactlyOnceWith(`\x1b[200~${text}\x1b[201~`)
  })

  it('accepts a remote OSC 52 copy without reading or sending anything until right-click', async () => {
    let text = ''
    const clipboard = {writeText: vi.fn(async (value: string) => { text = value }), readText: vi.fn(async () => text)}
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: clipboard})
    const onController = vi.fn()
    const props = createProps({activeId: session.id, onController})
    const {unmount} = render(<TerminalView {...props}/>)
    const surface = screen.getByTestId('terminal-surface')
    surface.focus()
    const controller = onController.mock.calls[0][1] as TerminalController
    const terminal = xterm.terminals[0]
    terminal.write.mockImplementationOnce((_, done) => {
      terminal.osc.get(52)?.('c;Y29weQ==')
      terminal.osc.get(52)?.('c;?')
      done?.()
    })
    controller.acceptOutput({sessionId: session.id, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(7)})
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('copy')
    expect(clipboard.readText).not.toHaveBeenCalled()
    expect(props.onInput).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.contextMenu(surface, {button: 2})
    await waitFor(() => expect(props.onInput).toHaveBeenCalledExactlyOnceWith('copy'))
    unmount()
    expect(terminal.osc.has(52)).toBe(false)
  })

  it('isolates OSC 52 by focus and session, and acknowledges output even if clipboard access fails', async () => {
    const clipboard = {writeText: vi.fn().mockRejectedValue(new Error('denied')), readText: vi.fn()}
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: clipboard})
    const onController = vi.fn()
    const props = createProps({activeId: session.id, onController})
    props.preferences.copyOnSelect = false
    const {rerender} = render(<TerminalView {...props}/>)
    const controller = onController.mock.calls[0][1] as TerminalController
    const terminal = xterm.terminals[0]
    terminal.write.mockImplementation((_, done) => {
      terminal.osc.get(52)?.('c;YQ==')
      done?.()
    })
    const send = (sequence: number) => controller.acceptOutput({sessionId: session.id, channelGeneration: 1, sequence, bytes: Uint8Array.of(7)})
    send(1)
    screen.getByTestId('terminal-surface').focus()
    rerender(<TerminalView {...props} activeId="other"/>)
    send(2)
    rerender(<TerminalView {...props} visible={false}/>)
    send(3)
    rerender(<TerminalView {...props}/>)
    vi.spyOn(document, 'hasFocus').mockReturnValueOnce(false)
    send(4)
    expect(clipboard.writeText).not.toHaveBeenCalled()
    send(5)
    await Promise.resolve()
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('a')
    expect(props.onAck).toHaveBeenCalledTimes(5)
    expect(clipboard.readText).not.toHaveBeenCalled()
    expect(props.onInput).not.toHaveBeenCalled()
  })

  it('copies on a completed selection and drops a late right-click read across a view switch', async () => {
    let resolve!: (text:string) => void
    const pending = new Promise<string>(done => { resolve = done })
    const clipboard = {writeText:vi.fn(),readText:vi.fn(()=>pending)}
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:clipboard})
    const props = createProps()
    const { rerender } = render(<TerminalView {...props}/>)
    const el = screen.getByTestId('terminal-surface')
    fireEvent.mouseDown(el,{button:0})
    xterm.terminals[0].getSelection.mockReturnValue('selection')
    fireEvent.mouseUp(el,{button:0})
    await waitFor(()=>expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('selection'))
    fireEvent.contextMenu(el,{button:2})
    expect(clipboard.readText).toHaveBeenCalledOnce()
    rerender(<TerminalView {...props} visible={false}/>)
    rerender(<TerminalView {...props}/>)
    resolve('late')
    await pending
    expect(props.onInput).not.toHaveBeenCalled()
  })

  it("copies a selected terminal range with the platform shortcut", async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) }
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard })
    const onInput = vi.fn()

    render(<TerminalView {...createProps({ onInput })} />)
    const terminal = xterm.terminals[0]
    terminal.hasSelection.mockReturnValue(true)
    terminal.getSelection.mockReturnValue("selected output")

    const result = terminal.emitCustomKey({
      altKey: false,
      ctrlKey: true,
      key: "c",
      metaKey: false,
      preventDefault: vi.fn(),
      shiftKey: true
    } as unknown as KeyboardEvent)

    expect(result).toBe(false)
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("selected output"))
    expect(onInput).not.toHaveBeenCalled()
  })

  it("copies a selected terminal range with Cmd+C on macOS", async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) }
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard })

    render(<TerminalView {...createProps()} />)
    const terminal = xterm.terminals[0]
    terminal.hasSelection.mockReturnValue(true)
    terminal.getSelection.mockReturnValue("macOS selection")

    const result = terminal.emitCustomKey({
      altKey: false,
      ctrlKey: false,
      key: "c",
      metaKey: true,
      preventDefault: vi.fn(),
      shiftKey: false
    } as unknown as KeyboardEvent)

    expect(result).toBe(false)
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("macOS selection"))
  })

  it('keeps the same grid in both buffers and coalesces actual viewport resizes', async () => {
    const resize: ResizeObserverCallback[] = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize.push(callback) }
      observe() {}
      disconnect() {}
    })
    const props = createProps()
    const { unmount } = render(<><TerminalView {...props}/><TerminalView {...createProps({session:{...session,id:'other'}})}/></>)
    const [first, other] = xterm.terminals
    expect(first.options).toMatchObject({lineHeight: 1, customGlyphs: true})
    await waitFor(() => expect(props.onResize).toHaveBeenCalledTimes(1))
    expect(first.buffer.onBufferChange).not.toHaveBeenCalled()
    expect(other.options.lineHeight).toBe(1)
    const change = () => resize[0]([], {} as ResizeObserver)
    fit.addons[0].proposeDimensions.mockReturnValue({cols:120, rows:48})
    change()
    change()
    expect(first.options.lineHeight).toBe(1)
    expect(other.options.lineHeight).toBe(1)
    await waitFor(() => expect(props.onResize).toHaveBeenLastCalledWith({cols:120,rows:48}))
    fit.addons[0].proposeDimensions.mockReturnValue({cols:120, rows:40})
    change()
    expect(first.options.lineHeight).toBe(1)
    await waitFor(() => expect(props.onResize).toHaveBeenCalledTimes(3))
    expect(first.dispose).not.toHaveBeenCalled()
    unmount()
    expect(first.dispose).toHaveBeenCalledOnce()
  })

  it('falls back to DOM once without affecting another terminal or rebuilding the session', async () => {
    render(<><TerminalView {...createProps()}/><TerminalView {...createProps({session:{...session,id:'other'}})}/></>)
    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalledOnce())
    const [first,other] = webgl.addons
    const lose = first.onContextLoss.mock.calls[0][0]
    lose()
    lose()
    expect(first.dispose).toHaveBeenCalledOnce()
    expect(other.dispose).not.toHaveBeenCalled()
    expect(xterm.terminals[0].dispose).not.toHaveBeenCalled()
    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalledTimes(2))
  })

  it('keeps input and alternate screen sizing usable if WebGL activation fails', () => {
    webgl.activate.mockImplementationOnce(() => { throw new Error('No WebGL2') })
    const props = createProps()
    render(<TerminalView {...props}/>)
    expect(webgl.addons[0].dispose).toHaveBeenCalledOnce()
    const [terminal] = xterm.terminals
    expect(terminal.buffer.onBufferChange).not.toHaveBeenCalled()
    expect(terminal.options.lineHeight).toBe(1)
    terminal.emitData('x')
    expect(props.onInput).toHaveBeenCalledExactlyOnceWith('x')
  })

  it('tolerates pixel rounding but drops a mismatched canvas after scaling settles', async () => {
    render(<TerminalView {...createProps()}/>)
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    const canvas = document.createElement('canvas')
    screen.append(canvas)
    xterm.terminals[0].element.append(screen)
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 301, 150))
    await waitFor(() => expect(canvas.getBoundingClientRect).toHaveBeenCalled())
    expect(webgl.addons[0].dispose).not.toHaveBeenCalled()
    vi.stubGlobal('devicePixelRatio', 1.5)
    window.dispatchEvent(new Event('resize'))
    await waitFor(() => expect(webgl.addons[0].dispose).toHaveBeenCalledOnce())
  })

  it('refits the latest buffer only when a background session is shown again', async () => {
    const props = createProps({visible:false})
    const {rerender} = render(<TerminalView {...props}/>)
    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalledOnce())
    expect(xterm.terminals[0].buffer.onBufferChange).not.toHaveBeenCalled()
    await new Promise(resolve => requestAnimationFrame(resolve))
    expect(fit.addons[0].fit).toHaveBeenCalledOnce()
    rerender(<TerminalView {...props} visible/>)
    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalledTimes(2))
    expect(xterm.terminals[0].options.lineHeight).toBe(1)
    expect(webgl.addons).toHaveLength(1)
  })

  it('does not apply a late bundled font over a newer selection', async () => {
    const previous = Object.getOwnPropertyDescriptor(document, 'fonts')
    let finish!: () => void
    const pending = new Promise<object[]>(resolve => { finish = () => resolve([{}]) })
    const load = vi.fn(() => pending)
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })
    try {
      const props = createProps()
      const {rerender} = render(<TerminalView {...props} preferences={{...props.preferences, fontFamily:'Rocker JetBrains Mono'}}/>)
      expect(load).toHaveBeenCalledWith('400 13px "Rocker JetBrains Mono"')
      expect(xterm.terminals[0].options.fontFamily).toBe('monospace')
      rerender(<TerminalView {...props}/>)
      finish()
      await new Promise(resolve => requestAnimationFrame(resolve))
      expect(xterm.terminals).toHaveLength(1)
      expect(xterm.terminals[0].options.fontFamily).toBe('JetBrains Mono, monospace')
    } finally {
      if (previous) Object.defineProperty(document, 'fonts', previous)
      else Reflect.deleteProperty(document, 'fonts')
    }
  })

  it("keeps one xterm instance while applying live appearance preferences", async () => {
    const { rerender } = render(<TerminalView {...createProps()} />)
    const terminal = xterm.terminals[0]
    expect(terminal.options.fontFamily).toBe("JetBrains Mono, monospace")
    expect(terminal.options.lineHeight).toBe(1)

    rerender(<TerminalView {...createProps({ preferences: {
      fontFamily: "Cascadia Mono",
      fontSize: 15,
      scrollback: 25000,
      cursorStyle: "underline",
      cursorBlink: false,
      terminalBell: false
    } })} />)

    expect(xterm.terminals).toHaveLength(1)
    expect(terminal.options.fontFamily).toBe("Cascadia Mono, monospace")
    expect(terminal.options.fontSize).toBe(15)
    expect(terminal.options.lineHeight).toBe(1)
    expect(terminal.options.scrollback).toBe(25000)
    expect(terminal.options.cursorStyle).toBe("underline")
    expect(terminal.options.cursorBlink).toBe(false)
    const audio = vi.fn()
    vi.stubGlobal('AudioContext', audio)
    terminal.onBell.mock.calls[0][0]()
    expect(audio).not.toHaveBeenCalled()
    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalled())
  })

  it("keeps a connected terminal stable across resize and state updates", async () => {
    let notifyResize: ResizeObserverCallback | undefined
    vi.stubGlobal("ResizeObserver", class {
      public constructor(callback: ResizeObserverCallback) { notifyResize = callback }
      public observe() {}
      public disconnect() {}
    })
    const onResize = vi.fn()
    const { rerender } = render(<TerminalView {...createProps({ onResize, session: { ...session, state: "connecting" } })} />)
    await waitFor(() => expect(onResize).toHaveBeenCalledTimes(1))

    rerender(<TerminalView {...createProps({ onResize })} />)
    notifyResize?.([], {} as ResizeObserver)
    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalledTimes(2))

    expect(xterm.terminals).toHaveLength(1)
    expect(xterm.terminals[0].dispose).not.toHaveBeenCalled()
    expect(onResize).toHaveBeenCalledTimes(1)
  })

  it("registers its controller for the stable session and clears it on disposal", () => {
    const onController = vi.fn()
    const { unmount } = render(<TerminalView {...createProps({ onController })} />)

    expect(onController).toHaveBeenCalledWith(session.id, expect.objectContaining({ acceptOutput: expect.any(Function) }))
    unmount()
    expect(onController).toHaveBeenLastCalledWith(session.id, undefined)
  })

  it("registers a renderer-only command surface for the stable terminal", () => {
    const onCommandSurface = vi.fn()
    const { unmount } = render(<TerminalView {...createProps({ onCommandSurface })} />)
    const surface = onCommandSurface.mock.calls[0][1] as {
      copy(): Promise<void>
      clear(): void
      focus(): void
      selectAll(): void
    }

    expect(surface).toEqual(expect.objectContaining({ copy: expect.any(Function), clear: expect.any(Function), focus: expect.any(Function), selectAll: expect.any(Function) }))
    surface.clear()
    surface.focus()
    surface.selectAll()
    expect(xterm.terminals[0].clear).toHaveBeenCalledTimes(1)
    expect(xterm.terminals[0].focus).toHaveBeenCalledTimes(1)
    expect(xterm.terminals[0].selectAll).toHaveBeenCalledTimes(1)

    unmount()
    expect(onCommandSurface).toHaveBeenLastCalledWith(session.id, undefined)
  })

  it("forwards the terminal context menu event without sending shell input", () => {
    const onContextMenu = vi.fn()
    const onInput = vi.fn()
    render(<TerminalView {...createProps({ onContextMenu, onInput })} />)

    fireEvent.contextMenu(screen.getByTestId("terminal-surface"), { clientX: 120, clientY: 80, shiftKey: true })

    expect(onContextMenu).toHaveBeenCalledTimes(1)
    expect(onContextMenu).toHaveBeenCalledWith(expect.objectContaining({ clientX: 120, clientY: 80 }))
    expect(onInput).not.toHaveBeenCalled()
  })

  it("creates one per-session search controller and disposes it with the xterm", () => {
    const onSearchController = vi.fn()
    const { unmount } = render(<TerminalView {...createProps({ onSearchController })} />)

    expect(search.addons).toHaveLength(1)
    expect(onSearchController).toHaveBeenCalledWith(session.id, expect.objectContaining({ getState: expect.any(Function) }))

    unmount()

    expect(search.addons[0].dispose).toHaveBeenCalledTimes(1)
    expect(onSearchController).toHaveBeenLastCalledWith(session.id, undefined)
  })

  it("fits a mounted hidden surface so a restored session receives a real grid", async () => {
    render(<TerminalView {...createProps({ visible: false })} />)

    await waitFor(() => expect(fit.addons[0].fit).toHaveBeenCalled())
  })
})

function createProps(overrides: Partial<ComponentProps<typeof TerminalView>> = {}) {
  return {
    session,
    visible: true,
    preferences: {
      fontFamily: "JetBrains Mono",
      fontSize: 13,
      scrollback: 10000,
      cursorStyle: "bar",
      cursorBlink: true,
      terminalBell: true
    } satisfies TerminalPreferences,
    onInput: vi.fn(),
    onResize: vi.fn(),
    onAck: vi.fn(),
    onController: vi.fn(),
    onSearchController: vi.fn(),
    ...overrides
  }
}
