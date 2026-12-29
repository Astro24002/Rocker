import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { BrowserWindow, dialog, type OpenDialogOptions, type WebContents } from 'electron'
import type { HostPreview } from '../../src/shared/host-import'
import type { WorkspaceWindow } from '../windows/workspace-window-manager'
import { ConfigImportError } from '../ssh/config-import'
import { prepareImport, readHostImport, usableKey } from '../ssh/host-import'
import { sameRuntimeOwner, type RuntimeOwner } from '../runtime/owner'
import { ipcChannels, toRendererHost } from './bridge-contract'
import type { IpcDependencies, RegisterRequest } from './dependencies'
import { assertCurrentOwner, currentOwnerForWebContents, isPlainRecord } from './guards'

interface Pending {
  token: string
  owner: RuntimeOwner
  path: string
  digest: string
  hostsDigest: string
  keys: Map<string, string>
}

function fingerprint(hosts: unknown) {
  return createHash('sha256').update(JSON.stringify(hosts)).digest('hex')
}

export function registerHostImport(deps: IpcDependencies, handle: RegisterRequest, chooseKey: (sender: WebContents) => Promise<string | undefined>) {
  // Keep only file references and hashes between preview and confirmation, never the plaintext table.
  const pending = new WeakMap<WorkspaceWindow, Pending>()
  function current(sender: WebContents, token: unknown) {
    const owner = currentOwnerForWebContents(deps, sender.id)
    const window = deps.windows.windowForWebContents(sender.id)
    const preview = window && pending.get(window)
    if (!window || !preview || !sameRuntimeOwner(owner, preview.owner) || preview.token !== token) throw new Error('Import preview expired')
    return { window, preview }
  }

  handle(ipcChannels.hostsImport, async ({ sender }): Promise<HostPreview | undefined> => {
    const owner = currentOwnerForWebContents(deps, sender.id)
    const window = deps.windows.windowForWebContents(sender.id)
    if (!window) throw new Error('Inactive window')
    const options: OpenDialogOptions = {
      title: (await deps.settings.get()).locale === 'zh-CN' ? '导入主机' : 'Import Hosts', properties: ['openFile']
    }
    assertCurrentOwner(deps, owner)
    const target = BrowserWindow.fromWebContents(sender)
    const result = await (target ? dialog.showOpenDialog(target, options) : dialog.showOpenDialog(options))
    if (result.canceled || !result.filePaths.length) return
    if (result.filePaths.length !== 1) throw new Error('Single file required')
    assertCurrentOwner(deps, owner)
    const path = result.filePaths[0]
    try {
      const source = await readHostImport(path)
      const existing = await deps.mutations.run(() => deps.hosts.list())
      assertCurrentOwner(deps, owner)
      const token = randomUUID()
      pending.set(window, { token, owner, path, digest: source.digest, hostsDigest: fingerprint(existing), keys: new Map() })
      return { token, name: basename(path), type: source.type, rows: source.entries.map(entry => entry.row),
        existingNames: existing.map(host => host.name), skipsAddKeysToAgent: source.skipsAddKeysToAgent }
    } catch (error) {
      if (error instanceof ConfigImportError) throw error
      throw new Error('Cannot read host file')
    }
  })

  handle(ipcChannels.hostsImportCancel, ({ sender }, token: unknown) => {
    pending.delete(current(sender, token).window)
  })
  handle(ipcChannels.hostsImportKey, async ({ sender }, token: unknown) => {
    current(sender, token)
    const path = await chooseKey(sender)
    if (!path) return
    if (!(await usableKey(path))) throw new Error('Invalid key file')
    const { preview } = current(sender, token)
    const id = randomUUID()
    preview.keys.set(id, path)
    return { token: id, file: basename(path) }
  })
  handle(ipcChannels.hostsImportCommit, ({ sender }, request: unknown) => deps.mutations.run(async () => {
    if (!isPlainRecord(request) || typeof request.includeCredentials !== 'boolean') throw new Error('Invalid import request')
    const { preview, window } = current(sender, request.token)
    const check = () => { current(sender, preview.token) }
    try {
      const source = await readHostImport(preview.path)
      const existing = await deps.hosts.list()
      if (source.digest !== preview.digest || fingerprint(existing) !== preview.hostsDigest) throw new Error('Stale preview')
      const { profiles, secrets } = await prepareImport(source, request.selected, preview.keys, request.includeCredentials)
      check()
      const protection = Object.keys(secrets).length ? await deps.credentials.prepareHostChange(profiles[0].id, true) : undefined
      try {
        await deps.hostChanges.run(protection ? [protection.file] : [], async () => {
          check()
          await deps.hosts.appendReviewed(profiles, existing)
          if (protection && (await deps.credentials.importValues(secrets)).skippedExisting.length) throw new Error('Credential conflict')
          check()
        })
      } catch (error) {
        protection?.rollback()
        throw error
      }
      if (pending.get(window) === preview) pending.delete(window)
      return [...existing, ...profiles].map(toRendererHost)
    } catch {
      throw new Error('Cannot commit imported hosts')
    }
  }))
}
