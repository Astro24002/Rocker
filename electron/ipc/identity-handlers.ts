import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import ssh2 from 'ssh2'
import type { WebContents } from 'electron'
import type { RuntimeOwner } from '../runtime/owner'
import { sameRuntimeOwner } from '../runtime/owner'
import { ipcChannels, type HostSaveRequest } from './bridge-contract'
import type { IpcDependencies, RegisterRequest } from './dependencies'
import { assertCurrentOwner, assertId, currentOwnerForWebContents, isBoundedString, isNonBlankBoundedString, isPlainRecord, requireHost } from './guards'

export async function resolveIdentity(deps: IpcDependencies, request: HostSaveRequest, assertActive?: () => void): Promise<HostSaveRequest> {
  const { profile } = request
  if (profile.keyId === undefined) return request
  assertActive?.()
  const identity = (await deps.hosts.identities()).find(key => key.id === profile.keyId)
  assertActive?.()
  if (!identity || profile.authMethod !== 'privateKey') throw new Error('Key is unavailable')
  const passphrase = await deps.credentials.get(identity.id, 'identityPassphrase')
  return {
    profile: { ...profile, identityFile: identity.path },
    credentials: { password: request.credentials?.password, passphrase }
  }
}

async function privateKeyType(path: string, passphrase?: string): Promise<string> {
  try {
    const info = await stat(path)
    if (info.isFile() && info.size <= 1024 * 1024) {
      const parsed = ssh2.utils.parseKey(await readFile(path), passphrase)
      if (!(parsed instanceof Error) && parsed.isPrivateKey()) return parsed.type.replace(/^ssh-/, '').toUpperCase()
    }
  } catch { /* File errors can contain local paths. */ }
  throw new Error('Check private key file and passphrase')
}

export function registerIdentityHandlers(deps: IpcDependencies, handle: RegisterRequest) {
  const choices = new WeakMap<WebContents, { path: string; owner: RuntimeOwner }>()
  const run = <T>(sender: WebContents, action: (owner: RuntimeOwner) => Promise<T>) => {
    const owner = currentOwnerForWebContents(deps, sender.id)
    return deps.mutations.run(async () => {
      assertCurrentOwner(deps, owner)
      const result = await action(owner)
      assertCurrentOwner(deps, owner)
      return result
    })
  }
  handle(ipcChannels.hostsHasPassword, ({sender}, id: unknown) => run(sender, async () => {
    assertId(id, 'host')
    await requireHost(deps, id)
    return deps.credentials.has(id, 'password')
  }))
  handle(ipcChannels.hostsRevealPassword, (event, id: unknown) => run(event.sender, async () => {
    assertId(id, 'host')
    const focused = () => event.senderFrame === event.sender.mainFrame && event.sender.isFocused()
    if (!focused()) throw new Error('Inactive editor')
    await requireHost(deps, id)
    const value = await deps.credentials.get(id, 'password')
    if (focused()) return value
  }))
  handle(ipcChannels.identitiesList, ({sender}) => run(sender, async () => {
    const hosts = await deps.hosts.list()
    return (await deps.hosts.identities()).map(({id, label, type, path}) => ({
      id, label, type, file: basename(path), hosts: hosts.filter(host => host.keyId === id).map(host => host.name)
    }))
  }))
  handle(ipcChannels.identitiesSave, ({sender}, input: unknown) => run(sender, async owner => {
    if (!isPlainRecord(input) || !isNonBlankBoundedString(input.label, 50) ||
        (input.passphrase !== undefined && !isBoundedString(input.passphrase, 65536))) throw new Error('Invalid key')
    const label = input.label.trim()
    const existing = (await deps.hosts.identities()).find(key => key.id === input.id)
    const choice = choices.get(sender)
    if (input.id !== undefined && !existing) throw new Error('Key is unavailable')
    if (!existing && (!choice || !sameRuntimeOwner(choice.owner, owner) || choice.path !== input.path)) throw new Error('Choose a key file')
    const path = existing?.path ?? choice?.path
    if (!path) throw new Error('Missing key file')
    const id = existing?.id ?? randomUUID()
    const passphrase = input.passphrase
    const type = existing && !passphrase ? existing.type : await privateKeyType(path, passphrase)
    const protection = passphrase ? await deps.credentials.prepareHostChange(id, true) : undefined
    try {
      await deps.hostChanges.run(protection ? [protection.file] : [], async () => {
        assertCurrentOwner(deps, owner)
        await deps.hosts.saveIdentity({ id, label, type, path })
        if (passphrase) {
          await deps.credentials.set(id, 'identityPassphrase', passphrase)
          // Keep existing SSH resolution and portable backups host-scoped.
          for (const host of await deps.hosts.list()) {
            if (host.keyId === id) await deps.credentials.set(host.id, 'passphrase', passphrase)
          }
        }
        assertCurrentOwner(deps, owner)
      })
    } catch (error) {
      protection?.rollback()
      throw error
    }
    if (!existing) choices.delete(sender)
  }))
  handle(ipcChannels.identitiesRemove, ({sender}, id: unknown) => run(sender, async owner => {
    assertId(id, 'identity')
    if (!(await deps.hosts.identities()).some(key => key.id === id)) throw new Error('Key is unavailable')
    const protection = await deps.credentials.prepareHostChange(id, false)
    try {
      await deps.hostChanges.run([protection.file], async () => {
        await deps.hosts.removeIdentity(id)
        await deps.credentials.clear(id, 'identityPassphrase')
        assertCurrentOwner(deps, owner)
      })
    } catch (error) {
      protection.rollback()
      throw error
    }
  }))
  return (sender: WebContents, owner: RuntimeOwner, path: string) => choices.set(sender, { owner, path })
}
