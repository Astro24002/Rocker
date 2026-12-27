import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { ipcChannels, type HostSaveRequest, type SessionLaunchRequest, type SessionOpenRequest } from "./bridge-contract"
import { assertHostProfile, saveHost } from "./hosts-handlers"
import { resolveIdentity } from './identity-handlers'
import { hostNameKey, normalizeHostProfile } from "../storage/host-store"
import { isValidSessionId, validateTerminalData } from "./validation"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { normalizeDimensions, currentOwnerForWebContents, assertCurrentOwner, assertOwnedSession, isNonBlankBoundedString, assertId, isRecord, isPlainRecord, isBoundedString } from "./guards"

export function registerSessionsHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  handle(ipcChannels.sessionOpen, async (event, value: unknown) => {
    const request = normalizeSessionOpenRequest(value)
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    dependencies.diagnostics.record({
      category: "session", action: "open-requested",
      details: {
        webContentsId: event.sender.id,
        source: request.restorePriority ? "restore" : isRecord(value) && value.firstLogin !== undefined ? "direct" : "saved"
      }
    })
    if (isRecord(value) && value.firstLogin !== undefined) {
      return openFirstLogin(dependencies, owner, request, value.firstLogin)
    }
    const host = (await dependencies.hosts.list()).find((candidate) => candidate.id === request.hostId)
    if (!host) throw new Error("Host profile not found")
    if (!sameRuntimeOwner(currentOwnerForWebContents(dependencies, event.sender.id), owner)) {
      throw new Error("Renderer owner was replaced")
    }
    return dependencies.sessions.open({ ...request, owner })
  })
  handle(ipcChannels.sessionWrite, (event, sessionId: unknown, channelGeneration: unknown, data: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedSession(dependencies, owner, sessionId)
    if (!isValidGeneration(channelGeneration) || !validateTerminalData(data)) throw new Error("Invalid terminal input")
    dependencies.sessions.write(sessionId, channelGeneration, data)
  })
  handle(ipcChannels.sessionResize, (event, sessionId: unknown, channelGeneration: unknown, cols: unknown, rows: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedSession(dependencies, owner, sessionId)
    if (!isValidGeneration(channelGeneration)) throw new Error("Invalid resize request")
    dependencies.sessions.resize(sessionId, channelGeneration, normalizeDimensions(cols, rows))
  })
  handle(ipcChannels.sessionAckOutput, (event, sessionId: unknown, channelGeneration: unknown, sequence: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedSession(dependencies, owner, sessionId)
    if (!isValidGeneration(channelGeneration) || !isValidSequence(sequence)) throw new Error("Invalid terminal output acknowledgement")
    dependencies.sessions.ackOutput(sessionId, channelGeneration, sequence)
  })
  handle(ipcChannels.sessionReconnect, async (event, sessionId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedSession(dependencies, owner, sessionId)
    await dependencies.sessions.reconnect(sessionId)
  })
  handle(ipcChannels.sessionCancelReconnect, (event, sessionId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedSession(dependencies, owner, sessionId)
    dependencies.sessions.cancelReconnect(sessionId)
  })
  handle(ipcChannels.sessionClose, async (event, sessionId: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertOwnedSession(dependencies, owner, sessionId)
    await dependencies.sessions.close(sessionId)
  })
  handle(ipcChannels.sessionBeginRestore, (event, activeSessionId: unknown) => {
    if (!isValidSessionId(activeSessionId)) throw new Error("Invalid session identifier")
    dependencies.sessions.beginRestore(currentOwnerForWebContents(dependencies, event.sender.id), activeSessionId)
  })
  handle(ipcChannels.sessionCompleteRestore, (event) => dependencies.sessions.completeRestore(currentOwnerForWebContents(dependencies, event.sender.id)))
  handle(ipcChannels.sessionDuplicateWindow, (event, request: unknown) => {
    currentOwnerForWebContents(dependencies, event.sender.id)
    if (!dependencies.createDuplicateWindow) throw new Error("Window duplication is unavailable")
    return dependencies.createDuplicateWindow(normalizeSessionLaunchRequest(request))
  })
}

async function openFirstLogin(deps: IpcDependencies, owner: RuntimeOwner, request: SessionOpenRequest, input: unknown) {
  if (request.restorePriority || !isPlainRecord(input)) throw new Error("Invalid first login request")
  const profile = normalizeHostProfile(input.profile)
  assertHostProfile(profile)
  if (profile.id !== request.hostId || !isValidSessionId(profile.id)) throw new Error("Invalid first login target")
  const login: HostSaveRequest = { profile }
  if (input.credentials !== undefined) {
    if (!isPlainRecord(input.credentials)) throw new Error("Invalid credentials")
    for (const key of ['password','passphrase'] as const) {
      const secret = input.credentials[key]
      if (secret !== undefined && !isBoundedString(secret, 65_536)) throw new Error('Invalid credentials')
      if (secret && profile.authMethod !== 'agent' && profile.ssh?.interactive !== 'only' && (key === 'password' || profile.authMethod === 'privateKey')) {
        login.credentials = { ...login.credentials, [key]: secret }
      }
    }
  }
  const ownsLogin = () => {
    const current = deps.sessions.ownerForSession(request.sessionId)
    return current && sameRuntimeOwner(current, owner) && deps.sessions.hostIdForSession(request.sessionId) === profile.id
  }
  // The initial PTY uses the in-memory draft. Never hold the mutation queue over SSH prompts.
  const resolved = profile.keyId ? await deps.mutations.run(() => resolveIdentity(deps, login)) : login
  assertCurrentOwner(deps, owner)
  const result = await deps.sessions.open({ ...request, owner, forceNewConnection: true }, resolved)
  try {
    await deps.mutations.run(async () => {
      const hosts = await deps.hosts.list()
      assertCurrentOwner(deps, owner)
      if (hosts.some(h => h.id === profile.id || hostNameKey(h.name) === hostNameKey(profile.name))) throw new Error("Host name already exists")
      if (result.state !== "connected" || !ownsLogin()) throw new Error("First login was cancelled")
      if (profile.keyId) {
        const current = await resolveIdentity(deps, login)
        if (current.credentials?.passphrase !== resolved.credentials?.passphrase) throw new Error('Key changed during login')
      }
      await saveHost(deps, resolved, () => {
        assertCurrentOwner(deps, owner)
        if (!ownsLogin()) throw new Error("First login was cancelled")
      })
    })
    return result
  } catch (error) {
    if (ownsLogin()) await deps.sessions.close(request.sessionId)
    throw error
  }
}

function normalizeSessionOpenRequest(value: unknown): SessionOpenRequest {
  if (!isRecord(value) || !isValidSessionId(value.sessionId) || !isBoundedString(value.hostId, 128)) {
    throw new Error("Invalid session request")
  }
  if (value.forceNewConnection !== undefined && typeof value.forceNewConnection !== "boolean") throw new Error("Invalid session request")
  if (value.restorePriority !== undefined && value.restorePriority !== "active" && value.restorePriority !== "background") {
    throw new Error("Invalid session request")
  }
  const dimensions = normalizeDimensions(value.cols, value.rows)
  return {
    sessionId: value.sessionId,
    hostId: value.hostId,
    ...dimensions,
    ...(value.forceNewConnection === true ? { forceNewConnection: true } : {}),
    ...(value.restorePriority ? { restorePriority: value.restorePriority } : {})
  }
}

function normalizeSessionLaunchRequest(value: unknown): SessionLaunchRequest {
  if (typeof value === "string") {
    assertId(value, "host")
    return { hostId: value }
  }
  if (!isPlainRecord(value)) throw new Error("Invalid session launch request")
  assertId(value.hostId, "host")
  if (value.kind !== undefined && value.kind !== "ssh" && value.kind !== "sftp" && value.kind !== "pf") {
    throw new Error("Invalid session kind")
  }
  if (value.label !== undefined && !isNonBlankBoundedString(value.label, 256)) throw new Error("Invalid session label")
  if (value.path !== undefined && !isNonBlankBoundedString(value.path, 4_096)) throw new Error("Invalid SFTP path")
  if (value.profileId !== undefined) assertId(value.profileId, "forwarding profile")
  if (value.applicationProtocol !== undefined && value.applicationProtocol !== "http" && value.applicationProtocol !== "https") {
    throw new Error("Invalid application protocol")
  }
  return {
    hostId: value.hostId,
    ...(value.kind ? { kind: value.kind } : {}),
    ...(value.label ? { label: value.label } : {}),
    ...(value.path ? { path: value.path } : {}),
    ...(value.profileId ? { profileId: value.profileId } : {}),
    ...(value.applicationProtocol ? { applicationProtocol: value.applicationProtocol } : {})
  }
}

function isValidGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isValidSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}
