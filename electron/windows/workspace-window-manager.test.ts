import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi, type Mock } from "vitest"
import {
  WorkspaceWindowManager,
  type WorkspaceWindow,
  type WorkspaceWindowOptions
} from "./workspace-window-manager"
import type { RuntimeOwner } from "../runtime/owner"
import type { LoadResult } from "../storage/storage-result"
import type { StoredWorkspaceDocument, StoredWorkspaceWindow } from "../storage/types"
import { WorkspaceSnapshotStore } from "../storage/workspace-store"

const firstWorkspace = "11111111-1111-4111-8111-111111111111"
const secondWorkspace = "22222222-2222-4222-8222-222222222222"
const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

type IsExactRuntimeOwner<T> = T extends RuntimeOwner
  ? RuntimeOwner extends T ? true : false
  : false
type Assert<T extends true> = T
type LoadWorkspaceOwnerIsExact = Assert<IsExactRuntimeOwner<Parameters<WorkspaceWindowManager["loadWorkspace"]>[0]>>
type SaveWorkspaceOwnerIsExact = Assert<IsExactRuntimeOwner<Parameters<WorkspaceWindowManager["saveWorkspace"]>[0]>>

describe("WorkspaceWindowManager", () => {
  it("restores an existing settings window and excludes it from workspace selection and persistence", () => {
    const snapshots = createStore()
    const factory = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots, createWindow: factory.create, preserveLastWindowWorkspace: true })
    const main = manager.createNew() as FakeWindow
    main.webContents.emit("did-finish-load")
    const owner = manager.currentOwnerForWebContents(21)!
    const child = manager.openSettings(owner, "settings") as FakeWindow
    child.webContents.emit("did-finish-load")
    child.isMinimized.mockReturnValue(true)
    expect(manager.openSettings(owner, "trust")).toBe(child)
    expect(child.restore).toHaveBeenCalledOnce()
    expect(child.focus).toHaveBeenCalledOnce()
    expect(manager.workspaceForWebContents(22)).toBeUndefined()
    expect(manager.focusMostRecentOrCreate()).toBe(main)
    expect(() => manager.openSettings(manager.currentOwnerForWebContents(22)!, "settings")).toThrow()
    child.close()
    expect(manager.ownerWebContentsIds()).toEqual([21])
    expect(manager.openSettings(owner, "settings")).not.toBe(child)
    main.close()
    expect(manager.ownerWebContentsIds()).toEqual([])
    expect(snapshots.removeWindow).not.toHaveBeenCalled()
  })

  it("waits for the current renderer to finish without allocating another generation", async () => {
    vi.useFakeTimers()
    const manager = new WorkspaceWindowManager({ snapshots: createStore(), createWindow: createWindowFactory().create })
    const window = manager.createNew() as FakeWindow
    const first = manager.waitForCurrentOwner(window.webContents.id)
    const second = manager.waitForCurrentOwner(window.webContents.id)
    expect(manager.currentOwnerForWebContents(window.webContents.id)).toBeUndefined()
    window.webContents.emit("did-finish-load")
    const owner = { webContentsId: 21, rendererGeneration: 1 }
    await expect(first).resolves.toEqual(owner)
    await expect(second).resolves.toEqual(owner)
    await expect(manager.waitForCurrentOwner(21)).resolves.toEqual(owner)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(["navigation", "crash", "closed", "removed", "quit"] as const)("cancels readiness on %s without adopting a later renderer", async (cause) => {
    vi.useFakeTimers()
    const manager = new WorkspaceWindowManager({ snapshots: createStore(), createWindow: createWindowFactory().create })
    const window = manager.createNew() as FakeWindow
    const waiting = manager.waitForCurrentOwner(21)
    const rejected = expect(waiting).rejects.toMatchObject({ reason: "cancelled" })
    if (cause === "navigation") window.webContents.emit("did-start-loading")
    else if (cause === "crash") window.webContents.emit("render-process-gone")
    else if (cause === "closed") window.close()
    else if (cause === "removed") manager.removeWorkspaceForWindow(21)
    else manager.beginQuit()
    window.webContents.emit("did-finish-load")
    await rejected
    expect(vi.getTimerCount()).toBe(0)
  })

  it("bounds an unfinished renderer and permits a fresh request after it becomes ready", async () => {
    vi.useFakeTimers()
    const manager = new WorkspaceWindowManager({ snapshots: createStore(), createWindow: createWindowFactory().create })
    const window = manager.createNew() as FakeWindow
    const waiting = manager.waitForCurrentOwner(21)
    const rejected = expect(waiting).rejects.toMatchObject({ reason: "timeout" })
    await vi.advanceTimersByTimeAsync(10_001)
    await rejected
    expect(manager.currentOwnerForWebContents(21)).toBeUndefined()
    window.webContents.emit("did-finish-load")
    await expect(manager.waitForCurrentOwner(21)).resolves.toEqual({ webContentsId: 21, rendererGeneration: 1 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not let a replaced native window complete an old readiness request", async () => {
    vi.useFakeTimers()
    const first = createWindow(21)
    const replacement = createWindow(21)
    const create = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(replacement)
    const manager = new WorkspaceWindowManager({ snapshots: createStore(), createWindow: create })
    manager.createNew()
    const waiting = manager.waitForCurrentOwner(21)
    const rejected = expect(waiting).rejects.toMatchObject({ reason: "cancelled" })
    manager.createNew()
    first.webContents.emit("did-finish-load")
    expect(manager.currentOwnerForWebContents(21)).toBeUndefined()
    replacement.webContents.emit("did-finish-load")
    await rejected
    await expect(manager.waitForCurrentOwner(21)).resolves.toEqual({ webContentsId: 21, rendererGeneration: 1 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps another window's readiness independent when the first one closes", async () => {
    vi.useFakeTimers()
    const manager = new WorkspaceWindowManager({ snapshots: createStore(), createWindow: createWindowFactory().create })
    const first = manager.createNew() as FakeWindow
    const second = manager.createNew() as FakeWindow
    const rejected = expect(manager.waitForCurrentOwner(21)).rejects.toMatchObject({ reason: "cancelled" })
    const ready = manager.waitForCurrentOwner(22)
    first.close()
    second.webContents.emit("did-finish-load")
    await rejected
    await expect(ready).resolves.toEqual({ webContentsId: 22, rendererGeneration: 1 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(["unknown", "destroyed", "quitting"] as const)("rejects %s windows without leaving a readiness timer", async (state) => {
    vi.useFakeTimers()
    const window = createWindow(21)
    const manager = new WorkspaceWindowManager({ snapshots: createStore(), createWindow: () => window })
    if (state !== "unknown") manager.createNew()
    if (state === "destroyed") vi.spyOn(window, "isDestroyed").mockReturnValue(true)
    if (state === "quitting") manager.beginQuit()
    await expect(manager.waitForCurrentOwner(21)).rejects.toMatchObject({ reason: "cancelled" })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps snapshots during app quit but removes a manually closed window", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const quittingWindow = manager.createNew(createWorkspace(firstWorkspace))

    manager.beginQuit()
    await manager.handleClosed(quittingWindow.webContents.id)

    expect(store.removeWindow).not.toHaveBeenCalled()

    manager.endQuitForTest()
    const manualWindow = manager.createNew(createWorkspace(secondWorkspace))
    await manager.handleClosed(manualWindow.webContents.id)

    expect(store.removeWindow).toHaveBeenCalledWith(secondWorkspace)
  })

  it("preserves the last workspace when closing it exits the desktop process", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      preserveLastWindowWorkspace: true
    })
    const window = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow

    await manager.handleClosed(window.webContents.id)

    expect(store.removeWindow).not.toHaveBeenCalled()
  })

  it("restores a saved workspace under its own web contents identity", async () => {
    const saved = createWorkspace(firstWorkspace, { x: 30, y: 40, width: 1360, height: 820 }, true)
    const store = createStore({ version: 1, windows: [saved] })
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })

    const restored = await manager.restoreWindows()

    expect(restored).toHaveLength(1)
    expect(windows.options[0]).toMatchObject({ x: 30, y: 40, width: 1360, height: 820 })
    expect(restored[0].maximize).toHaveBeenCalledOnce()
    expect(manager.workspaceForWebContents(restored[0].webContents.id)).toBe(firstWorkspace)
  })

  it("restores work-area maximization without overwriting normal window bounds", async () => {
    const normalBounds = { x: 30, y: 40, width: 1360, height: 820 }
    const store = createStore({ version: 1, windows: [createWorkspace(firstWorkspace, normalBounds, true)] })
    const windows = createWindowFactory()
    const placement = {
      maximize: vi.fn(),
      isMaximized: vi.fn(() => true),
      boundsToSave: vi.fn(() => normalBounds)
    }
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create, windowPlacement: placement })
    const [window] = await manager.restoreWindows() as FakeWindow[]
    window.webContents.emit("did-finish-load")
    const owner = manager.currentOwnerForWebContents(window.webContents.id)!

    expect(placement.maximize).toHaveBeenCalledWith(window)
    expect(window.maximize).not.toHaveBeenCalled()
    manager.saveWorkspace(owner, { sessions: [] })
    expect(store.saveWindow).toHaveBeenCalledWith(expect.objectContaining({ bounds: normalBounds, maximized: true }))
    window.emit("resize")
    expect(store.updateWindowBounds).toHaveBeenCalledWith(firstWorkspace, { bounds: normalBounds, maximized: true })
  })

  it("derives persisted window metadata from the owned native window", () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const window = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow
    window.webContents.emit("did-finish-load")
    const owner = manager.currentOwnerForWebContents(window.webContents.id)
    expect(owner).toBeDefined()

    manager.saveWorkspace(owner!, { sessions: [] })

    expect(store.saveWindow).toHaveBeenCalledWith({
      workspaceId: firstWorkspace,
      bounds: { x: 18, y: 24, width: 1440, height: 900 },
      maximized: false,
      sessions: []
    })
  })

  it("releases renderer-owned runtime resources after a completed renderer reload", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const onRendererReleased = vi.fn(async () => undefined)
    const manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      onRendererReleased
    })
    const window = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow

    window.webContents.emit("did-finish-load")
    window.webContents.emit("did-start-loading")
    await flush()

    expect(onRendererReleased).toHaveBeenCalledWith({
      webContentsId: window.webContents.id,
      rendererGeneration: 1
    })
    expect(manager.workspaceForWebContents(window.webContents.id)).toBe(firstWorkspace)
    expect(store.removeWindow).not.toHaveBeenCalled()
  })

  it("reports renderer and window lifecycle events through the fail-open observer", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const lifecycle: unknown[] = []
    const manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      onLifecycle: (event) => lifecycle.push(event)
    })
    const window = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow

    window.webContents.emit("did-finish-load")
    window.webContents.emit("did-start-loading")
    await manager.handleClosed(window.webContents.id)

    expect(lifecycle).toEqual([
      { kind: "renderer-ready", owner: { webContentsId: 21, rendererGeneration: 1 } },
      { kind: "renderer-reload", owner: { webContentsId: 21, rendererGeneration: 1 } },
      { kind: "window-closed", webContentsId: 21 }
    ])
  })

  it("contains lifecycle observer failures without changing window cleanup", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      onLifecycle: () => { throw new Error("diagnostic sink failed") }
    })
    const window = manager.createNew(createWorkspace(firstWorkspace))

    await expect(manager.handleClosed(window.webContents.id)).resolves.toBeUndefined()
    expect(store.removeWindow).toHaveBeenCalledWith(firstWorkspace)
  })

  it("tracks renderer generations and rejects stale owner sends", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const released: RuntimeOwner[] = []
    const manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      onRendererReleased: async (owner) => { released.push(owner) }
    })
    const window = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow

    window.webContents.emit("did-finish-load")
    const ownerGeneration1 = {
      webContentsId: window.webContents.id,
      rendererGeneration: 1
    }
    expect(manager.currentOwnerForWebContents(window.webContents.id)).toEqual(ownerGeneration1)

    window.webContents.emit("did-start-loading")
    window.webContents.emit("did-finish-load")
    const ownerGeneration2 = {
      webContentsId: window.webContents.id,
      rendererGeneration: 2
    }
    expect(released).toEqual([ownerGeneration1])
    expect(manager.currentOwnerForWebContents(window.webContents.id)).toEqual(ownerGeneration2)

    expect(manager.sendToOwner(ownerGeneration1, "stale-event", { stale: true })).toBe(false)
    expect(manager.sendToOwner(ownerGeneration2, "current-event", { current: true })).toBe(true)
    expect(window.webContents.send).toHaveBeenCalledOnce()
    expect(window.webContents.send).toHaveBeenCalledWith("current-event", { current: true })

    await flush()
  })

  it("ignores late renderer events from a replaced native window", () => {
    const store = createStore()
    const firstWindow = createWindow(21)
    const replacementWindow = createWindow(21)
    const windows = {
      create: vi.fn()
        .mockReturnValueOnce(firstWindow)
        .mockReturnValueOnce(replacementWindow)
    }
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })

    manager.createNew(createWorkspace(firstWorkspace))
    firstWindow.webContents.emit("did-finish-load")
    manager.removeWorkspaceForWindow(firstWindow.webContents.id)
    manager.createNew(createWorkspace(secondWorkspace))
    replacementWindow.webContents.emit("did-finish-load")

    firstWindow.webContents.emit("did-start-loading")

    expect(manager.currentOwnerForWebContents(replacementWindow.webContents.id)).toEqual({
      webContentsId: replacementWindow.webContents.id,
      rendererGeneration: 2
    })
  })

  it("captures native bounds when a window moves without waiting for renderer state", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const window = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow

    window.emit("move")
    await flush()

    expect(store.updateWindowBounds).toHaveBeenCalledWith(firstWorkspace, {
      bounds: { x: 18, y: 24, width: 1440, height: 900 },
      maximized: false
    })
  })

  it("removes a manually closed workspace even if application shutdown starts during resource cleanup", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    let manager: WorkspaceWindowManager
    manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      onWindowClosed: () => manager.beginQuit()
    })
    const window = manager.createNew(createWorkspace(firstWorkspace))

    await manager.handleClosed(window.webContents.id)

    expect(store.removeWindow).toHaveBeenCalledWith(firstWorkspace)
  })

  it("contains a rejecting window cleanup callback after removing its workspace", async () => {
    const store = createStore()
    const windows = createWindowFactory()
    const onWindowClosed = vi.fn(async () => {
      throw new Error("cleanup failed")
    })
    const manager = new WorkspaceWindowManager({
      snapshots: store,
      createWindow: windows.create,
      onWindowClosed
    })
    const window = manager.createNew(createWorkspace(firstWorkspace))

    await expect(manager.handleClosed(window.webContents.id)).resolves.toBeUndefined()

    expect(store.removeWindow).toHaveBeenCalledWith(firstWorkspace)
    expect(onWindowClosed).toHaveBeenCalledWith(window.webContents.id)
  })

  it("restores and focuses the most recently focused live window", () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const first = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow
    const second = manager.createNew(createWorkspace(secondWorkspace)) as FakeWindow
    vi.mocked(second.isMinimized).mockReturnValue(true)

    first.emit("focus")
    second.emit("focus")

    expect(manager.focusMostRecentOrCreate()).toBe(second)
    expect(second.restore).toHaveBeenCalledOnce()
    expect(second.show).toHaveBeenCalledOnce()
    expect(second.focus).toHaveBeenCalledOnce()
    expect(first.focus).not.toHaveBeenCalled()
  })

  it("skips destroyed windows when focusing the most recent live window", () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const first = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow
    const second = manager.createNew(createWorkspace(secondWorkspace)) as FakeWindow

    first.emit("focus")
    second.emit("focus")
    vi.mocked(second.isDestroyed).mockReturnValue(true)

    expect(manager.focusMostRecentOrCreate()).toBe(first)
    expect(first.show).toHaveBeenCalledOnce()
    expect(first.focus).toHaveBeenCalledOnce()
    expect(second.focus).not.toHaveBeenCalled()
  })

  it("creates a window when no live windows remain", () => {
    const store = createStore()
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const existing = manager.createNew(createWorkspace(firstWorkspace)) as FakeWindow
    vi.mocked(existing.isDestroyed).mockReturnValue(true)

    const created = manager.focusMostRecentOrCreate()

    expect(windows.create).toHaveBeenCalledTimes(2)
    expect(created).toBe(windows.created[1])
  })

  it("returns only the workspace owned by the requesting window", async () => {
    const first = createWorkspace(firstWorkspace)
    const second = createWorkspace(secondWorkspace)
    const store = {
      ...createStore({ version: 1, windows: [first, second] }),
      loadWithStatus: vi.fn(async () => ({
        status: "ok" as const,
        value: { version: 1 as const, windows: [first, second] }
      }))
    }
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const firstWindow = manager.createNew(first) as FakeWindow
    const secondWindow = manager.createNew(second) as FakeWindow
    firstWindow.webContents.emit("did-finish-load")
    secondWindow.webContents.emit("did-finish-load")

    const firstResult = await manager.loadWorkspaceWithStatus(manager.currentOwnerForWebContents(firstWindow.webContents.id)!)
    const secondResult = await manager.loadWorkspaceWithStatus(manager.currentOwnerForWebContents(secondWindow.webContents.id)!)

    expect(firstResult.value).toEqual(first)
    expect(secondResult.value).toEqual(second)
  })

  it("loads a missing workspace through the real snapshot store instance", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-workspace-window-manager-"))
    temporaryDirectories.push(directory)
    const snapshots = new WorkspaceSnapshotStore(join(directory, "workspace.json"), 0)
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots, createWindow: windows.create })
    const window = manager.createNew() as FakeWindow
    window.webContents.emit("did-finish-load")
    const owner = manager.currentOwnerForWebContents(window.webContents.id)
    expect(owner).toBeDefined()

    const result = await manager.loadWorkspaceWithStatus(owner!)

    expect(result).toEqual({
      health: { store: "workspace", status: "defaulted", reason: "missing" },
      value: undefined
    })
  })

  it("returns no workspace data when its owner is replaced during load", async () => {
    const saved = createWorkspace(firstWorkspace)
    let resolveLoad!: (result: LoadResult<StoredWorkspaceDocument>) => void
    const store = {
      ...createStore({ version: 1, windows: [saved] }),
      loadWithStatus: vi.fn(() => new Promise<LoadResult<StoredWorkspaceDocument>>((resolve) => { resolveLoad = resolve }))
    }
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const window = manager.createNew(saved) as FakeWindow
    window.webContents.emit("did-finish-load")
    const owner = manager.currentOwnerForWebContents(window.webContents.id)!

    const loading = manager.loadWorkspaceWithStatus(owner)
    window.webContents.emit("did-start-loading")
    window.webContents.emit("did-finish-load")
    resolveLoad({ status: "ok", value: { version: 1, windows: [saved] } })

    const result = await loading

    expect(result).toEqual({ health: { store: "workspace", status: "ok" } })
  })

  it("does not persist a workspace after a blocked status load", async () => {
    const store = {
      ...createStore(),
      loadWithStatus: vi.fn(async () => ({
        status: "blocked" as const,
        issue: { store: "workspace" as const, reason: "permission" as const, message: "Stored data cannot be accessed due to permissions." }
      }))
    }
    const windows = createWindowFactory()
    const manager = new WorkspaceWindowManager({ snapshots: store, createWindow: windows.create })
    const window = manager.createNew() as FakeWindow
    window.webContents.emit("did-finish-load")
    const owner = manager.currentOwnerForWebContents(window.webContents.id)!

    await expect(manager.loadWorkspaceWithStatus(owner)).resolves.toMatchObject({ health: { status: "blocked" } })
    manager.saveWorkspace(owner, { sessions: [] })
    window.emit("move")

    expect(store.saveWindow).not.toHaveBeenCalled()
    expect(store.updateWindowBounds).not.toHaveBeenCalled()
  })
})

function createStore(document: StoredWorkspaceDocument = { version: 1, windows: [] }) {
  return {
    load: vi.fn(async () => structuredClone(document)),
    saveWindow: vi.fn(),
    removeWindow: vi.fn(),
    updateWindowBounds: vi.fn()
  }
}

function createWindowFactory() {
  const options: Array<WorkspaceWindowOptions | undefined> = []
  const created: FakeWindow[] = []
  let nextId = 21
  return {
    options,
    created,
    create: vi.fn((windowOptions?: WorkspaceWindowOptions) => {
      options.push(windowOptions)
      const window = createWindow(nextId++)
      created.push(window)
      return window
    })
  }
}

function createWindow(id: number): FakeWindow {
  const closedListeners: Array<() => void> = []
  const listeners = new Map<string, Array<() => void>>()
  const webContentsListeners = new Map<string, Array<() => void>>()
  return {
    webContents: {
      id,
      send: vi.fn(),
      once: vi.fn((event: string, listener: () => void) => {
        const once = (): void => {
          listener()
          const entries = webContentsListeners.get(event)
          if (entries) webContentsListeners.set(event, entries.filter((entry) => entry !== once))
        }
        webContentsListeners.set(event, [...(webContentsListeners.get(event) ?? []), once])
      }),
      on: vi.fn((event: string, listener: () => void) => {
        webContentsListeners.set(event, [...(webContentsListeners.get(event) ?? []), listener])
      }),
      emit: (event: string) => webContentsListeners.get(event)?.forEach((listener) => listener())
    },
    maximize: vi.fn(),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getBounds: vi.fn(() => ({ x: 18, y: 24, width: 1440, height: 900 })),
    isMaximized: vi.fn(() => false),
    once: vi.fn((event: "closed", listener: () => void) => {
      if (event === "closed") closedListeners.push(listener)
    }),
    on: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
    }),
    emit: (event: string) => listeners.get(event)?.forEach((listener) => listener()),
    close: () => closedListeners.forEach((listener) => listener())
  }
}

type FakeWindow = Omit<WorkspaceWindow, "maximize" | "isMinimized" | "restore" | "show" | "focus" | "on"> & {
  webContents: WorkspaceWindow["webContents"] & {
    on(event: string, listener: () => void): void
    emit(event: string): void
  }
  maximize: Mock<() => void>
  isMinimized: Mock<() => boolean>
  restore: Mock<() => void>
  show: Mock<() => void>
  focus: Mock<() => void>
  on(event: string, listener: () => void): void
  emit(event: string): void
  close(): void
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function createWorkspace(
  workspaceId: string,
  bounds?: { x: number; y: number; width: number; height: number },
  maximized = false
): StoredWorkspaceWindow {
  return { workspaceId, bounds, maximized, sessions: [] }
}
