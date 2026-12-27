export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WorkAreaWindow {
  getBounds(): WindowBounds
  getNormalBounds(): WindowBounds
  setBounds(bounds: WindowBounds): void
  hookWindowMessage(message: number, callback: (wParam: Buffer) => void): void
  isMaximized(): boolean
  unmaximize(): void
  isResizable(): boolean
  setResizable(resizable: boolean): void
  on(event: "maximize" | "moved", listener: () => void): void
  once(event: "closed", listener: () => void): void
}

type Point = Pick<WindowBounds, 'x' | 'y'>
interface Monitor {
  id: number
  bounds: WindowBounds
  workArea: WindowBounds
}

interface WindowScreen {
  getAllDisplays(): Monitor[]
  getDisplayMatching(bounds: WindowBounds): Monitor
  getDisplayNearestPoint(point: Point): Monitor
  getCursorScreenPoint(): Point
}

const WM_NCLBUTTONDBLCLK = 0x00a3
const HTCAPTION = 2

interface SavedWindowState {
  bounds: WindowBounds
  resizable: boolean
  displayId: number
  original: WindowBounds
  originalArea: WindowBounds
}

export class WorkAreaMaximizer {
  private readonly normalBounds = new Map<WorkAreaWindow, SavedWindowState>()

  public constructor(private readonly screen: WindowScreen) {}

  private pointerDisplay(): Monitor {
    return this.screen.getDisplayNearestPoint(this.screen.getCursorScreenPoint())
  }

  private displayFor(bounds: WindowBounds): Monitor {
    const displays = this.screen.getAllDisplays()
    if (displays.length < 2) return this.screen.getDisplayMatching(bounds)
    const overlaps = displays.map(display => intersection(bounds, display.bounds))
    const largest = Math.max(...overlaps)
    if (!largest) return this.screen.getDisplayMatching(bounds)
    const tied = displays.filter((_, index) => overlaps[index] === largest)
    if (tied.length === 1) return tied[0]
    const pointer = this.pointerDisplay()
    return tied.find(display => display.id === pointer.id) ?? tied[0]
  }

  public track(window: WorkAreaWindow): void {
    let caption: NodeJS.Immediate | undefined
    let move: NodeJS.Immediate | undefined
    // A native drag region receives non-client messages, not DOM double-clicks.
    // Observe the hit before Windows handles it, then settle once outside WndProc.
    window.hookWindowMessage(WM_NCLBUTTONDBLCLK, hit => {
      if (hit.length < 4 || hit.readInt32LE() !== HTCAPTION || caption) return
      const target = this.pointerDisplay()
      const normal = window.getBounds()
      const restoring = this.normalBounds.has(window)
      caption = setImmediate(() => {
        caption = undefined
        if (restoring) this.toggle(window)
        else this.fit(window, target, normal)
      })
    })
    window.on('maximize', () => {
      if (!caption) this.maximize(window)
    })
    // Electron emits moved at the end of a native drag, not for every pixel.
    window.on('moved', () => {
      const state = this.normalBounds.get(window)
      if (!state || caption) return
      clearImmediate(move)
      move = setImmediate(() => {
        move = undefined
        if (this.normalBounds.get(window) !== state) return
        const target = this.displayFor(window.getBounds())
        if (target.id !== state.displayId) this.transfer(window, state, target)
      })
    })
    window.once('closed', () => {
      clearImmediate(caption)
      clearImmediate(move)
      this.normalBounds.delete(window)
    })
  }

  public maximize(window: WorkAreaWindow): void {
    const nativeMaximized = window.isMaximized()
    if (this.normalBounds.has(window) && !nativeMaximized) return
    // A system maximize can move the window to a different monitor. Sample
    // its destination before unmaximize restores the old monitor's position.
    const current = window.getBounds()
    this.fit(window, this.displayFor(current), nativeMaximized ? window.getNormalBounds() : current)
  }

  private fit(window: WorkAreaWindow, target: Monitor, normal: WindowBounds): void {
    const state = this.normalBounds.get(window)
    if (state) {
      state.displayId = target.id
    } else {
      this.normalBounds.set(window, {
        bounds: normal,
        original: normal,
        originalArea: this.displayFor(normal).workArea,
        displayId: target.id,
        resizable: window.isResizable()
      })
    }
    if (window.isMaximized()) window.unmaximize()
    // Electron's Windows frameless thick frame adds an invisible resize inset.
    // Disable it while maximized so the visible HWND stays inside workArea.
    window.setResizable(false)
    window.setBounds(target.workArea)
  }

  private transfer(window: WorkAreaWindow, state: SavedWindowState, target: Monitor): void {
    const { original, originalArea } = state
    const area = target.workArea
    const width = Math.min(original.width, area.width)
    const height = Math.min(original.height, area.height)
    state.displayId = target.id
    state.bounds = {
      width, height,
      x: area.x + Math.max(0, Math.min(original.x - originalArea.x, area.width - width)),
      y: area.y + Math.max(0, Math.min(original.y - originalArea.y, area.height - height))
    }
    window.setBounds(area)
  }

  public toggle(window: WorkAreaWindow): void {
    const state = this.normalBounds.get(window)
    if (!state) {
      this.maximize(window)
      return
    }
    this.normalBounds.delete(window)
    if (window.isMaximized()) window.unmaximize()
    window.setResizable(state.resizable)
    window.setBounds(state.bounds)
  }

  public isMaximized(window: WorkAreaWindow): boolean {
    return this.normalBounds.has(window) || window.isMaximized()
  }

  public boundsToSave(window: WorkAreaWindow): WindowBounds {
    return this.normalBounds.get(window)?.bounds ?? (window.isMaximized() ? window.getNormalBounds() : window.getBounds())
  }

  public refreshWorkAreas(): void {
    for (const [window, state] of this.normalBounds) {
      const target = this.screen.getAllDisplays().find(display => display.id === state.displayId)
        ?? this.displayFor(window.getBounds())
      state.displayId = target.id
      state.bounds = visibleRestoreBounds(state.bounds, this.displayFor(state.bounds).workArea)
      window.setBounds(target.workArea)
    }
  }
}

function intersection(a: WindowBounds, b: WindowBounds): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return Math.max(0, width) * Math.max(0, height)
}

function visibleRestoreBounds(bounds: WindowBounds, area: WindowBounds): WindowBounds {
  if (intersection({ ...bounds, height: 32 }, area)) return bounds
  return {
    width: Math.min(bounds.width, area.width),
    height: Math.min(bounds.height, area.height),
    x: Math.max(area.x, Math.min(bounds.x, area.x + Math.max(0, area.width - bounds.width))),
    y: Math.max(area.y, Math.min(bounds.y, area.y + Math.max(0, area.height - bounds.height)))
  }
}
