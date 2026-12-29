import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { ConfigImportError, previewOpenSSHConfig } from './config-import'
import { readConfig, readConfigSnapshot } from './config-files'
import { connectionRoute } from './route-plan'
import { parseHostTable, tableFormat } from './host-table'
import type { HostProfile } from '../storage/types'
import { validateImportRow, type HostPreview, type ImportRow } from '../../src/shared/host-import'

interface Entry {
  row: ImportRow
  notes: string
  identityFile?: string
  password?: string
  passphrase?: string
  ssh?: HostProfile['ssh']
  jumpIndexes?: number[]
}

export interface ImportSource {
  type: HostPreview['type']
  entries: Entry[]
  digest: string
  skipsAddKeysToAgent?: boolean
}

export async function usableKey(path?: string) {
  if (!path || path.length > 4096 || !isAbsolute(path) || /^[\\/]{2}/.test(path) || /[\x00-\x1f]/.test(path)) return false
  return stat(path).then(info => info.isFile(), () => false)
}

export async function readHostImport(path: string): Promise<ImportSource> {
  const text = await readConfig(path)
  const type = tableFormat(text)
  if (type) {
    const entries = await Promise.all(parseHostTable(text, type).map(async (record, index): Promise<Entry> => {
      const { notes, identityFile, password, passphrase, ...fields } = record
      return { notes, identityFile, password, passphrase, row: {
        ...fields, index, sourceName: fields.name, agentAllowed: false, via: [],
        authMethod: identityFile || passphrase ? 'privateKey' : 'password',
        hasPassword: !!password, hasPassphrase: !!passphrase,
        keyAvailable: !fields.blocked && await usableKey(identityFile)
      } }
    }))
    return { type, entries, digest: createHash('sha256').update(text).digest('hex') }
  }
  const { source, digest } = await readConfigSnapshot(path)
  const { profiles, skipsAddKeysToAgent } = previewOpenSSHConfig(source)
  if (!profiles.length) throw new ConfigImportError(1, 'count')
  const entries = await Promise.all(profiles.map(async (profile, index): Promise<Entry> => {
    const { name, host, port, username, authMethod, identityFile, ssh } = profile
    const via = connectionRoute(profiles, profile.id).slice(0, -1).map(hop => profiles.indexOf(hop))
    const jumpIndexes = ssh?.jumpHostIds?.map(id => profiles.findIndex(p => p.id === id))
    return { notes: '', identityFile, ssh, jumpIndexes, row: {
      name, sourceName: name, host, port: String(port), username, authMethod, index, via,
      line: source.find(entry => entry.key === 'host' && entry.values.includes(name))?.line ?? index + 1,
      agentAllowed: authMethod === 'agent', interactive: ssh?.interactive,
      hasPassword: false, hasPassphrase: false, keyAvailable: await usableKey(identityFile)
    } }
  }))
  return { type: 'OpenSSH', digest, entries, skipsAddKeysToAgent }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function prepareImport(source: ImportSource, selected: unknown, keys: Map<string, string>, includeCredentials: boolean) {
  if (!Array.isArray(selected) || !selected.length || selected.length > source.entries.length) throw new Error('Invalid selection')
  const ids = new Map<number, string>()
  const profiles: HostProfile[] = []
  const secrets: Record<string, string> = {}
  for (const edit of selected) {
    if (!isRecord(edit)) throw new Error('Invalid row')
    const index = edit.index
    if (typeof index !== 'number' || !Number.isInteger(index) || ids.has(index) || !source.entries[index]) throw new Error('Invalid row')
    const { row, notes, ssh, jumpIndexes, identityFile: original, password, passphrase } = source.entries[index]
    const { name, host, port, username, authMethod, keyToken } = edit
    if (typeof name !== 'string' || typeof host !== 'string' || typeof port !== 'string' || typeof username !== 'string' ||
        !(authMethod === 'password' || authMethod === 'privateKey' || (authMethod === 'agent' && row.agentAllowed)) ||
        (keyToken !== undefined && (typeof keyToken !== 'string' || authMethod !== 'privateKey' || !keys.has(keyToken))) ||
        validateImportRow({ ...row, name, host, port, username, authMethod, keyToken }).length ||
        row.via.some(i => !ids.has(i))) throw new Error('Invalid host or missing dependency')
    const identityFile = authMethod === 'privateKey' ? (keyToken ? keys.get(keyToken) : original) : undefined
    if (authMethod === 'privateKey' && !(await usableKey(identityFile))) throw new Error('Unavailable key')
    const id = randomUUID()
    ids.set(index, id)
    const options = ssh && { ...ssh }
    // Remap only direct jumps. The flattened dependency chain was verified above.
    if (options && jumpIndexes) options.jumpHostIds = jumpIndexes.map(i => ids.get(i)!)
    profiles.push({ id, name, host, port: Number(port), username, authMethod, identityFile, ssh: options, favorite: false, notes })
    if (includeCredentials && password) secrets[`${id}:password`] = password
    if (includeCredentials && identityFile && !keyToken && passphrase) secrets[`${id}:passphrase`] = passphrase
  }
  return { profiles, secrets }
}
