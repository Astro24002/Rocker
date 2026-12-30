import { describe, expect, it } from 'vitest'
import { decodeOsc52 } from './osc52'

describe('OSC 52 clipboard writes', () => {
  it('accepts clipboard or default targets and preserves Unicode and line endings', () => {
    const text = '中🙂\r\n\tsecond line\n'
    const encoded = Buffer.from(text).toString('base64')
    expect(decodeOsc52(`c;${encoded}`)).toBe(text)
    expect(decodeOsc52(';YQ')).toBe('a')
  })

  it('limits decoded bytes, even when encoded lengths are identical', () => {
    const limit = 'a'.repeat(100 * 1024)
    expect(decodeOsc52('c;' + btoa(limit))).toBe(limit)
    expect(decodeOsc52('c;' + btoa(limit + 'a'))).toBeUndefined()
    expect(decodeOsc52('c;' + 'A'.repeat(200000))).toBeUndefined()
  })

  it('rejects reads, clears, unsupported targets, invalid Base64, binary and control sequences', () => {
    for (const data of ['c;?', ';?', 'c;', ';', 'p;YQ==', 'cp;YQ==', 'YQ==', 'c;Y Q==', 'c;YQ=',
      'c;YR==', 'c;A', 'c;/w==', 'c;AA==', 'c;' + btoa('\x1b[201~'), 'c;wps=']) {
      expect(decodeOsc52(data)).toBeUndefined()
    }
  })
})
