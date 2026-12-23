import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import type { StorageHealth, StorageKind } from "../storage/storage-result"
import type { AppSettings, HostProfile, StoredTerminalLayout, StoredWorkspaceSession } from "../storage/types"
import { RendererReadinessError } from "../windows/workspace-window-manager"
import { type AppBootstrapSnapshot, type BootstrapResource, type BootstrapHostProfile, type BootstrapResourceName, ipcChannels, toRendererHost, type WorkspaceSaveRequest } from "./bridge-contract"
import { isValidSessionId } from "./validation"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { normalizeDimensions, assertCurrentOwner, currentOwnerForWebContents, isRecord, isBoundedString } from "./guards"
import { loadValueResource, sanitizeHealth, blockedResource } from "./storage-resources"

const bootstrapResourceNames: BootstrapResourceName[] = [
  "settings",
  "history",
  "workspace",
  "hosts",
  "credentials",
  "hostKeys"
]

export function registerBootstrapHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  handle(ipcChannels.workspaceLoad, (event) => dependencies.windows.loadWorkspace(currentOwnerForWebContents(dependencies, event.sender.id)))
  handle(ipcChannels.workspaceSave, (event, value: unknown) => {
    dependencies.windows.saveWorkspace(currentOwnerForWebContents(dependencies, event.sender.id), normalizeWorkspaceSaveRequest(value))
  })
  handle(ipcChannels.bootstrapLoad, async (event): Promise<AppBootstrapSnapshot> => {
    const owner = dependencies.windows.currentOwnerForWebContents(event.sender.id) ?? await waitForBootstrapOwner(dependencies, event)
    const snapshot = await loadBootstrapSnapshot(dependencies, owner)
    assertCurrentOwner(dependencies, owner)
    // An unreadable store is not evidence of an empty installation.
    dependencies.diagnostics.record({
      category: "window", action: "bootstrap-ready",
      details: {
        webContentsId: event.sender.id,
        hosts: snapshot.hosts.health.status,
        workspace: snapshot.workspace.health.status,
        credentials: snapshot.credentials.health.status,
        hostKeys: snapshot.hostKeys.health.status,
        ...(snapshot.hosts.value && { hostCount: snapshot.hosts.value.length }),
        ...(snapshot.workspace.health.status !== "blocked" && { sessionCount: snapshot.workspace.value?.sessions.length ?? 0 })
      }
    })
    return snapshot
  })
  handle(ipcChannels.bootstrapRetry, async (event, value: unknown): Promise<Partial<AppBootstrapSnapshot>> => {
    const resources = normalizeBootstrapRetryResources(value)
    const owner = dependencies.windows.currentOwnerForWebContents(event.sender.id) ?? await waitForBootstrapOwner(dependencies, event)
    const selected = await Promise.allSettled(resources.map((resource) => loadBootstrapResource(dependencies, owner, resource)))
    assertCurrentOwner(dependencies, owner)
    const result: Partial<AppBootstrapSnapshot> = {}
    for (let index = 0; index < resources.length; index += 1) {
      const resource = resources[index]
      const settled = selected[index]
      result[resource] = settled.status === "fulfilled"
        ? settled.value as never
        : blockedResource(resourceStore(resource), settled.reason) as never
    }
    return result
  })
}

function normalizeWorkspaceSaveRequest(value: unknown): WorkspaceSaveRequest {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error("Invalid workspace snapshot")
  const sessions = value.sessions.map(normalizeWorkspaceSession)
  const sessionIds = new Set<string>()
  for (const session of sessions) {
    if (sessionIds.has(session.sessionId)) throw new Error("Invalid workspace snapshot")
    sessionIds.add(session.sessionId)
  }
  if (value.activeSessionId !== undefined && (!isValidSessionId(value.activeSessionId) || !sessionIds.has(value.activeSessionId))) {
    throw new Error("Invalid workspace snapshot")
  }
  const layout = value.layout === undefined ? undefined : normalizeWorkspaceLayout(value.layout, sessionIds)
  return {
    sessions,
    ...(typeof value.activeSessionId === "string" ? { activeSessionId: value.activeSessionId } : {}),
    ...(layout ? { layout } : {})
  }
}

function normalizeWorkspaceSession(value: unknown): StoredWorkspaceSession {
  if (!isRecord(value) || !isValidSessionId(value.sessionId) || !isBoundedString(value.hostId, 128) || !isBoundedString(value.label, 128)) {
    throw new Error("Invalid workspace snapshot")
  }
  const kind = value.kind === "sftp" || value.kind === "pf" ? value.kind : "ssh"
  if (kind === "ssh") return { sessionId: value.sessionId, hostId: value.hostId, label: value.label, ...normalizeDimensions(value.cols, value.rows) }
  if (kind === "sftp") {
    if (value.path !== undefined && !isBoundedString(value.path, 4_096)) throw new Error("Invalid workspace snapshot")
    return { sessionId: value.sessionId, hostId: value.hostId, label: value.label, kind, path: typeof value.path === "string" ? value.path : "/" }
  }
  if (value.profileId !== undefined && !isBoundedString(value.profileId, 128)) throw new Error("Invalid workspace snapshot")
  if (value.applicationProtocol !== undefined && value.applicationProtocol !== "http" && value.applicationProtocol !== "https") throw new Error("Invalid workspace snapshot")
  return {
    sessionId: value.sessionId,
    hostId: value.hostId,
    label: value.label,
    kind,
    ...(typeof value.profileId === "string" ? { profileId: value.profileId } : {}),
    ...(value.applicationProtocol ? { applicationProtocol: value.applicationProtocol } : {})
  }
}

function normalizeWorkspaceLayout(value: unknown, sessionIds: Set<string>): StoredTerminalLayout {
  if (!isRecord(value)) throw new Error("Invalid workspace snapshot")
  if (value.kind === "leaf") {
    if (!isValidSessionId(value.sessionId) || !sessionIds.has(value.sessionId)) throw new Error("Invalid workspace snapshot")
    return { kind: "leaf", sessionId: value.sessionId }
  }
  if (value.kind !== "split" || value.direction !== "horizontal") throw new Error("Invalid workspace snapshot")
  if (typeof value.ratio !== "number" || !Number.isFinite(value.ratio)) throw new Error("Invalid workspace snapshot")
  return {
    kind: "split",
    direction: "horizontal",
    ratio: Math.max(0.2, Math.min(0.8, value.ratio)),
    first: normalizeWorkspaceLayout(value.first, sessionIds),
    second: normalizeWorkspaceLayout(value.second, sessionIds)
  }
}

async function loadBootstrapSnapshot(
  dependencies: IpcDependencies,
  owner: RuntimeOwner
): Promise<AppBootstrapSnapshot> {
  const settled = await Promise.allSettled([
    loadBootstrapResource(dependencies, owner, "settings"),
    loadBootstrapResource(dependencies, owner, "history"),
    loadBootstrapResource(dependencies, owner, "workspace"),
    loadBootstrapResource(dependencies, owner, "hosts"),
    loadBootstrapResource(dependencies, owner, "credentials"),
    loadBootstrapResource(dependencies, owner, "hostKeys")
  ])
  return {
    settings: settledResource(settled[0], "settings") as BootstrapResource<AppSettings>,
    history: settledResource(settled[1], "history") as BootstrapResource<import("../storage/types").ConnectionHistoryItem[]>,
    workspace: settledResource(settled[2], "workspace") as BootstrapResource<import("../storage/types").StoredWorkspaceWindow | undefined>,
    hosts: settledResource(settled[3], "hosts") as BootstrapResource<BootstrapHostProfile[]>,
    credentials: settledResource(settled[4], "credentials") as BootstrapResource<never>,
    hostKeys: settledResource(settled[5], "hostKeys") as BootstrapResource<never>
  }
}

function loadBootstrapResource(
  dependencies: IpcDependencies,
  owner: RuntimeOwner,
  resource: BootstrapResourceName
): Promise<BootstrapResource<unknown>> {
  switch (resource) {
    case "settings":
      return loadValueResource("settings", () => dependencies.settings.loadWithStatus({ consumeHealth: true }))
    case "history":
      return loadValueResource("history", () => dependencies.history.loadWithStatus({ consumeHealth: true }))
    case "workspace":
      return loadWorkspaceResource(dependencies, owner)
    case "hosts":
      return loadValueResource<HostProfile[], BootstrapHostProfile[]>(
        "hosts",
        () => dependencies.mutations.run(() => dependencies.hosts.loadWithStatus({ consumeHealth: true })),
        (profiles) => profiles.map(toRendererHost)
      )
    case "credentials":
      return loadHealthResource("credentials", () => dependencies.mutations.run(() => dependencies.credentials.health({ consumeHealth: true })))
    case "hostKeys":
      return loadHealthResource("hostKeys", () => dependencies.hostKeys.health({ consumeHealth: true }))
  }
}

async function loadWorkspaceResource(
  dependencies: IpcDependencies,
  owner: RuntimeOwner
): Promise<BootstrapResource<unknown>> {
  try {
    const resource = await dependencies.windows.loadWorkspaceWithStatus(owner, { consumeHealth: true })
    const health = sanitizeHealth("workspace", resource.health)
    if (health.status === "blocked") return { health }
    return { health, value: resource.value }
  } catch (error) {
    return blockedResource("workspace", error)
  }
}

async function loadHealthResource(
  store: StorageKind,
  load: () => Promise<StorageHealth>
): Promise<BootstrapResource<never>> {
  try {
    return { health: sanitizeHealth(store, await load()) }
  } catch (error) {
    return blockedResource(store, error)
  }
}

function settledResource(
  settled: PromiseSettledResult<BootstrapResource<unknown>>,
  resource: BootstrapResourceName
): BootstrapResource<unknown> {
  return settled.status === "fulfilled"
    ? settled.value
    : blockedResource(resourceStore(resource), settled.reason)
}

function resourceStore(resource: BootstrapResourceName): StorageKind {
  return resource
}

function normalizeBootstrapRetryResources(value: unknown): BootstrapResourceName[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Retry resources must be non-empty")
  if (value.length > bootstrapResourceNames.length) throw new Error("Retry resources must include at most six resources")
  const resources: BootstrapResourceName[] = []
  const seen = new Set<string>()
  for (const candidate of value) {
    if (typeof candidate !== "string" || !bootstrapResourceNames.includes(candidate as BootstrapResourceName)) {
      throw new Error("Retry resources must use known resource names")
    }
    if (seen.has(candidate)) throw new Error("Retry resources must not contain duplicates")
    seen.add(candidate)
    resources.push(candidate as BootstrapResourceName)
  }
  return resources
}

async function waitForBootstrapOwner(dependencies: IpcDependencies, event: Electron.IpcMainInvokeEvent): Promise<RuntimeOwner> {
  try {
    const frame = event.senderFrame
    if (!frame) throw new RendererReadinessError("cancelled")
    const processId = frame.processId
    const routingId = frame.routingId
    const frameToken = frame.frameToken
    const assertFrame = (): void => {
      const current = event.sender.mainFrame
      if (frame.isDestroyed() || frame.detached || current.processId !== processId || current.routingId !== routingId || current.frameToken !== frameToken) {
        throw new RendererReadinessError("cancelled")
      }
    }
    assertFrame()
    const owner = await dependencies.windows.waitForCurrentOwner(event.sender.id)
    assertFrame()
    const currentOwner = dependencies.windows.currentOwnerForWebContents(event.sender.id)
    if (!currentOwner || !sameRuntimeOwner(currentOwner, owner)) throw new RendererReadinessError("cancelled")
    return owner
  } catch (error) {
    try {
      dependencies.diagnostics.record({ category: "window", action: "bootstrap-owner-unavailable", reason: error instanceof RendererReadinessError ? error.reason : "unavailable", details: { webContentsId: event.sender.id } })
    } catch { /* Reporting must not change readiness or expose native errors. */ }
    throw error instanceof RendererReadinessError ? error : new RendererReadinessError("cancelled")
  }
}
