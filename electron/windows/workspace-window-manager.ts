import { randomUUID } from "node:crypto"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { StorageBlockedError, type LoadResult, type StorageHealth, type StorageIssue } from "../storage/storage-result"
import type { WorkspaceSnapshotStore } from "../storage/workspace-store"
import type { StoredWorkspaceDocument, StoredWorkspaceWindow } from "../storage/types"
import type { BootstrapResource } from "../ipc/bridge-contract"

export interface WorkspaceWindowOptions {
  settingsPage?: "settings" | "trust"
  x?: number
  y?: number
  width?: number
  height?: number
}

export interface WorkspaceWindow {
  close(): void
  readonly webContents: {
    readonly id: number
    send(channel: string, ...args: unknown[]): void
    once(event: "did-finish-load", listener: () => void): void
    on(event: "did-finish-load" | "did-start-loading" | "render-process-gone", listener: () => void): void
  }
  once(event: "closed", listener: () => void): void
  on(event: "close" | "move" | "resize" | "focus", listener: () => void): void
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  getBounds(): { x: number; y: number; width: number; height: number }
  isMaximized(): boolean
  maximize(): void
}

export type WindowLifecycleEvent =
  | { kind: "renderer-ready"; owner: RuntimeOwner }
  | { kind: "renderer-reload" | "renderer-gone"; owner: RuntimeOwner }
  | { kind: "window-closed"; webContentsId: number }

export interface WorkspaceWindowManagerOptions {
  snapshots: Pick<WorkspaceSnapshotStore, "load" | "saveWindow" | "removeWindow" | "updateWindowBounds"> & {
    loadWithStatus?: (options?: { consumeHealth?: boolean; reload?: boolean }) => Promise<LoadResult<StoredWorkspaceDocument>>
  }
  createWindow(options?: WorkspaceWindowOptions): WorkspaceWindow
  windowPlacement?: {
    maximize(window: WorkspaceWindow): void
    isMaximized(window: WorkspaceWindow): boolean
    boundsToSave(window: WorkspaceWindow): { x: number; y: number; width: number; height: number }
  }
  onWindowClosed?(ownerWebContentsId: number): Promise<void> | void
  onRendererReleased?(owner: RuntimeOwner): Promise<void> | void
  onLifecycle?(event: WindowLifecycleEvent): void
  preserveLastWindowWorkspace?: boolean
  workspacePersistenceBlocked?: boolean
}

interface RendererGenerationRecord {
  generation: number
  owner?: RuntimeOwner
  readyWaiters: Set<RendererReadyWaiter>
}

interface RendererReadyWaiter {
  resolve(owner: RuntimeOwner): void
  reject(error: RendererReadinessError): void
}

export class RendererReadinessError extends Error {
  public constructor(public readonly reason: "timeout" | "cancelled") {
    super(reason === "timeout" ? "Workspace did not become ready. Reload this window and try again." : "Workspace loading was interrupted.")
    this.name = "RendererReadinessError"
  }
}

export class WorkspaceWindowManager {
  private readonly settingsByWorkspace = new Map<number, WorkspaceWindow>()
  private readonly workspaceByWebContentsId = new Map<number, string>()
  private readonly windows = new Map<number, WorkspaceWindow>()
  private readonly focusedWebContentsIds = new Set<number>()
  private readonly rendererGenerations = new Map<number, RendererGenerationRecord>()
  private workspacePersistenceBlocked: boolean
  private quitting = false

  public constructor(private readonly options: WorkspaceWindowManagerOptions) {
    this.workspacePersistenceBlocked = options.workspacePersistenceBlocked === true
  }

  public createNew(snapshot?: StoredWorkspaceWindow): WorkspaceWindow {
    const window = this.options.createWindow(snapshot?.bounds)
    const ownerWebContentsId = window.webContents.id
    const workspaceId = snapshot?.workspaceId ?? randomUUID()
    this.workspaceByWebContentsId.set(ownerWebContentsId, workspaceId)
    this.registerWindow(window)
    if (snapshot?.maximized) {
      if (this.options.windowPlacement) this.options.windowPlacement.maximize(window)
      else window.maximize()
    }
    window.on("move", () => this.captureWindowBounds(ownerWebContentsId))
    window.on("resize", () => this.captureWindowBounds(ownerWebContentsId))
    window.on("close", () => this.captureWindowBounds(ownerWebContentsId))
    window.on("focus", () => this.recordFocus(window, ownerWebContentsId))
    return window
  }

  public openSettings(owner: RuntimeOwner, page: "settings" | "trust"): WorkspaceWindow {
    const id = owner.webContentsId
    if (!this.windowForOwner(owner) || !this.workspaceByWebContentsId.has(id) || this.quitting) throw new Error("Workspace unavailable")
    const current = this.settingsByWorkspace.get(id)
    if (current && !current.isDestroyed()) {
      if (current.isMinimized()) current.restore()
      current.show()
      current.focus()
      return current
    }
    const window = this.options.createWindow({ settingsPage: page })
    this.settingsByWorkspace.set(id, window)
    // A settings renderer needs its own IPC owner, but never a workspace snapshot.
    this.registerWindow(window)
    return window
  }

  private registerWindow(window: WorkspaceWindow): void {
    const ownerWebContentsId = window.webContents.id
    this.windows.set(ownerWebContentsId, window)
    const rendererRecord = this.rendererGenerations.get(ownerWebContentsId)
    if (rendererRecord) {
      this.cancelReadyWaiters(rendererRecord)
      rendererRecord.owner = undefined
    } else this.rendererGenerations.set(ownerWebContentsId, { generation: 0, readyWaiters: new Set() })
    window.webContents.on("did-finish-load", () => {
      const record = this.rendererGenerations.get(ownerWebContentsId)
      if (!record || this.windows.get(ownerWebContentsId) !== window) return
      const owner: RuntimeOwner = {
        webContentsId: ownerWebContentsId,
        rendererGeneration: record.generation + 1
      }
      record.generation = owner.rendererGeneration
      record.owner = owner
      for (const waiter of [...record.readyWaiters]) waiter.resolve(owner)
      this.emitLifecycle({ kind: "renderer-ready", owner })
    })
    window.webContents.on("did-start-loading", () => {
      this.invalidateRenderer(window, ownerWebContentsId, "renderer-reload")
    })
    window.webContents.on("render-process-gone", () => {
      this.invalidateRenderer(window, ownerWebContentsId, "renderer-gone")
    })
    window.once("closed", () => {
      void this.handleClosed(ownerWebContentsId)
    })
  }

  public focusMostRecentOrCreate(): WorkspaceWindow {
    const target = this.mostRecentLiveWindow()
    if (!target) return this.createNew()

    if (target.isMinimized()) target.restore()
    target.show()
    target.focus()
    return target
  }

  public async restoreWindows(): Promise<WorkspaceWindow[]> {
    const result = await this.loadSnapshotWithStatus({ consumeHealth: false })
    if (result.status === "blocked") {
      this.workspacePersistenceBlocked = true
      return []
    }
    this.workspacePersistenceBlocked = false
    return result.value.windows.map((window) => this.createNew(window))
  }

  public workspaceForWebContents(ownerWebContentsId: number): string | undefined {
    return this.workspaceByWebContentsId.get(ownerWebContentsId)
  }

  public isLastWorkspace(id: number): boolean {
    return this.workspaceByWebContentsId.size === 1 && this.workspaceByWebContentsId.has(id)
  }

  public currentOwnerForWebContents(webContentsId: number): RuntimeOwner | undefined {
    return this.rendererGenerations.get(webContentsId)?.owner
  }

  public waitForCurrentOwner(webContentsId: number): Promise<RuntimeOwner> {
    const window = this.windows.get(webContentsId)
    const record = this.rendererGenerations.get(webContentsId)
    if (!window || window.isDestroyed() || !record || this.quitting) return Promise.reject(new RendererReadinessError("cancelled"))
    if (record.owner) return Promise.resolve(record.owner)
    return new Promise<RuntimeOwner>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const complete = (settle: () => void): void => {
        if (!record.readyWaiters.delete(waiter)) return
        clearTimeout(timer)
        settle()
      }
      const waiter: RendererReadyWaiter = {
        resolve: (owner) => complete(() => resolve(owner)),
        reject: (error) => complete(() => reject(error))
      }
      record.readyWaiters.add(waiter)
      timer = setTimeout(() => waiter.reject(new RendererReadinessError("timeout")), 10_000)
    })
  }

  public windowForOwner(owner: RuntimeOwner): WorkspaceWindow | undefined {
    const currentOwner = this.currentOwnerForWebContents(owner.webContentsId)
    if (!currentOwner || !sameRuntimeOwner(currentOwner, owner)) return undefined
    return this.windows.get(owner.webContentsId)
  }

  public windowForWebContents(ownerWebContentsId: number): WorkspaceWindow | undefined {
    return this.windows.get(ownerWebContentsId)
  }

  public sendToOwner(owner: RuntimeOwner, channel: string, ...args: unknown[]): boolean {
    const window = this.windowForOwner(owner)
    if (!window) return false
    try {
      if (window.isDestroyed()) return false
      window.webContents.send(channel, ...args)
      return true
    } catch {
      return false
    }
  }

  public ownerWebContentsIds(): number[] {
    return [...this.windows.keys()]
  }

  public async loadWorkspace(owner: RuntimeOwner): Promise<StoredWorkspaceWindow | undefined> {
    const result = await this.loadWorkspaceWithStatus(owner)
    if (result.health.status === "blocked") throw new StorageBlockedError(toStorageIssue(result.health))
    return result.value
  }

  public async loadWorkspaceWithStatus(
    owner: RuntimeOwner,
    options: { consumeHealth?: boolean } = {}
  ): Promise<BootstrapResource<StoredWorkspaceWindow | undefined>> {
    const window = this.windowForOwner(owner)
    const workspaceId = this.workspaceForWebContents(owner.webContentsId)
    if (!window || !workspaceId) return emptyWorkspaceResource()

    const result = await this.loadSnapshotWithStatus({
      consumeHealth: options.consumeHealth,
      reload: options.consumeHealth === true
    })
    if (!this.windowForOwner(owner)) return emptyWorkspaceResource()
    if (result.status === "blocked") {
      this.workspacePersistenceBlocked = true
      return { health: healthFromLoadResult(result) }
    }

    this.workspacePersistenceBlocked = false
    return {
      health: healthFromLoadResult(result),
      value: result.value.windows.find((candidate) => candidate.workspaceId === workspaceId)
    }
  }

  public saveWorkspace(
    owner: RuntimeOwner,
    snapshot: Omit<StoredWorkspaceWindow, "workspaceId" | "bounds" | "maximized">
  ): void {
    if (this.workspacePersistenceBlocked) return
    const window = this.windowForOwner(owner)
    const workspaceId = this.workspaceForWebContents(owner.webContentsId)
    if (!workspaceId || !window || window.isDestroyed()) throw new Error("Workspace window was not found")
    this.options.snapshots.saveWindow({
      ...snapshot,
      workspaceId,
      bounds: this.options.windowPlacement?.boundsToSave(window) ?? window.getBounds(),
      maximized: this.options.windowPlacement?.isMaximized(window) ?? window.isMaximized()
    })
  }

  public flushWindowBounds(): void {
    for (const ownerWebContentsId of this.windows.keys()) this.captureWindowBounds(ownerWebContentsId)
  }

  public removeWorkspaceForWindow(ownerWebContentsId: number): void {
    this.workspaceByWebContentsId.delete(ownerWebContentsId)
    this.windows.delete(ownerWebContentsId)
    this.focusedWebContentsIds.delete(ownerWebContentsId)
    const rendererRecord = this.rendererGenerations.get(ownerWebContentsId)
    if (rendererRecord) {
      this.cancelReadyWaiters(rendererRecord)
      rendererRecord.owner = undefined
    }
  }

  public beginQuit(): void {
    this.quitting = true
    for (const record of this.rendererGenerations.values()) this.cancelReadyWaiters(record)
  }

  public endQuitForTest(): void {
    this.quitting = false
  }

  public async handleClosed(ownerWebContentsId: number): Promise<void> {
    const workspaceId = this.workspaceForWebContents(ownerWebContentsId)
    const preserveLastWindowWorkspace = this.options.preserveLastWindowWorkspace === true && this.workspaceByWebContentsId.size === 1
    const removeWorkspace = !this.quitting && !preserveLastWindowWorkspace && workspaceId !== undefined
    const closing = this.windows.get(ownerWebContentsId)
    this.removeWorkspaceForWindow(ownerWebContentsId)
    const settings = this.settingsByWorkspace.get(ownerWebContentsId)
    for (const [id, child] of this.settingsByWorkspace) {
      if (id === ownerWebContentsId || child === closing) this.settingsByWorkspace.delete(id)
    }
    if (settings && !settings.isDestroyed()) settings.close()
    this.emitLifecycle({ kind: "window-closed", webContentsId: ownerWebContentsId })
    if (removeWorkspace && !this.workspacePersistenceBlocked) this.options.snapshots.removeWindow(workspaceId)
    try {
      await this.options.onWindowClosed?.(ownerWebContentsId)
    } catch {
      // Window-close cleanup is best effort and must not escape the close handler.
    }
  }

  private invalidateRenderer(
    window: WorkspaceWindow,
    webContentsId: number,
    kind: "renderer-reload" | "renderer-gone"
  ): void {
    if (this.windows.get(webContentsId) !== window) return
    const record = this.rendererGenerations.get(webContentsId)
    const owner = record?.owner
    if (!record) return
    this.cancelReadyWaiters(record)
    if (!owner) return
    record.owner = undefined
    this.emitLifecycle({ kind, owner })
    this.releaseRenderer(owner)
  }

  private cancelReadyWaiters(record: RendererGenerationRecord): void {
    for (const waiter of [...record.readyWaiters]) waiter.reject(new RendererReadinessError("cancelled"))
  }

  private releaseRenderer(owner: RuntimeOwner): void {
    try {
      const cleanup = this.options.onRendererReleased?.(owner)
      void Promise.resolve(cleanup).catch(() => undefined)
    } catch {
      // Renderer cleanup must not escape the native window event callback.
    }
  }

  private emitLifecycle(event: WindowLifecycleEvent): void {
    try {
      this.options.onLifecycle?.(event)
    } catch {
      // Lifecycle observers are best effort and must not affect window state.
    }
  }

  private captureWindowBounds(ownerWebContentsId: number): void {
    if (this.workspacePersistenceBlocked) return
    const workspaceId = this.workspaceForWebContents(ownerWebContentsId)
    const window = this.windowForWebContents(ownerWebContentsId)
    if (!workspaceId || !window || window.isDestroyed()) return
    this.options.snapshots.updateWindowBounds(workspaceId, {
      bounds: this.options.windowPlacement?.boundsToSave(window) ?? window.getBounds(),
      maximized: this.options.windowPlacement?.isMaximized(window) ?? window.isMaximized()
    })
  }

  private recordFocus(window: WorkspaceWindow, ownerWebContentsId: number): void {
    if (this.windows.get(ownerWebContentsId) !== window || window.isDestroyed()) return
    this.focusedWebContentsIds.delete(ownerWebContentsId)
    this.focusedWebContentsIds.add(ownerWebContentsId)
  }

  private mostRecentLiveWindow(): WorkspaceWindow | undefined {
    const focusedIds = [...this.focusedWebContentsIds].reverse()
    for (const ownerWebContentsId of focusedIds) {
      const window = this.windowForLiveWebContents(ownerWebContentsId)
      if (window) return window
    }

    const entries = [...this.workspaceByWebContentsId.entries()].reverse()
    for (const [ownerWebContentsId] of entries) {
      const window = this.windowForLiveWebContents(ownerWebContentsId)
      if (window) return window
    }

    return undefined
  }

  private windowForLiveWebContents(ownerWebContentsId: number): WorkspaceWindow | undefined {
    const window = this.windows.get(ownerWebContentsId)
    if (!window || window.isDestroyed()) return undefined
    return window
  }

  private async loadSnapshotWithStatus(options: { consumeHealth?: boolean; reload?: boolean }): Promise<LoadResult<StoredWorkspaceDocument>> {
    const loadWithStatus = this.options.snapshots.loadWithStatus
    if (loadWithStatus) {
      try {
        return await loadWithStatus.call(this.options.snapshots, options)
      } catch (error) {
        return { status: "blocked", issue: safeStorageIssue(error) }
      }
    }
    try {
      return { status: "ok", value: await this.options.snapshots.load() }
    } catch (error) {
      return { status: "blocked", issue: safeStorageIssue(error) }
    }
  }
}

function healthFromLoadResult(result: LoadResult<StoredWorkspaceDocument>): StorageHealth {
  if (result.status === "blocked") {
    return {
      store: "workspace",
      status: "blocked",
      reason: result.issue.reason,
      message: result.issue.message
    }
  }
  if (result.status === "recovered") return { store: "workspace", status: "recovered", source: "backup" }
  if (result.status === "defaulted") return { store: "workspace", status: "defaulted", reason: result.reason }
  return { store: "workspace", status: "ok" }
}

function emptyWorkspaceResource(): BootstrapResource<StoredWorkspaceWindow | undefined> {
  return { health: { store: "workspace", status: "ok" } }
}

function toStorageIssue(health: Extract<StorageHealth, { status: "blocked" }>): StorageIssue {
  return {
    store: "workspace",
    reason: health.reason,
    message: health.message
  }
}

function safeStorageIssue(error: unknown): StorageIssue {
  const reason = error instanceof StorageBlockedError ? error.issue.reason : "unavailable"
  const message = reason === "permission"
    ? "Stored data cannot be accessed due to permissions."
    : reason === "conflict"
      ? "Stored data conflicts with unsaved changes."
      : reason === "corrupt"
        ? "Stored data is corrupt."
        : reason === "recovery-failed"
          ? "Stored data recovery failed."
          : "Stored data is unavailable."
  return { store: "workspace", reason, message }
}
