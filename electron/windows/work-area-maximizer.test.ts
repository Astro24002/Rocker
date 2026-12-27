import { describe, expect, it, vi } from "vitest"
import { WorkAreaMaximizer, type WindowBounds, type WorkAreaWindow } from "./work-area-maximizer"

const normal = { x: -1200, y: 80, width: 1100, height: 760 }
const display = { x: -1280, y: 0, width: 1280, height: 800 }
const reservedTaskbar = { ...display, height: 752 }

function createWindow() {
  let bounds = normal
  let nativeMaximized = false
  let resizable = true
  const listeners = new Map<string, () => void>()
  const hooks = new Map<number, (wParam: Buffer) => void>()
  const window: WorkAreaWindow = {
    hookWindowMessage: (message, handle) => { hooks.set(message, handle) },
    getBounds: vi.fn(() => bounds),
    getNormalBounds: vi.fn(() => normal),
    setBounds: vi.fn((next: WindowBounds) => { bounds = next }),
    isMaximized: vi.fn(() => nativeMaximized),
    unmaximize: vi.fn(() => { nativeMaximized = false }),
    isResizable: vi.fn(() => resizable),
    setResizable: vi.fn((next: boolean) => { resizable = next }),
    on: vi.fn((event: string, listener: () => void) => { listeners.set(event, listener) }),
    once: vi.fn((event: string, listener: () => void) => { listeners.set(event, listener) })
  }
  const doubleClick = (hit = 2) => hooks.get(0xa3)?.(Buffer.from([hit, 0, 0, 0, 0, 0, 0, 0]))
  return { window, doubleClick, emit: (event: string) => listeners.get(event)?.(), setNativeMaximized: (next: boolean) => { nativeMaximized = next } }
}

const left = { id: 1, bounds: display, workArea: reservedTaskbar }
const right = { id: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 32, width: 1920, height: 1048 } }
const spanning = { x: -660, y: 60, width: 1100, height: 680 }
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

function dualScreen() {
  let pointer = right
  const screen = {
    getAllDisplays: () => [left, right],
    getCursorScreenPoint: () => ({ x: pointer.bounds.x + 20, y: 70 }),
    getDisplayNearestPoint: () => pointer,
    getDisplayMatching: () => left
  }
  return { placement: new WorkAreaMaximizer(screen), pointTo: (target: typeof left) => { pointer = target } }
}

describe('Windows caption gestures', () => {
  it.each([false, true])('captures the double-click display and toggles only once (native maximize: %s)', async native => {
    const { placement, pointTo } = dualScreen()
    const { window, doubleClick, emit, setNativeMaximized } = createWindow()
    window.setBounds(spanning)
    placement.track(window)
    doubleClick()
    if (native) {
      window.setBounds(display)
      setNativeMaximized(true)
      emit('maximize')
    }
    pointTo(left)
    await settled()
    expect(window.getBounds()).toEqual(right.workArea)
    expect(placement.boundsToSave(window)).toEqual(spanning)
    doubleClick()
    await settled()
    expect(window.getBounds()).toEqual(spanning)
    expect(window.isResizable()).toBe(true)
    expect(placement.isMaximized(window)).toBe(false)
  })

  it('uses overlap for buttons, breaking an equal split with the pointer', () => {
    const { placement, pointTo } = dualScreen()
    const { window } = createWindow()
    window.setBounds(spanning)
    placement.toggle(window)
    expect(window.getBounds()).toEqual(left.workArea)
    placement.toggle(window)
    window.setBounds({ ...spanning, x: -550 })
    placement.toggle(window)
    expect(window.getBounds()).toEqual(right.workArea)
    placement.toggle(window)
    pointTo(left)
    placement.toggle(window)
    expect(window.getBounds()).toEqual(left.workArea)
  })

  it('preserves size while moving and transfers normal bounds only on crossing displays', async () => {
    const { placement } = dualScreen()
    const { window, emit } = createWindow()
    placement.track(window)
    placement.toggle(window)
    const shifted = { ...left.workArea, x: -1100, y: 80 }
    window.setBounds(shifted)
    emit('moved')
    await settled()
    expect(window.getBounds()).toEqual(shifted)
    window.setBounds({ ...shifted, x: 80 })
    expect(window.getBounds().width).toBe(1280)
    expect(placement.boundsToSave(window)).toEqual(normal)
    emit('moved')
    await settled()
    expect(window.getBounds()).toEqual(right.workArea)
    const restored = { ...normal, x: 80, y: 112 }
    expect(placement.boundsToSave(window)).toEqual(restored)
    placement.toggle(window)
    expect(window.getBounds()).toEqual(restored)
  })

  it('keeps the original normal size after a round trip through a smaller display', async () => {
    const { placement } = dualScreen()
    const { window, emit } = createWindow()
    const wide = { x: 90, y: 112, width: 1580, height: 920 }
    window.setBounds(wide)
    placement.track(window)
    placement.toggle(window)
    window.setBounds({ ...right.workArea, x: -1280 })
    emit('moved')
    await settled()
    expect(window.getBounds()).toEqual(left.workArea)
    expect(placement.boundsToSave(window)).toEqual(left.workArea)
    window.setBounds({ ...left.workArea, x: 50 })
    emit('moved')
    await settled()
    expect(window.getBounds()).toEqual(right.workArea)
    placement.toggle(window)
    expect(window.getBounds()).toEqual(wide)
  })

  it('keeps a reachable title bar after the original display disappears above the remaining one', () => {
    const upper = { ...left, bounds: { ...display, x: 0, y: -800 }, workArea: { ...reservedTaskbar, x: 0, y: -800 } }
    const { window } = createWindow()
    let displays = [upper, right]
    const placement = new WorkAreaMaximizer({
      getAllDisplays: () => displays,
      getDisplayMatching: () => right,
      getDisplayNearestPoint: () => upper,
      getCursorScreenPoint: () => ({ x: 100, y: -450 })
    })
    window.setBounds({ ...normal, x: 80, y: -500 })
    placement.toggle(window)
    expect(window.getBounds()).toEqual(upper.workArea)
    displays = [right]
    placement.refreshWorkAreas()
    expect(window.getBounds()).toEqual(right.workArea)
    placement.toggle(window)
    expect(window.getBounds()).toEqual({ ...normal, x: 80, y: 32 })
  })

  it('ignores other hit targets and drops queued work when its window closes', async () => {
    const { placement } = dualScreen()
    const first = createWindow()
    const other = createWindow()
    placement.track(first.window)
    placement.track(other.window)
    other.doubleClick(10)
    first.doubleClick()
    first.emit('closed')
    await settled()
    expect(first.window.setBounds).not.toHaveBeenCalled()
    expect(other.window.setBounds).not.toHaveBeenCalled()
  })
})

function placementFor(workAreaFor: (bounds: WindowBounds) => WindowBounds) {
  return new WorkAreaMaximizer({
    getAllDisplays: () => [{ ...left, workArea: workAreaFor(display) }],
    getDisplayMatching: bounds => ({ ...left, workArea: workAreaFor(bounds) }),
    getDisplayNearestPoint: () => left,
    getCursorScreenPoint: () => ({ x: -100, y: 50 })
  })
}

describe("WorkAreaMaximizer", () => {
  it("uses the current display work area and restores the original bounds", () => {
    const { window } = createWindow()
    const workAreaFor = vi.fn(() => reservedTaskbar)
    const placement = placementFor(workAreaFor)

    placement.toggle(window)
    expect(workAreaFor).toHaveBeenCalledWith(normal)
    expect(window.setBounds).toHaveBeenCalledWith(reservedTaskbar)
    expect(window.setResizable).toHaveBeenCalledWith(false)
    expect(placement.isMaximized(window)).toBe(true)
    expect(placement.boundsToSave(window)).toEqual(normal)

    placement.toggle(window)
    expect(window.setBounds).toHaveBeenCalledWith(normal)
    expect(window.setResizable).toHaveBeenLastCalledWith(true)
    expect(placement.isMaximized(window)).toBe(false)
  })

  it("fills the display when an auto-hidden taskbar frees the work area", () => {
    const { window } = createWindow()
    let available = reservedTaskbar
    const placement = placementFor(() => available)
    placement.track(window)
    placement.maximize(window)

    available = display
    placement.refreshWorkAreas()
    expect(window.setBounds).toHaveBeenLastCalledWith(display)
    expect(placement.boundsToSave(window)).toEqual(normal)
  })

  it("moves a maximized window and its restore bounds onto a remaining display", () => {
    const { window } = createWindow()
    const remainingDisplay = { x: 0, y: 0, width: 1920, height: 1040 }
    let available = reservedTaskbar
    const placement = placementFor(() => available)
    placement.maximize(window)

    available = remainingDisplay
    placement.refreshWorkAreas()
    expect(window.setBounds).toHaveBeenLastCalledWith(remainingDisplay)
    expect(placement.boundsToSave(window)).toEqual({ x: 0, y: 80, width: 1100, height: 760 })

    placement.toggle(window)
    expect(window.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 80, width: 1100, height: 760 })
    expect(window.setResizable).toHaveBeenLastCalledWith(true)
  })

  it("preserves a partially visible restore position", () => {
    const { window } = createWindow()
    let available = reservedTaskbar
    const placement = placementFor(() => available)
    placement.maximize(window)
    available = { x: -1000, y: 0, width: 1280, height: 800 }
    placement.refreshWorkAreas()
    placement.toggle(window)
    expect(window.setBounds).toHaveBeenLastCalledWith(normal)
  })

  it.each([false, true])("fits a native maximize on the destination display (already fitted: %s)", (alreadyFitted) => {
    const { window, emit, setNativeMaximized } = createWindow()
    const destination = { x: 0, y: 0, width: 1024, height: 640 }
    const available = { ...destination, y: 32, height: 608 }
    const placement = placementFor(bounds => bounds.x >= 0 ? available : reservedTaskbar)
    placement.track(window)
    if (alreadyFitted) placement.maximize(window)
    window.setBounds(destination)
    setNativeMaximized(true)
    emit("maximize")
    expect(window.isMaximized()).toBe(false)
    expect(window.getBounds()).toEqual(available)
    expect(placement.boundsToSave(window)).toEqual(normal)
  })

  it("converts native title-bar maximization and releases closed windows", () => {
    const { window, emit, setNativeMaximized } = createWindow()
    const placement = placementFor(() => reservedTaskbar)
    placement.track(window)
    setNativeMaximized(true)
    emit("maximize")

    expect(window.unmaximize).toHaveBeenCalledOnce()
    expect(window.setBounds).toHaveBeenCalledWith(reservedTaskbar)
    expect(window.setResizable).toHaveBeenCalledWith(false)
    expect(placement.isMaximized(window)).toBe(true)

    emit("closed")
    vi.mocked(window.setBounds).mockClear()
    placement.refreshWorkAreas()
    expect(window.setBounds).not.toHaveBeenCalled()
  })
})
