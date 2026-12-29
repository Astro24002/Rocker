import {expect, it} from 'vitest'
import {keywordMatches} from './terminal-highlights'

it('matches whole words and addresses, not partial words, timestamps or invalid IPs', () => {
  const line = '中文 Error WARNING ok Info Debug 192.0.2.1 2001:db8::1 aa:bb:cc:dd:ee:ff 00-11-22-33-44-55'
  const matches = keywordMatches(line)
  expect(matches.map(match => match.color)).toEqual([0,1,2,3,4,5,5,5,5])
  expect(matches.map(m => line.slice(m.start,m.start+m.width))).toEqual(line.split(' ').slice(1))
  expect(keywordMatches('errors connection_ok 999.1.1.1 12:33:57 2001::db8::1')).toEqual([])
})
