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
  setContentBounds(bounds: WindowBounds): void
  isMaximized(): boolean
  unmaximize(): void
  isResizable(): boolean
  setResizable(resizable: boolean): void
  on(event: "maximize", listener: () => void): void
  once(event: "closed", listener: () => void): void
}

interface SavedWindowState {
  bounds: WindowBounds
  resizable: boolean
}

export class WorkAreaMaximizer {
  private readonly normalBounds = new Map<WorkAreaWindow, SavedWindowState>()

  public constructor(private readonly workAreaFor: (bounds: WindowBounds) => WindowBounds) {}

  public track(window: WorkAreaWindow): void {
    window.on("maximize", () => this.maximize(window))
    window.once("closed", () => this.normalBounds.delete(window))
  }

  public maximize(window: WorkAreaWindow): void {
    const nativeMaximized = window.isMaximized()
    if (this.normalBounds.has(window) && !nativeMaximized) return
    // A system maximize can move the window to a different monitor. Sample
    // its destination before unmaximize restores the old monitor's position.
    const current = window.getBounds()
    const workArea = this.workAreaFor(current)
    if (!this.normalBounds.has(window)) {
      this.normalBounds.set(window, {
        bounds: nativeMaximized ? window.getNormalBounds() : current,
        resizable: window.isResizable()
      })
    }
    if (nativeMaximized) window.unmaximize()
    // Electron's Windows frameless thick frame adds an invisible resize inset.
    // Disable it while maximized so the visible HWND stays inside workArea.
    window.setResizable(false)
    window.setBounds(workArea)
  }

  public toggle(window: WorkAreaWindow): void {
    const state = this.normalBounds.get(window)
    if (!state) {
      this.maximize(window)
      return
    }
    this.normalBounds.delete(window)
    if (window.isMaximized()) window.unmaximize()
    window.setBounds(state.bounds)
    window.setResizable(state.resizable)
  }

  public isMaximized(window: WorkAreaWindow): boolean {
    return this.normalBounds.has(window) || window.isMaximized()
  }

  public boundsToSave(window: WorkAreaWindow): WindowBounds {
    return this.normalBounds.get(window)?.bounds ?? (window.isMaximized() ? window.getNormalBounds() : window.getBounds())
  }

  public refreshWorkAreas(): void {
    for (const [window, state] of this.normalBounds) {
      const workArea = this.workAreaFor(window.getBounds())
      state.bounds = visibleRestoreBounds(state.bounds, this.workAreaFor(state.bounds))
      window.setBounds(workArea)
    }
  }
}

function visibleRestoreBounds(bounds: WindowBounds, area: WindowBounds): WindowBounds {
  const overlaps = bounds.x < area.x + area.width && bounds.x + bounds.width > area.x &&
    bounds.y < area.y + area.height && bounds.y + bounds.height > area.y
  if (overlaps) return bounds
  return {
    ...bounds,
    x: Math.max(area.x, Math.min(bounds.x, area.x + Math.max(0, area.width - bounds.width))),
    y: Math.max(area.y, Math.min(bounds.y, area.y + Math.max(0, area.height - bounds.height)))
  }
}
