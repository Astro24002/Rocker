import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { parseHostTable, tableFormat } from './host-table'
import { readHostImport } from './host-import'
import { maxConfigBytes } from './config-import'

describe('host table boundaries', () => {
  it('handles reordered columns, quoted CRLF and double quotes, and preserves physical source lines', () => {
    const text = '\uFEFF"Notes",USERNAME,Label,Hostname/IP,KeyPath,Password\r\n"a,""b""\r\nc",ops,Lab,::1,~/.ssh/id," p,q "\r\n\r\n,dev,test,node.example,,'
    expect(tableFormat(text)).toBe('CSV')
    expect(parseHostTable(text, 'CSV', 'fixture')).toMatchObject([
      { name: 'Lab', host: '::1', username: 'ops', notes: 'a,"b"\r\nc', identityFile: join('fixture', '.ssh/id'), line: 2, password: ' p,q ' },
      { line: 5, username: 'dev', name: 'test' }
    ])
  })
  it('keeps tabs and lists in OpenSSH directives out of the spreadsheet path', () => {
    for (const first of ['Host\tbox', '# demo, comment', 'Include ~/.ssh/*.conf', 'PreferredAuthentications publickey,keyboard-interactive']) {
      expect(tableFormat(first)).toBeUndefined()
    }
  })
  it('does not shift credentials into preview fields or silently accept malformed input', () => {
    const header = 'Label,Hostname/IP,Username,Password\n'
    const [bad] = parseHostTable(header + 'Lab,localhost,shifted', 'CSV')
    expect(bad.blocked).toBe('columns')
    expect(JSON.stringify(bad)).not.toContain('shifted')
    expect(() => parseHostTable(header + '"unfinished', 'CSV')).toThrow('quotes at line 2')
    expect(() => parseHostTable('Label,Hostname/IP,label\n', 'CSV')).toThrow('header')
    expect(() => parseHostTable('Label,Address\n', 'CSV')).toThrow('header')
    expect(() => parseHostTable(header + 'x,host,u,\n'.repeat(257), 'CSV')).toThrow('count')
  })
  it('rejects non-UTF8 and oversized input before parsing', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'host-table-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const file = join(root, 'input')
    await writeFile(file, Buffer.from([0xff]))
    await expect(readHostImport(file)).rejects.toThrow('encoding')
    await writeFile(file, Buffer.alloc(maxConfigBytes + 1))
    await expect(readHostImport(file)).rejects.toThrow('size')
  })
})
