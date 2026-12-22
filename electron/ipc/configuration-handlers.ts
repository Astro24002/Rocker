import { randomUUID } from "node:crypto"
import { chmod, open, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { BrowserWindow, dialog } from "electron"
import type { OpenDialogOptions } from "electron"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { exportEncryptedBundle, exportTemplate, type ConflictResolution } from "../storage/config-bundle"
import { ipcChannels } from "./bridge-contract"
import { notifySettingsChange } from "./settings-handlers"
import { isValidSessionId } from "./validation"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { assertCurrentOwner, currentOwnerForWebContents, isPlainRecord, isBoundedString } from "./guards"

interface PendingConfigurationImport {
  owner: RuntimeOwner
  bytes: Uint8Array
  inFlight: boolean
}

const maximumPendingConfigurationImports = 8
const maximumConfigurationImportBytes = 12 * 1024 * 1024

export function registerConfigurationHandlers(dependencies: IpcDependencies, handle: RegisterRequest): () => void {
  const pendingConfigurationImports = new Map<string, PendingConfigurationImport>()
  handle(ipcChannels.configExportTemplate, async (event) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const target = BrowserWindow.fromWebContents(event.sender)
    const result = target
      ? await dialog.showSaveDialog(target, configurationSaveDialogOptions("template"))
      : await dialog.showSaveDialog(configurationSaveDialogOptions("template"))
    if (result.canceled || !result.filePath) return { canceled: true }
    assertCurrentOwner(dependencies, owner)
    try {
      const snapshot = await dependencies.createConfigurationExportSnapshot(false)
      assertCurrentOwner(dependencies, owner)
      const output = `${JSON.stringify(exportTemplate(snapshot), null, 2)}\n`
      await writeConfigurationExport(result.filePath, output)
      return { canceled: false, path: result.filePath }
    } catch {
      throw new Error("Configuration export failed")
    }
  })
  handle(ipcChannels.configExportBundle, async (event, password: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const bundlePassword = normalizeConfigurationPassword(password)
    const target = BrowserWindow.fromWebContents(event.sender)
    const result = target
      ? await dialog.showSaveDialog(target, configurationSaveDialogOptions("bundle"))
      : await dialog.showSaveDialog(configurationSaveDialogOptions("bundle"))
    if (result.canceled || !result.filePath) return { canceled: true }
    assertCurrentOwner(dependencies, owner)
    try {
      const snapshot = await dependencies.createConfigurationExportSnapshot(true)
      assertCurrentOwner(dependencies, owner)
      const output = await exportEncryptedBundle(snapshot, bundlePassword)
      assertCurrentOwner(dependencies, owner)
      await writeConfigurationExport(result.filePath, output)
      return { canceled: false, path: result.filePath }
    } catch {
      throw new Error("Configuration export failed")
    }
  })
  handle(ipcChannels.configImportChoose, async (event) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const target = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: "Import Rocker configuration",
      properties: ["openFile"],
      filters: [{ name: "Rocker configuration", extensions: ["json", "bundle"] }]
    }
    const result = target
      ? await dialog.showOpenDialog(target, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return { canceled: true }
    assertCurrentOwner(dependencies, owner)
    let bytes: Uint8Array
    try {
      bytes = await readConfigurationImport(result.filePaths[0])
      const preview = await dependencies.configuration.preview(bytes, undefined)
      assertCurrentOwner(dependencies, owner)
      const importId = storePendingConfigurationImport(pendingConfigurationImports, owner, bytes)
      return { canceled: false, importId, preview }
    } catch {
      throw new Error("Configuration import could not be opened")
    }
  })
  handle(ipcChannels.configImportPreview, async (event, value: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const request = normalizeConfigurationImportPreviewRequest(value)
    const pending = getPendingConfigurationImport(pendingConfigurationImports, owner, request.importId)
    if (pending.inFlight) throw new Error("Configuration import is already running")
    const preview = await dependencies.configuration.preview(pending.bytes, request.password)
    assertCurrentOwner(dependencies, owner)
    return preview
  })
  handle(ipcChannels.configImportApply, async (event, value: unknown) => {
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const request = normalizeConfigurationImportRequest(value)
    const pending = getPendingConfigurationImport(pendingConfigurationImports, owner, request.importId)
    if (pending.inFlight) throw new Error("Configuration import is already running")
    pending.inFlight = true
    try {
      const imported = await dependencies.mutations.run(() => dependencies.configuration.import(pending.bytes, request.password, request.resolution))
      notifySettingsChange(dependencies, owner.webContentsId, "import")
      assertCurrentOwner(dependencies, owner)
      pendingConfigurationImports.delete(request.importId)
      return imported
    } catch {
      pending.inFlight = false
      throw new Error("Configuration import could not be completed")
    }
  })
  return () => pendingConfigurationImports.clear()
}

function configurationSaveDialogOptions(kind: "template" | "bundle"): Electron.SaveDialogOptions {
  return kind === "template"
    ? {
        title: "Export Rocker configuration",
        defaultPath: "rocker-config.json",
        filters: [{ name: "Rocker configuration", extensions: ["json"] }]
      }
    : {
        title: "Export encrypted Rocker migration bundle",
        defaultPath: "rocker-config.bundle",
        filters: [{ name: "Rocker migration bundle", extensions: ["bundle"] }]
      }
}

async function readConfigurationImport(filePath: string): Promise<Uint8Array> {
  const handle = await open(filePath, "r")
  try {
    const initial = await handle.stat()
    if (!initial.isFile() || initial.size < 1 || initial.size > maximumConfigurationImportBytes) {
      throw new Error("Configuration import is invalid")
    }
    const bytes = Buffer.allocUnsafe(initial.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new Error("Configuration import is invalid")
      offset += bytesRead
    }
    const completed = await handle.stat()
    if (completed.size !== initial.size) throw new Error("Configuration import is invalid")
    return bytes
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function writeConfigurationExport(filePath: string, output: string | Uint8Array): Promise<void> {
  const temporaryPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporaryPath, output, { mode: 0o600 })
    if (process.platform !== "win32") await chmod(temporaryPath, 0o600)
    await rename(temporaryPath, filePath)
    if (process.platform !== "win32") await chmod(filePath, 0o600)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

function normalizeConfigurationPassword(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > 4_096) {
    throw new Error("Configuration password is invalid")
  }
  return value
}

function normalizeConfigurationImportPreviewRequest(value: unknown): { importId: string; password?: string } {
  if (!isPlainRecord(value) || !isValidSessionId(value.importId)) throw new Error("Invalid configuration import request")
  if (value.password !== undefined && (typeof value.password !== "string" || Buffer.byteLength(value.password, "utf8") > 4_096)) {
    throw new Error("Configuration password is invalid")
  }
  return value.password === undefined
    ? { importId: value.importId }
    : { importId: value.importId, password: value.password }
}

function normalizeConfigurationImportRequest(value: unknown): { importId: string; password?: string; resolution: ConflictResolution } {
  const preview = normalizeConfigurationImportPreviewRequest(value)
  if (!isPlainRecord(value) || !("resolution" in value)) throw new Error("Invalid configuration import request")
  return { ...preview, resolution: normalizeConflictResolution(value.resolution) }
}

function normalizeConflictResolution(value: unknown): ConflictResolution {
  if (!isPlainRecord(value)) throw new Error("Invalid configuration import resolution")
  const allowed = new Set(["hosts", "hostKeys", "forwardings", "importHostKeys", "applySettings", "importCredentials"])
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error("Invalid configuration import resolution")
  const result: ConflictResolution = {}
  if (value.hosts !== undefined) result.hosts = normalizeResolutionMap(value.hosts, ["keep-local", "use-imported", "create-copy", "skip"], 128)
  if (value.hostKeys !== undefined) result.hostKeys = normalizeResolutionMap(value.hostKeys, ["keep-local", "replace-host-key", "skip"], 600)
  if (value.forwardings !== undefined) result.forwardings = normalizeResolutionMap(value.forwardings, ["keep-local", "use-imported", "create-copy", "skip"], 128)
  if (value.importHostKeys !== undefined) {
    if (typeof value.importHostKeys !== "boolean") throw new Error("Invalid configuration import resolution")
    result.importHostKeys = value.importHostKeys
  }
  if (value.applySettings !== undefined) {
    if (typeof value.applySettings !== "boolean") throw new Error("Invalid configuration import resolution")
    result.applySettings = value.applySettings
  }
  if (value.importCredentials !== undefined) {
    if (typeof value.importCredentials !== "boolean") throw new Error("Invalid configuration import resolution")
    result.importCredentials = value.importCredentials
  }
  return result
}

function normalizeResolutionMap<T extends string>(
  value: unknown,
  allowedActions: readonly T[],
  maximumKeyLength: number
): Record<string, T> {
  if (!isPlainRecord(value) || Object.keys(value).length > 10_000) {
    throw new Error("Invalid configuration import resolution")
  }
  const result: Record<string, T> = {}
  for (const [key, action] of Object.entries(value)) {
    if (!isBoundedString(key, maximumKeyLength) || typeof action !== "string" || !allowedActions.includes(action as T)) {
      throw new Error("Invalid configuration import resolution")
    }
    result[key] = action as T
  }
  return result
}

function storePendingConfigurationImport(
  pendingImports: Map<string, PendingConfigurationImport>,
  owner: RuntimeOwner,
  bytes: Uint8Array
): string {
  for (const [importId, pending] of pendingImports) {
    if (pending.owner.webContentsId === owner.webContentsId) pendingImports.delete(importId)
  }
  while (pendingImports.size >= maximumPendingConfigurationImports) {
    const oldest = pendingImports.keys().next().value
    if (oldest === undefined) break
    pendingImports.delete(oldest)
  }
  const importId = randomUUID()
  pendingImports.set(importId, { owner, bytes, inFlight: false })
  return importId
}

function getPendingConfigurationImport(
  pendingImports: Map<string, PendingConfigurationImport>,
  owner: RuntimeOwner,
  importId: unknown
): PendingConfigurationImport {
  if (!isValidSessionId(importId)) throw new Error("Invalid configuration import identifier")
  const pending = pendingImports.get(importId)
  if (!pending) throw new Error("Configuration import is unavailable")
  if (!sameRuntimeOwner(pending.owner, owner)) {
    throw new Error(pending.owner.webContentsId === owner.webContentsId
      ? "Import is owned by another renderer generation"
      : "Import is owned by another window")
  }
  return pending
}
