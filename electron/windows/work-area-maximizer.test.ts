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
  const window: WorkAreaWindow = {
    getBounds: vi.fn(() => bounds),
    getNormalBounds: vi.fn(() => normal),
    setBounds: vi.fn((next: WindowBounds) => { bounds = next }),
    setContentBounds: vi.fn((next: WindowBounds) => { bounds = next }),
    isMaximized: vi.fn(() => nativeMaximized),
    unmaximize: vi.fn(() => { nativeMaximized = false }),
    isResizable: vi.fn(() => resizable),
    setResizable: vi.fn((next: boolean) => { resizable = next }),
    on: vi.fn((event: string, listener: () => void) => { listeners.set(event, listener) }),
    once: vi.fn((event: string, listener: () => void) => { listeners.set(event, listener) })
  }
  return { window, emit: (event: string) => listeners.get(event)?.(), setNativeMaximized: (next: boolean) => { nativeMaximized = next } }
}

describe("WorkAreaMaximizer", () => {
  it("uses the current display work area and restores the original bounds", () => {
    const { window } = createWindow()
    const workAreaFor = vi.fn(() => reservedTaskbar)
    const placement = new WorkAreaMaximizer(workAreaFor)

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
    const placement = new WorkAreaMaximizer(() => available)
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
    const placement = new WorkAreaMaximizer(() => available)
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
    const placement = new WorkAreaMaximizer(() => available)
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
    const placement = new WorkAreaMaximizer(bounds => bounds.x >= 0 ? available : reservedTaskbar)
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
    const placement = new WorkAreaMaximizer(() => reservedTaskbar)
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
