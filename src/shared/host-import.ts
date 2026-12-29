export type ImportField = 'name' | 'host' | 'port' | 'username'
export type ImportProblem = ImportField | 'key' | 'columns' | 'protocol' | 'length' | 'route'
export interface HostEdit {
  index: number
  name: string
  host: string
  port: string
  username: string
  authMethod: 'password' | 'privateKey' | 'agent'
  keyToken?: string
}

export interface ImportRow extends HostEdit {
  line: number
  sourceName: string
  blocked?: 'columns' | 'protocol' | 'length'
  hasPassword: boolean
  hasPassphrase: boolean
  keyAvailable: boolean
  agentAllowed: boolean
  via: number[]
  interactive?: 'only' | 'after-primary'
}

export interface HostPreview {
  token: string
  name: string
  type: 'CSV' | 'TSV' | 'OpenSSH'
  rows: ImportRow[]
  existingNames: string[]
  skipsAddKeysToAgent?: boolean
}

export interface ImportRequest { token: string; selected: HostEdit[]; includeCredentials: boolean }
export type ReviewedRow = ImportRow & {
  status: 'ok' | 'dup' | 'bad'
  errors: ImportProblem[]
  secret: boolean
  suggestion?: string
}

export function hostNameKey(name: string): string {
  return name.trim().normalize('NFKC').toLowerCase()
}

function address(value: string) {
  if (!value || value.length > 512 || /[\s\\/?#@%]/.test(value)) return false
  if (value.includes(':')) {
    if (!/^[a-f0-9:.]+$/i.test(value)) return false
    try { return !!new URL(`http://[${value}]/`).hostname } catch { return false }
  }
  if (/^[\d.]+$/.test(value)) return value.split('.').length === 4 && value.split('.').every(n => /^\d{1,3}$/.test(n) && +n <= 255)
  return /^[\p{L}\p{N}_.-]+$/u.test(value) && !value.includes('..') && !value.startsWith('.')
}

export function validateImportRow(row: ImportRow): ImportProblem[] {
  if (row.blocked) return [row.blocked]
  const errors: ImportProblem[] = []
  const unsafe = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
  if (!row.name.trim() || row.name.length > 256 || unsafe.test(row.name)) errors.push('name')
  if (!address(row.host)) errors.push('host')
  if (!/^\d{1,5}$/.test(row.port) || +row.port < 1 || +row.port > 65535) errors.push('port')
  if (!row.username || row.username.length > 256 || /\s/.test(row.username) || unsafe.test(row.username)) errors.push('username')
  if (row.authMethod === 'privateKey' && !row.keyAvailable && !row.keyToken) errors.push('key')
  return errors
}

export function reviewImport(rows: ImportRow[], existing: string[], priority: number[] = []): ReviewedRow[] {
  const taken = new Set(existing.map(hostNameKey))
  const reserved = new Set([...taken, ...rows.map(row => hostNameKey(row.name))])
  const result: ReviewedRow[] = rows.map(row => ({ ...row, errors: validateImportRow(row), status: 'bad',
    secret: row.hasPassword || (row.hasPassphrase && row.authMethod === 'privateKey' && !row.keyToken) }))
  // Previously ready rows keep their names when another row is edited to collide with them.
  for (const i of new Set([...priority, ...rows.keys()])) {
    const row = result[i]
    if (row.errors.length) continue
    const key = hostNameKey(row.name)
    row.status = taken.has(key) ? 'dup' : 'ok'
    taken.add(key)
  }
  const counters = new Map<string, number>()
  for (const row of result) {
    if (row.status === 'dup') {
      const base = row.name.replace(/ \([1-9]\d*\)$/, '') || row.name
      const key = hostNameKey(base)
      let n = counters.get(key) ?? 1
      let name: string
      do {
        const suffix = ` (${n++})`
        name = base.slice(0, 256 - suffix.length).replace(/[\ud800-\udbff]$/, '').trimEnd() + suffix
      } while (reserved.has(hostNameKey(name)))
      counters.set(key, n)
      reserved.add(hostNameKey(name))
      row.suggestion = name
    }
    // OpenSSH resolution places dependencies before their consumers.
    if (row.status === 'ok' && row.via.some(i => result[i].status !== 'ok')) {
      row.status = 'bad'
      row.errors.push('route')
    }
  }
  return result
}
