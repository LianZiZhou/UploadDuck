import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { encodeB2, hasDotSegment } from '../../../src/protocols/b2/encoding.ts'
import { decodeB2 } from './server.ts'

// Published test cases: https://www.backblaze.com/docs/cloud-storage-native-api-string-encoding
const cases = JSON.parse(readFileSync(new URL('./fixtures/string-encoding.json', import.meta.url), 'utf8')) as { fullyEncoded: string; minimallyEncoded: string; string: string }[]

describe('B2 string encoding', () => {
  it('passes the published test cases', () => {
    expect(cases).toHaveLength(98)
    for (const c of cases) expect([c.fullyEncoded, c.minimallyEncoded]).toContain(encodeB2(c.string))
  })
  it('is understood by the decoder of the test server, which passes them too', () => {
    for (const c of cases) {
      expect(decodeB2(c.minimallyEncoded)).toBe(c.string)
      expect(decodeB2(c.fullyEncoded)).toBe(c.string)
    }
    expect(decodeB2(encodeB2(cases.map(c => c.string).join('')))).toBe(cases.map(c => c.string).join(''))
  })
  it('does not decode what was escaped in the name itself', () => { expect(encodeB2('100%2F.txt')).toBe('100%252F.txt') })
  it('finds names that URLs cannot express', () => {
    for (const name of ['..', 'a/../b', './a', 'a/.']) expect(hasDotSegment(name)).toBe(true)
    for (const name of ['a..b', '.hidden', 'a/...', 'a./b']) expect(hasDotSegment(name)).toBe(false)
  })
})
