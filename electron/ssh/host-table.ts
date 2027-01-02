import { homedir } from 'node:os'
import { join } from 'node:path'
import { ConfigImportError } from './config-import'
import type { ImportRow } from '../../src/shared/host-import'

export function tableFormat(text: string) {
  const source = text.trimStart()
  // A quoted header can contain both delimiters, escaped quotes and newlines.
  let quoted = false
  let comma = false
  let tab = false
  let end = 0
  for (; end < source.length; end++) {
    const char = source[end]
    if (char === '"') quoted = !quoted
    if (quoted) continue
    if (char === '\r' || char === '\n') break
    if (char === ',') comma = true
    if (char === '\t') tab = true
  }
  if (!comma && !tab) return
  const first = source.slice(0, end)
  if (comma && tab) {
    // Tabs can be padding in a CSV header and commas can be part of TSV column names.
    const header = text.slice(0, text.length - source.length + end).replace(/^\uFEFF/, '')
    const csv = matchingHeader(header, ',')
    const tsv = matchingHeader(header, '\t')
    if (csv && tsv) throw new ConfigImportError(csv.line, 'header')
    if (csv) return 'CSV'
    if (tsv) return 'TSV'
  }
  // A tab after an OpenSSH directive is whitespace, even for an alias named Label.
  if (/^(?:#|[a-z]+[=\s])/i.test(first)) {
    const hasLabel = /(?:^|[,\t]) *"?label"? *(?:[,\t]|$)/i.test(first)
    const hasAddress = /(?:^|[,\t]) *"?hostname\/ip"? *(?:[,\t]|$)/i.test(first)
    if (!hasLabel || !hasAddress) return
  }
  return tab ? 'TSV' : 'CSV'
}

function matchingHeader(text: string, delimiter: string) {
  try {
    const [header] = records(text, delimiter)
    if (header && hostColumns(header.cells)) return header
  } catch (error) {
    // A quoted field in one dialect can be invalid under the other delimiter.
    if (!(error instanceof ConfigImportError)) throw error
  }
}

function hostColumns(cells: string[]) {
  const columns = cells.map(value => value.trim().toLowerCase())
  if (columns.includes('label') && columns.includes('hostname/ip') && new Set(columns).size === columns.length) return columns
}

function records(text: string, delimiter: string) {
  const out: { line: number; cells: string[] }[] = []
  let cells: string[] = []
  let line = 1, start = 1, offset = 0, quoted = false, closed = false
  for (let i = 0; i <= text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') i++
        else { quoted = false; closed = true }
      } else if (char === '\n' || (char === '\r' && text[i + 1] !== '\n')) line++
      continue
    }
    if (char === '"' && i === offset) { quoted = true; continue }
    if (char !== delimiter && char !== '\r' && char !== '\n' && char !== undefined) {
      if (closed || char === '"') throw new ConfigImportError(start, 'quotes')
      continue
    }
    if (cells.length >= 256) throw new ConfigImportError(start, 'header')
    cells.push(closed ? text.slice(offset + 1, i - 1).replaceAll('""', '"') : text.slice(offset, i))
    closed = false
    if (char !== delimiter) {
      if (cells.some(value => value.trim())) out.push({ line: start, cells })
      if (out.length > 257) throw new ConfigImportError(start, 'count')
      cells = []
      if (char === '\r' && text[i + 1] === '\n') i++
      start = ++line
    }
    offset = i + 1
  }
  if (quoted) throw new ConfigImportError(start, 'quotes')
  return out
}

export function parseHostTable(text: string, type: 'CSV' | 'TSV', home = homedir()) {
  const [header, ...rows] = records(text.replace(/^\uFEFF/, ''), type === 'CSV' ? ',' : '\t')
  const columns = header && hostColumns(header.cells)
  if (!columns) throw new ConfigImportError(header?.line ?? 1, 'header')
  if (!rows.length) throw new ConfigImportError(1, 'count')
  return rows.map(({ line, cells }) => {
    // Never display a shifted column: an apparent user or address could be a password.
    const malformed = cells.length !== columns.length
    const get = (column: string) => malformed ? '' : cells[columns.indexOf(column)] ?? ''
    const protocol = get('protocol').trim()
    const notes = get('notes'), password = get('password'), passphrase = get('passphrase')
    const path = get('keypath').trim()
    const identityFile = path.startsWith('~/') ? join(home, path.slice(2)) : path || undefined
    const blocked: ImportRow['blocked'] = malformed ? 'columns' : protocol && !/^ssh$/i.test(protocol) ? 'protocol' :
      notes.length > 10000 || password.length > 65536 || passphrase.length > 65536 ? 'length' : undefined
    return {
      name: get('label').trim(), host: get('hostname/ip').trim(), username: get('username').trim(),
      port: get('port').trim() || (malformed ? '' : '22'), line, blocked, notes, identityFile, password, passphrase
    }
  })
}
