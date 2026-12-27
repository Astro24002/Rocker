import { confirmSshImport } from "./ssh-config-import"
import { registerIdentityHandlers, resolveIdentity } from './identity-handlers'
import { assertNotReferenced } from "../ssh/route-plan"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { app, BrowserWindow, dialog } from "electron"
import type { OpenDialogOptions } from "electron"
import type { HostProfile } from "../storage/types"
import { validInitialDirectory } from '../storage/host-store'
import { sameRuntimeOwner } from "../runtime/owner"
import { type BootstrapHostProfile, ipcChannels, toRendererHost, type HostSaveProfile, type HostKeyInventorySnapshot, type HostKeyRemovalRequest, type HostSaveRequest } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { assertCurrentOwner, currentOwnerForWebContents, isNonBlankBoundedString, assertId, isValidRemotePort, isRecord, isPlainRecord, isBoundedString } from "./guards"

export function registerHostsHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  const rememberChoice = registerIdentityHandlers(dependencies, handle)
  handle(ipcChannels.authAnswer, (event, id: unknown, answers: unknown) =>
    dependencies.authPrompts?.answer(currentOwnerForWebContents(dependencies, event.sender.id), id, answers) ?? false)
  handle(ipcChannels.hostsList, () => dependencies.mutations.run(async () => (await dependencies.hosts.list()).map(toRendererHost)))
  handle(ipcChannels.hostsSave, async (event, request: HostSaveRequest) => {
    assertHostProfile(request?.profile)
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    await dependencies.mutations.run(async () => saveHost(dependencies, await resolveIdentity(dependencies, request), () => assertCurrentOwner(dependencies, owner)))
  })
  handle(ipcChannels.hostsChooseIdentityFile, async (event): Promise<string | undefined> => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const home = app.getPath("home")
    const sshDirectory = join(home, ".ssh")
    const directory = await stat(sshDirectory).catch(() => undefined)
    const options: OpenDialogOptions = {
      title: "Choose SSH private key",
      defaultPath: directory?.isDirectory() ? sshDirectory : home,
      properties: ["openFile"]
    }
    const target = BrowserWindow.fromWebContents(event.sender)
    const result = target
      ? await dialog.showOpenDialog(target, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return undefined
    assertCurrentOwner(dependencies, owner)
    rememberChoice(event.sender, owner, result.filePaths[0])
    return result.filePaths[0]
  })
  handle(ipcChannels.hostsDuplicate, async (_event, id: unknown) => {
    assertId(id, "host")
    return dependencies.mutations.run(async () => toRendererHost(await dependencies.hosts.duplicate(id)))
  })
  handle(ipcChannels.hostsSetFavorite, async (_event, id: unknown, favorite: unknown) => {
    assertId(id, "host")
    if (typeof favorite !== "boolean") throw new Error("Invalid favorite setting")
    return dependencies.mutations.run(async () => toRendererHost(await dependencies.hosts.setFavorite(id, favorite)))
  })
  handle(ipcChannels.hostsRemove, async (event, id: unknown) => {
    assertId(id, "host")
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    await dependencies.mutations.run(async () => {
      const hosts = await dependencies.hosts.list()
      if (!hosts.some(host => host.id === id)) return
      assertNotReferenced(hosts, id)
      const store = dependencies.forwardingProfiles
      const profiles = await store?.list(id) ?? []
      for (const profile of profiles) dependencies.forwarding.assertProfileOwner(profile.id, owner)
      const direct = dependencies.forwarding.list().filter(runtime => runtime.hostId === id && !runtime.profileId)
      for (const runtime of direct) {
        const actual = dependencies.forwarding.ownerForForwarding(runtime.id)
        if (!actual || !sameRuntimeOwner(actual, owner)) throw new Error("Port forwarding is owned by another window")
      }
      const credentials = await dependencies.credentials.prepareHostChange(id, false)
      try {
        await dependencies.hostChanges.run([credentials.file, ...(profiles.length ? ["forwarding.json" as const] : [])], async () => {
          assertCurrentOwner(dependencies, owner)
          await dependencies.credentials.clear(id, "password")
          await dependencies.credentials.clear(id, "passphrase")
          for (const profile of profiles) await store?.remove(profile.id)
          await dependencies.hosts.remove(id)
          // Do not interrupt live listeners on any storage failure. Stop only this renderer's resources.
          assertCurrentOwner(dependencies, owner)
          for (const profile of profiles) await dependencies.forwarding.stopProfile(profile.id, owner)
          for (const runtime of direct) await dependencies.forwarding.stop(runtime.id)
          await dependencies.ports.releaseHost(id, owner)
        })
      } catch (error) {
        credentials.rollback()
        throw error
      }
      for (const profile of profiles) dependencies.forwarding.forgetProfileResult(profile.id)
    })
  })
  handle(ipcChannels.hostsImport, async (event) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const options: OpenDialogOptions = {
      title: "Import SSH config",
      properties: ["openFile"],
      defaultPath: ".ssh/config"
    }
    const target = BrowserWindow.fromWebContents(event.sender)
    const result = target
      ? await dialog.showOpenDialog(target, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return []
    assertCurrentOwner(dependencies, owner)
    const imported = await confirmSshImport(dependencies, owner, target, result.filePaths[0])
    return imported.map(toRendererHost)
  })
  handle(ipcChannels.hostsTestConnection, async (event, id: unknown) => {
    assertId(id, "host")
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const host = (await dependencies.hosts.list()).find((candidate) => candidate.id === id)
    if (!host) throw new Error("Host profile not found")
    assertCurrentOwner(dependencies, owner)
    const result = await dependencies.connections.testConnection({ hostId: id, owner })
    assertCurrentOwner(dependencies, owner)
    return result
  })

  handle(ipcChannels.hostKeysList, async (event): Promise<HostKeyInventorySnapshot> => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    assertCurrentOwner(dependencies, owner)
    const [entries, history] = await Promise.all([
      dependencies.hostKeys.entries(),
      dependencies.hostKeys.auditEntries()
    ])
    assertCurrentOwner(dependencies, owner)
    return {
      entries: entries.map((entry) => ({ ...entry })),
      history: history.map((entry) => ({ ...entry }))
    }
  })
  handle(ipcChannels.hostKeysRemove, async (event, value: unknown): Promise<void> => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const request = normalizeHostKeyRemovalRequest(value)
    await dependencies.mutations.run(async () => {
      assertCurrentOwner(dependencies, owner)
      await dependencies.hostKeys.remove(request.host, request.port, request.fingerprint)
    })
    assertCurrentOwner(dependencies, owner)
  })
}

// Caller owns the mutation queue. Only the initial SSH handshake happens outside it.
export async function saveHost(deps: IpcDependencies, request: HostSaveRequest, assertActive: () => void): Promise<void> {
  const { profile, credentials } = request
  if (credentials !== undefined && (!isPlainRecord(credentials) || [credentials.password, credentials.passphrase]
    .some(secret => secret !== undefined && !isBoundedString(secret, 65_536)))) throw new Error("Invalid credentials")
  const keepPath = isRedactedHostProfile(profile) && profile.hasIdentityFile
  const clearPassphrase = !keepPath && !credentials?.passphrase &&
    (await deps.hosts.list()).some(host => host.id === profile.id && host.identityFile &&
      (host.identityFile !== ('identityFile' in profile ? profile.identityFile : undefined) || host.keyId !== profile.keyId))
  const writing = Boolean(credentials?.password || credentials?.passphrase)
  const protection = writing || clearPassphrase ? await deps.credentials.prepareHostChange(profile.id, writing) : undefined
  try {
    await deps.hostChanges.run(protection ? [protection.file] : [], async () => {
      assertActive()
      if (credentials?.password) await deps.credentials.set(profile.id, "password", credentials.password)
      if (credentials?.passphrase) await deps.credentials.set(profile.id, "passphrase", credentials.passphrase)
      else if (clearPassphrase) await deps.credentials.clear(profile.id, 'passphrase')
      assertActive()
      if (isRedactedHostProfile(profile)) await deps.hosts.saveRedacted(profile)
      else await deps.hosts.save(profile)
      assertActive()
    })
  } catch (error) {
    protection?.rollback()
    throw error
  }
}

function normalizeHostKeyRemovalRequest(value: unknown): HostKeyRemovalRequest {
  if (!isPlainRecord(value) || !isBoundedString(value.host, 512) || !isValidRemotePort(value.port) || !isBoundedString(value.fingerprint, 512)) {
    throw new Error("Invalid Host Key removal request")
  }
  return { host: value.host, port: value.port, fingerprint: value.fingerprint }
}

function isRedactedHostProfile(profile: HostSaveProfile): profile is BootstrapHostProfile {
  return typeof (profile as { hasIdentityFile?: unknown }).hasIdentityFile === "boolean"
    && (profile as HostProfile).identityFile === undefined
}

export function assertHostProfile(profile: HostSaveProfile | undefined): asserts profile is HostSaveProfile {
  if (!profile || !isRecord(profile) || !isNonBlankBoundedString(profile.id, 128) || !isNonBlankBoundedString(profile.name, 256) || !isNonBlankBoundedString(profile.host, 512) || !isNonBlankBoundedString(profile.username, 256)) {
    throw new Error("Host name, address, and username are required")
  }
  if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
    throw new Error("Host port must be between 1 and 65535")
  }
  if (!(["password", "privateKey", "agent"] as const).includes(profile.authMethod)) {
    throw new Error("Unsupported authentication method")
  }
  if (profile.publicKeyEnabled !== undefined && typeof profile.publicKeyEnabled !== "boolean") {
    throw new Error("Invalid public key setting")
  }
  if (profile.group !== undefined && (typeof profile.group !== "string" || profile.group.length > 256)) {
    throw new Error("Invalid host group")
  }
  if ("identityFile" in profile && profile.identityFile !== undefined && (typeof profile.identityFile !== "string" || profile.identityFile.length > 4_096)) {
    throw new Error("Invalid private key path")
  }
  if (profile.keyId !== undefined && (!isNonBlankBoundedString(profile.keyId, 64) || profile.authMethod !== 'privateKey')) throw new Error('Invalid key reference')
  if (!validInitialDirectory(profile.initialDirectory)) throw new Error('Invalid initial directory')
  if (profile.charset !== undefined && !isHostCharsetValue(profile.charset)) {
    throw new Error("Invalid host charset")
  }
  if (profile.themeColor !== undefined && !isHostThemeColorValue(profile.themeColor)) {
    throw new Error("Invalid host theme color")
  }
  if (profile.environment !== undefined && !isHostEnvironmentValue(profile.environment)) {
    throw new Error("Invalid host environment")
  }
  if (profile.tags !== undefined && !isValidHostTags(profile.tags)) {
    throw new Error("Invalid host tags")
  }
  if ("hasIdentityFile" in profile && typeof profile.hasIdentityFile !== "boolean") {
    throw new Error("Invalid identity file state")
  }

  const publicKeyEnabled = profile.publicKeyEnabled ?? profile.authMethod === "privateKey"
  if (publicKeyEnabled) {
    if (profile.authMethod !== "privateKey") {
      throw new Error("Public key login requires private key authentication")
    }
    const identityFile = "identityFile" in profile ? profile.identityFile : undefined
    const hasPath = isNonBlankBoundedString(identityFile, 4_096)
    const hasRetainedPath = isRedactedHostProfile(profile) && profile.hasIdentityFile
    if (!profile.keyId && !hasPath && !hasRetainedPath) throw new Error("Private key path is required")
  } else if (profile.authMethod === "privateKey") {
    throw new Error("Public key login must be enabled for private key authentication")
  }
}

function isHostCharsetValue(value: unknown): value is "utf-8" | "gb18030" | "iso-8859-1" {
  return value === "utf-8" || value === "gb18030" || value === "iso-8859-1"
}

function isHostThemeColorValue(value: unknown): value is "rocker" | "amber" | "ocean" | "slate" {
  return value === "rocker" || value === "amber" || value === "ocean" || value === "slate"
}

function isHostEnvironmentValue(value: unknown): value is "production" | "staging" | "development" | "personal" {
  return value === "production" || value === "staging" || value === "development" || value === "personal"
}

function isValidHostTags(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length <= 16
    && value.every((candidate) => typeof candidate === "string" && candidate.trim().length <= 64)
}
