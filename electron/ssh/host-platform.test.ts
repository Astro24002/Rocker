import { Client } from 'ssh2'
import { expect, it, vi } from 'vitest'
import { detectPlatform, observePlatform } from './host-platform'

it('prefers existing clues, limits probes to one per transport and tolerates denial', async () => {
  const client = new Client()
  const probe = vi.fn(async () => 'ID="debian"')
  observePlatform(client)
  client.emit('banner','Ubuntu Linux')
  expect(await detectPlatform(client,true,probe)).toBe('ubuntu')
  expect(probe).not.toHaveBeenCalled()
  const other = new Client()
  expect(await detectPlatform(other,false,probe)).toBeUndefined()
  expect(probe).not.toHaveBeenCalled()
  const results = await Promise.all([detectPlatform(other,true,probe),detectPlatform(other,true,probe)])
  expect(results).toEqual(['debian','debian'])
  expect(probe).toHaveBeenCalledOnce()
  expect(await detectPlatform(new Client(),true,async () => { throw new Error('denied') })).toBeUndefined()
})
