import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { nativeResponse } from '../../../src/protocols/irods/auth.ts'
import { formatChecksum, parseChecksum } from '../../../src/protocols/irods/checksum.ts'
import { parseAccount, readConfig } from '../../../src/protocols/irods/config.ts'
import { irodsError } from '../../../src/protocols/irods/errors.ts'
import { applyPatch, pointerValue } from '../../../src/protocols/irods/json-patch.ts'
import { childOf, pack, textOf, unpack } from '../../../src/protocols/irods/packing.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { protocol } from '../../../src/protocols/irods/index.ts'
import { testHost } from '../../support/context.ts'
import { decode, encode } from './mock/codec.ts'

describe('packing', () => {
  const value = ` it's <a> "b" & \`c\`\n\x01 `
  it('is understood by the codec made from the pack instructions', () => {
    for (const legacyQuotes of [false, true]) {
      expect(decode('STR_PI', pack('STR_PI', [['myStr', value]]), { legacyQuotes })).toEqual({ myStr: value })
      expect(textOf(unpack(encode('STR_PI', { myStr: value }, { legacyQuotes }), legacyQuotes), 'myStr')).toBe(value)
    }
  })
  it('reads the backtick of old servers and leaves entities in text alone', () => {
    expect(textOf(unpack('<STR_PI><myStr>&apos;&amp;lt;&#39;</myStr></STR_PI>', true), 'myStr')).toBe('`&lt;&#39;')
  })
  it('rejects malformed messages', () => {
    for (const text of ['', 'text', '<a>', '<a></b>', '<a><b></a></b>', '</a>']) expect(() => unpack(text), text).toThrow('malformed')
    expect(childOf(unpack('<a><b/></a>'), 'b')).toEqual({ name: 'b', text: '', children: [] })
  })
})

describe('checksums', () => {
  it('converts the notation of the catalog', () => {
    // SHA-256 and MD5 of the empty string.
    for (const [text, algorithm, hash] of [
      ['sha2:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=', 'sha256', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['d41d8cd98f00b204e9800998ecf8427e', 'md5', 'd41d8cd98f00b204e9800998ecf8427e'],
      ['sha1:2jmj7l5rSw0yVb/vlWAYkK/YBwk=', 'sha1', 'da39a3ee5e6b4b0d3255bfef95601890afd80709'],
      ['adler32:00000001', 'adler32', '00000001'],
    ] as const) {
      expect(parseChecksum(text)).toEqual({ algorithm, hash })
      expect(formatChecksum({ algorithm, hash })).toBe(text)
    }
    expect(parseChecksum('')).toBeUndefined()
    expect(formatChecksum({ algorithm: 'crc32', hash: '00000000' })).toBeUndefined()
  })
})

describe('native authentication', () => {
  it('hashes 64 bytes of challenge and 50 of password without zero bytes in the response', () => {
    for (let i = 0; i < 300; i++) {
      const challenge = createHash('sha256').update(String(i)).digest('hex')
      const expected = createHash('md5').update(challenge + 'secret' + '\0'.repeat(44)).digest('hex').replace(/../g, b => b === '00' ? '01' : b)
      expect(nativeResponse(Buffer.from(challenge), 'secret').toString('hex')).toBe(expected)
    }
  })
})

describe('configuration', () => {
  const descriptor = protocol.descriptors[0]!
  const read = (region: string | undefined, options: Record<string, string> = {}) => readConfig(testHost(descriptor, { ...(region !== undefined && { region }) }), descriptor, layeredOptions(options))
  it('reads the documented properties', () => {
    expect(read('zone')).toMatchObject({ zone: 'zone', policy: 'automatic', deletePermanently: false, bufferSize: 4194304, parallel: { threshold: 33554432, connections: 3 }, encryption: { algorithm: 'AES-256-CBC', keySize: 32, saltSize: 8, hashRounds: 16 } })
    expect(read('zone:resc')).toMatchObject({ zone: 'zone', resource: 'resc' })
    expect(read('zone:resc', { 'Destination Resource': 'other', 'Delete Objects Permanently': 'yes', 'Parallel Transfer Connections': '99' })).toMatchObject({ resource: 'other', deletePermanently: true, parallel: { connections: 10 } })
    expect(read(undefined).zone).toBeUndefined()
    expect(() => read('zone', { 'Client Server Negotiation': 'maybe' })).toThrow('Unknown Client Server Negotiation')
  })
  it('takes the zone of the bookmark before the one of the profile, and the resource of the profile only for its own zone', () => {
    const profile = { ...descriptor, region: 'zone:resc' }
    const zoneOf = (region?: string) => { const { zone, resource } = readConfig(testHost(profile, region === undefined ? {} : { region }), profile, layeredOptions({})); return [zone, resource] }
    expect(descriptor).toMatchObject({ regionLabel: 'Zone', defaultPort: 1247 })
    expect(zoneOf()).toEqual(['zone', 'resc'])
    expect(zoneOf('')).toEqual(['zone', 'resc'])
    expect(zoneOf(' zone ')).toEqual(['zone', 'resc'])
    expect(zoneOf('zone:own')).toEqual(['zone', 'own'])
    expect(zoneOf('other')).toEqual(['other', undefined])
  })
  it('reads user names and schemes', () => {
    expect(parseAccount('alice', undefined)).toEqual({ name: 'alice', scheme: 'native' })
    expect(parseAccount('alice#zone', 'standard')).toEqual({ name: 'alice', zone: 'zone', scheme: 'native' })
    expect(parseAccount('PAM:alice', 'native')).toEqual({ name: 'alice', scheme: 'pam_password' })
    expect(() => parseAccount('alice', 'gsi')).toThrow('not supported')
  })
})

describe('errors', () => {
  it('considers the code and the errno', () => {
    expect(irodsError(-818000, undefined, '/a')).toMatchObject({ code: 'access-denied', status: -818000, path: '/a' })
    expect(irodsError(-510013)).toMatchObject({ code: 'access-denied' })
    expect(irodsError(-513028)).toMatchObject({ code: 'quota-exceeded' })
    expect(irodsError(-999999, 'detail')).toMatchObject({ code: 'unknown', message: 'detail\n(iRODS error -999999)' })
  })
})

describe('JSON patches', () => {
  // Examples of RFC 6902, appendix A, and RFC 6901, section 5.
  it.each([
    [{ foo: 'bar' }, [{ op: 'add', path: '/baz', value: 'qux' }], { baz: 'qux', foo: 'bar' }],
    [{ foo: ['bar', 'baz'] }, [{ op: 'add', path: '/foo/1', value: 'qux' }], { foo: ['bar', 'qux', 'baz'] }],
    [{ baz: 'qux', foo: 'bar' }, [{ op: 'remove', path: '/baz' }], { foo: 'bar' }],
    [{ foo: ['bar', 'qux', 'baz'] }, [{ op: 'remove', path: '/foo/1' }], { foo: ['bar', 'baz'] }],
    [{ baz: 'qux', foo: 'bar' }, [{ op: 'replace', path: '/baz', value: 'boo' }], { baz: 'boo', foo: 'bar' }],
    [{ foo: { bar: 'baz', waldo: 'fred' }, qux: { corge: 'grault' } }, [{ op: 'move', from: '/foo/waldo', path: '/qux/thud' }], { foo: { bar: 'baz' }, qux: { corge: 'grault', thud: 'fred' } }],
    [{ foo: ['all', 'grass', 'cows', 'eat'] }, [{ op: 'move', from: '/foo/1', path: '/foo/3' }], { foo: ['all', 'cows', 'eat', 'grass'] }],
    [{ foo: 'bar' }, [{ op: 'add', path: '/child', value: { grandchild: {} } }], { foo: 'bar', child: { grandchild: {} } }],
    [{ '/': 9, '~1': 10 }, [{ op: 'test', path: '/~01', value: 10 }], { '/': 9, '~1': 10 }],
    [{ foo: ['bar'] }, [{ op: 'add', path: '/foo/-', value: ['abc', 'def'] }], { foo: ['bar', ['abc', 'def']] }],
  ])('%j patched with %j', (document, patch, expected) => {
    const before = structuredClone(document)
    expect(applyPatch(document, patch, '')).toEqual(expected)
    expect(document).toEqual(before)
  })
  it('inserts the answer where the server gives no value', () => {
    expect(applyPatch({}, [{ op: 'add', path: '/a~1b' }], 'answer')).toEqual({ 'a/b': 'answer' })
    expect(pointerValue({ 'a/b': ['x', 'y'] }, '/a~1b/1')).toBe('y')
    expect(pointerValue({}, '/missing/path')).toBe('')
  })
  it('rejects invalid patches', () => {
    for (const step of [{ op: 'add', path: '/a/b' }, { op: 'remove', path: '/a' }, { op: 'test', path: '/a', value: 1 }, { op: 'add', path: 'a' }, { op: 'jump', path: '/a' }, null]) {
      expect(() => applyPatch({}, [step], '')).toThrow('invalid authentication state')
    }
    expect(Object.getPrototypeOf(applyPatch({}, [{ op: 'add', path: '/__proto__', value: { x: 1 } }], ''))).toBe(Object.prototype)
  })
})
