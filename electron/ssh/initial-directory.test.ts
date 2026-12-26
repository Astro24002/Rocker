import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { initialDirectoryCommand } from './terminal-directory'
import { normalizeHostProfile } from '../storage/host-store'

it('round trips optional paths and rejects non-path initializers', () => {
  const profile = { id:'test', name:'Test', username:'test', host:'node.example', port:22, authMethod:'password', favorite:false, notes:'' }
  expect(normalizeHostProfile(profile)).not.toHaveProperty('initialDirectory')
  expect(normalizeHostProfile({ ...profile, initialDirectory:'/srv/a b' })?.initialDirectory).toBe('/srv/a b')
  for (const initialDirectory of ['cd /','/a\nb','/a\0b',42]) expect(normalizeHostProfile({ ...profile, initialDirectory })).toBeUndefined()
})

it.skipIf(process.platform === 'win32')('opens an interactive shell in a literal directory, retaining the default on cd failure', () => {
  const dir = mkdtempSync(join(tmpdir(), "测试 ' $(`echo bad`); "))
  const run = (path:string) => execFileSync('/bin/sh', ['-c', initialDirectoryCommand(path)], {
    input:'pwd\nexit\n', encoding:'utf8', env:{ SHELL:'/bin/sh', PATH:'/usr/bin:/bin' }, stdio:['pipe','pipe','ignore']
  })
  try {
    expect(initialDirectoryCommand(dir)).not.toContain('echo bad')
    expect(run(dir)).toContain(dir)
    expect(run(dir+'/absent')).toContain(process.cwd())
  } finally { rmdirSync(dir) }
})
