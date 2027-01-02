import { randomUUID } from "node:crypto"
import { shell } from "electron"
import { sanitizeDiagnosticReason } from "../diagnostics/sanitize"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import type { ForwardingManager } from "../ports/forwarding-manager"
import type { ForwardingProfileRequest, ForwardingProfileView, ForwardingSpec } from "../ports/types"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { assertCurrentOwner, currentOwnerForWebContents, assertOwnedConnection, assertOwnedForwarding, isNonBlankBoundedString, assertId, requireHost, isValidRemotePort, isRecord, isPlainRecord, isBoundedString } from "./guards"

export function registerForwardingHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  handle(ipcChannels.portsOpenWorkspace, async (event, workspaceId: unknown, hostId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "PF workspace")
    assertId(hostId, "host")
    // Resolve Host/credentials inside acquire, after registering the cancellable
    // workspace so a concurrent close cannot leave a late connection behind.
    await dependencies.ports.openWorkspace(workspaceId, hostId, owner)
  })
  handle(ipcChannels.portsCloseWorkspace, async (event, workspaceId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(workspaceId, "PF workspace")
    await dependencies.ports.closeWorkspace(workspaceId, owner)
  })
  handle(ipcChannels.portsScan, async (event, connectionId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const workspace = isRecord(connectionId)
    const target = workspace ? connectionId.workspaceId : connectionId
    if (workspace) assertId(target, "PF workspace")
    else assertOwnedConnection(dependencies, owner, target)
    try {
      return workspace
        ? await dependencies.ports.scanWorkspace(target, owner)
        : await dependencies.ports.scan(target)
    } catch (error) {
      const reason = sanitizeDiagnosticReason(isRecord(error) ? error.reason : undefined) ?? "unknown"
      dependencies.diagnostics.record({ category: "forwarding", action: "scan-failed", reason })
      // Server errors may contain hostnames, account details or command output.
      throw new Error(`Port scan failed: ${reason}`)
    }
  })
  handle(ipcChannels.portsStart, (event, connectionId: unknown, spec: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedConnection(dependencies, owner, connectionId)
    if (!isValidForwardingSpec(spec)) throw new Error("Invalid forwarding request")
    return dependencies.forwarding.start(connectionId, spec, owner)
  })
  handle(ipcChannels.portsResume, async (event, forwardingId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedForwarding(dependencies, owner, forwardingId)
    return dependencies.forwarding.resume(forwardingId)
  })
  handle(ipcChannels.portsStop, async (event, forwardingId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedForwarding(dependencies, owner, forwardingId)
    await dependencies.forwarding.stop(forwardingId)
  })
  handle(ipcChannels.portsList, (event) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    return dependencies.forwarding
      .list()
      .filter((forwarding) => {
        const forwardingOwner = dependencies.forwarding.ownerForForwarding(forwarding.id)
        return forwardingOwner !== undefined && sameRuntimeOwner(forwardingOwner, owner)
      })
  })
  handle(ipcChannels.portsListOverview, async (event): Promise<ForwardingProfileView[]> => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertCurrentOwner(dependencies, owner)
    return listForwardingViews(dependencies, owner)
  })
  handle(ipcChannels.portsListForHost, async (event, hostId: unknown): Promise<ForwardingProfileView[]> => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(hostId, "host")
    await requireHost(dependencies, hostId)
    assertCurrentOwner(dependencies, owner)
    return listForwardingViews(dependencies, owner, hostId)
  })
  handle(ipcChannels.portsCreateProfile, async (event, hostId: unknown, value: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(hostId, "host")
    const request = normalizeForwardingProfileRequest(value)
    const store = requireForwardingProfileStore(dependencies)
    const now = new Date().toISOString()
    const profile = {
      id: randomUUID(),
      hostId,
      ...request,
      autoStart: false,
      createdAt: now,
      updatedAt: now
    }
    await dependencies.mutations.run(async () => {
      await requireHost(dependencies, hostId)
      assertCurrentOwner(dependencies, owner)
      await store.save(profile)
    })
    return profile
  })
  handle(ipcChannels.portsUpdateProfile, async (event, profileId: unknown, value: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(profileId, "forwarding profile")
    const request = normalizeForwardingProfileRequest(value)
    const store = requireForwardingProfileStore(dependencies)
    return dependencies.mutations.run(async () => {
      const existing = await store.get(profileId)
      if (!existing) throw new Error("Forwarding profile was not found")
      await requireHost(dependencies, existing.hostId)
      const profile = {
        ...existing,
        ...request,
        autoStart: request.autoStart ?? existing.autoStart,
        updatedAt: new Date().toISOString()
      }
      assertCurrentOwner(dependencies, owner)
      await store.save(profile)
      return profile
    })
  })
  handle(ipcChannels.portsRemoveProfile, async (event, profileId: unknown): Promise<void> => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(profileId, "forwarding profile")
    const store = requireForwardingProfileStore(dependencies)
    const existing = await store.get(profileId)
    if (!existing) return
    assertCurrentOwner(dependencies, owner)
    await dependencies.mutations.run(async () => {
      assertCurrentOwner(dependencies, owner)
      await dependencies.forwarding.stopProfile(profileId, owner)
      await store.remove(profileId)
      dependencies.forwarding.forgetProfileResult(profileId)
    })
  })
  handle(ipcChannels.portsStartProfile, async (event, profileId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertId(profileId, "forwarding profile")
    const store = requireForwardingProfileStore(dependencies)
    let starting: ReturnType<ForwardingManager["startProfile"]> | undefined
    await dependencies.mutations.run(async () => {
      const profile = await store.get(profileId)
      if (!profile) throw new Error("Forwarding profile was not found")
      await requireHost(dependencies, profile.hostId)
      assertCurrentOwner(dependencies, owner)
      starting = dependencies.forwarding.startProfile(profile, owner)
      void starting.catch(() => undefined)
    })
    if (!starting) throw new Error("Port forwarding could not be started")
    return starting
  })
  handle(ipcChannels.portsOpenAddress, async (event, forwardingId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedForwarding(dependencies, owner, forwardingId)
    const forwarding = dependencies.forwarding.get(forwardingId)
    if (!forwarding || forwarding.status !== "forwarding") throw new Error("Forwarding is not active")
    const host = forwarding.localAddress.includes(":") ? `[${forwarding.localAddress}]` : forwarding.localAddress
    await shell.openExternal(`http://${host}:${forwarding.localPort}`)
  })
}

function requireForwardingProfileStore(dependencies: IpcDependencies): NonNullable<IpcDependencies["forwardingProfiles"]> {
  if (!dependencies.forwardingProfiles) throw new Error("Forwarding profile storage is unavailable")
  return dependencies.forwardingProfiles
}

async function listForwardingViews(
  dependencies: IpcDependencies,
  owner: RuntimeOwner,
  hostId?: string
): Promise<ForwardingProfileView[]> {
  const store = requireForwardingProfileStore(dependencies)
  // An activation event may have triggered this read before its timestamp reached disk.
  const profiles = await dependencies.mutations.run(() => store.list(hostId))
  const runtimes = dependencies.forwarding.list()
    .filter((runtime) => runtime.profileId !== undefined)
    .filter((runtime) => hostId === undefined || runtime.hostId === hostId)
    .filter((runtime) => runtime.status === "stopped" || (() => {
      const runtimeOwner = dependencies.forwarding.ownerForForwarding(runtime.id)
      return runtimeOwner !== undefined && sameRuntimeOwner(runtimeOwner, owner)
    })())
  const runtimeByProfile = new Map<string, typeof runtimes[number]>()
  for (const runtime of runtimes) {
    if (runtime.profileId) runtimeByProfile.set(runtime.profileId, runtime)
  }
  return profiles.map((profile) => ({
    profile,
    runtime: runtimeByProfile.get(profile.id)
  }))
}

function normalizeForwardingProfileRequest(value: unknown): ForwardingProfileRequest {
  if (!isPlainRecord(value)) throw new Error("Invalid forwarding profile request")
  if (!isNonBlankBoundedString(value.name, 256)) throw new Error("Forwarding profile name is required")
  if (value.description !== undefined && (typeof value.description !== "string" || value.description.length > 10_000)) {
    throw new Error("Invalid forwarding profile description")
  }
  if (!isForwardingLocalAddress(value.localAddress)) throw new Error("Invalid local bind address")
  if (!isValidRemotePort(value.localPort)) throw new Error("Local port must be between 1 and 65535")
  if (!isNonBlankBoundedString(value.remoteAddress, 512)) throw new Error("Remote address is required")
  if (!isValidRemotePort(value.remotePort)) throw new Error("Remote port must be between 1 and 65535")
  if (value.autoStart !== undefined && typeof value.autoStart !== "boolean") throw new Error("Invalid auto-start setting")
  return {
    name: value.name.trim(),
    ...(typeof value.description === "string" && value.description.trim() ? { description: value.description.trim() } : {}),
    localAddress: value.localAddress,
    localPort: value.localPort,
    remoteAddress: value.remoteAddress.trim(),
    remotePort: value.remotePort,
    ...(typeof value.autoStart === "boolean" ? { autoStart: value.autoStart } : {})
  }
}

function isForwardingLocalAddress(value: unknown): value is "127.0.0.1" | "::1" | "0.0.0.0" {
  return value === "127.0.0.1" || value === "::1" || value === "0.0.0.0"
}

function isValidForwardingSpec(value: unknown): value is ForwardingSpec {
  if (!isRecord(value) || !isBoundedString(value.localAddress, 64) || !isBoundedString(value.remoteAddress, 255)) return false
  return isValidLocalPort(value.localPort) && isValidRemotePort(value.remotePort)
}

function isValidLocalPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65_535
}
