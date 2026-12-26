import { describe, expect, it } from 'vitest'
import { aesCtr, base32Decode, base32Encode, base64UrlDecode, base64UrlPadded, gcmDecrypt, gcmEncrypt, scrypt, sivDecrypt, sivEncrypt, unwrapKey, wrapKey } from '../../../src/core/cryptomator/primitives.ts'

const hex = (s: string) => Buffer.from(s.replace(/\s/g, ''), 'hex')

describe('AES-SIV (RFC 5297, appendix A)', () => {
  const deterministic = {
    key: hex('fffefdfcfbfaf9f8f7f6f5f4f3f2f1f0 f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff'),
    associated: [hex('101112131415161718191a1b1c1d1e1f2021222324252627')],
    plain: hex('112233445566778899aabbccddee'),
    sealed: hex('85632d07c6e8f37f950acd320a2ecc93 40c02b9690c4dc04daef7f6afe5c'),
  }
  const nonceBased = {
    key: hex('7f7e7d7c7b7a79787776757473727170 404142434445464748494a4b4c4d4e4f'),
    associated: [hex('00112233445566778899aabbccddeeffdeaddadadeaddadaffeeddccbbaa99887766554433221100'), hex('102030405060708090a0'), hex('09f911029d74e35bd84156c5635688c0')],
    plain: hex('7468697320697320736f6d6520706c61696e7465787420746f20656e6372797074207573696e67205349562d414553'),
    sealed: hex('7bdb6e3b432667eb06f4d14bff2fbd0f cb900f2fddbe404326601965c889bf17dba77ceb094fa663b7a3f748ba8af829ea64ad544a272e9c485b62a3fd5c0d'),
  }
  it.each([deterministic, nonceBased])('matches the example %#', ({ key, associated, plain, sealed }) => {
    expect(sivEncrypt(key, plain, ...associated).toString('hex')).toBe(sealed.toString('hex'))
    expect(sivDecrypt(key, sealed, ...associated).toString('hex')).toBe(plain.toString('hex'))
  })
  it('rejects changes of data and associated data', () => {
    const { key, associated, sealed } = deterministic
    const changed = Buffer.from(sealed)
    changed[20]! ^= 1
    expect(() => sivDecrypt(key, changed, ...associated)).toThrow()
    expect(() => sivDecrypt(key, sealed)).toThrow()
  })
})

it('wraps keys (RFC 3394, 4.6)', () => {
  const kek = hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
  const key = hex('00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f')
  const wrapped = hex('28c9f404c4b810f4cbccb35cfb87f8263f5786e2d80ed326cbc7f0e71a99f43bfb988b9b7a02dd21')
  expect(wrapKey(kek, key).equals(wrapped)).toBe(true)
  expect(unwrapKey(kek, wrapped).equals(key)).toBe(true)
  wrapped[3]! ^= 1
  expect(() => unwrapKey(kek, wrapped)).toThrow()
})
it('derives keys with scrypt (RFC 7914, 12)', async () => {
  expect((await scrypt(Buffer.alloc(0), Buffer.alloc(0), 16, 1)).toString('hex')).toBe('77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442')
  expect((await scrypt(Buffer.from('pleaseletmein'), Buffer.from('SodiumChloride'), 16384, 8)).toString('hex')).toBe('7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2')
})
it('encrypts with AES-256-CTR (NIST SP 800-38A, F.5.5)', () => {
  const key = hex('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4')
  expect(aesCtr(key, hex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff'), hex('6bc1bee22e409f96e93d7e117393172a')).toString('hex')).toBe('601ec313775789a5b7a7f504bbf3d228')
})
it('encrypts with AES-256-GCM (GCM specification, test case 14)', () => {
  const key = Buffer.alloc(32), nonce = Buffer.alloc(12)
  const sealed = gcmEncrypt(key, nonce, Buffer.alloc(16))
  expect(sealed.toString('hex')).toBe('cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919')
  expect(gcmDecrypt(key, nonce, sealed).equals(Buffer.alloc(16))).toBe(true)
  sealed[0]! ^= 1
  expect(() => gcmDecrypt(key, nonce, sealed)).toThrow()
})
it('encodes Base32 (RFC 4648, 10) and accepts the canonical form only', () => {
  const vectors = { '': '', f: 'MY======', fo: 'MZXQ====', foo: 'MZXW6===', foob: 'MZXW6YQ=', fooba: 'MZXW6YTB', foobar: 'MZXW6YTBOI======' }
  for (const [clear, encoded] of Object.entries(vectors)) {
    expect(base32Encode(Buffer.from(clear))).toBe(encoded)
    expect(base32Decode(encoded)?.toString()).toBe(clear)
  }
  for (const wrong of ['MY', 'MZ======', 'M1======', 'MY=====']) expect(base32Decode(wrong)).toBeUndefined()
})
it('encodes Base64URL and accepts the canonical form only', () => {
  expect(base64UrlPadded(Buffer.from([0xfb, 0xff]))).toBe('-_8=')
  expect(base64UrlDecode('-_8=', true)).toEqual(Buffer.from([0xfb, 0xff]))
  for (const wrong of ['-_8', '-_9=', '+/8=', '-_8==']) expect(base64UrlDecode(wrong, true)).toBeUndefined()
  expect(base64UrlDecode('-_8', false)).toEqual(Buffer.from([0xfb, 0xff]))
  expect(base64UrlDecode('-_8=', false)).toBeUndefined()
})
