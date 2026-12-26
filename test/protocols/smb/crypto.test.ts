import { createCipheriv, createHash, getCiphers, randomBytes } from 'node:crypto'
import { gcm } from '@noble/ciphers/aes.js'
import { describe, expect, it } from 'vitest'
import { aesCmac, aesGmac, ccmOpen, ccmSeal, deriveKey, gcmOpen, gcmSeal, hmacSha256, Rc4 } from '../../../src/protocols/smb/crypto.ts'
import { md4 } from '../../../src/protocols/smb/md4.ts'
import { utf16 } from '../../../src/protocols/smb/wire.ts'
import { ccm300, ccm311, gcm311 } from './vectors.ts'

const hex = (h: string) => Buffer.from(h.replace(/\s/g, ''), 'hex')
/** Cuts a message at odd places, as headers and file contents are. */
const cut = (b: Buffer) => [b.subarray(0, 7), b.subarray(7, 7), b.subarray(7, 40), b.subarray(40)]

describe('smb crypto', () => {
  it('computes MD4 (RFC 1320 A.5)', () => {
    const vectors: Record<string, string> = {
      '': '31d6cfe0d16ae931b73c59d7e0c089c0', a: 'bde52cb31de33e46245e05fbdbd6fb24', abc: 'a448017aaf21d8525fc10ae87aa6729d',
      'message digest': 'd9130a8164549fe818874806e1c7014b', abcdefghijklmnopqrstuvwxyz: 'd79e1c308aa5bbcdeea8ed63df412da9',
      ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789: '043f8582f241db351ce627e153e7f0e4',
      '12345678901234567890123456789012345678901234567890123456789012345678901234567890': 'e33b4ddc9c38f2199c3e7b164fcc0536',
    }
    for (const [text, digest] of Object.entries(vectors)) expect(md4(Buffer.from(text)).toString('hex')).toBe(digest)
  })
  it('continues the RC4 key stream ([MS-NLMP] 4.2.4.4)', () => {
    const rc4 = new Rc4(hex('59f600973cc4960a25480a7c196e4c58'))
    expect(rc4.update(utf16('Plaintext')).toString('hex')).toBe('54e50165bf1936dc996020c1811b0f06fb5f')
    expect(rc4.update(hex('70352851f2564309')).toString('hex')).toBe('7fb38ec5c55d4976')
  })
  it('computes AES-CMAC (RFC 4493)', () => {
    const key = hex('2b7e151628aed2a6abf7158809cf4f3c')
    const message = hex('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710')
    for (const [length, mac] of [[0, 'bb1d6929e95937287fa37d129b756746'], [16, '070a16b46b4d4144f79bdd9dd04a287c'], [40, 'dfa66747de9ae63030ca32611497c827'], [64, '51f0bebf7e3b9d92fc49741779363cfe']] as const) {
      expect(aesCmac(key, [message.subarray(0, length)]).toString('hex')).toBe(mac)
      expect(aesCmac(key, cut(message.subarray(0, length))).toString('hex')).toBe(mac)
    }
  })
  it('computes AES-GMAC like an independent GCM', () => {
    const key = randomBytes(16), nonce = randomBytes(12), message = randomBytes(1000)
    const expected = Buffer.from(gcm(key, nonce, message).encrypt(new Uint8Array(0))).toString('hex')
    expect(aesGmac(key, nonce, [message]).toString('hex')).toBe(expected)
    expect(aesGmac(key, nonce, cut(message)).toString('hex')).toBe(expected)
  })
  it('derives the keys of SMB 3.0 and 3.1.1', () => {
    const context = (text: string) => Buffer.from(text, 'latin1')
    const s = hex(ccm300.sessionKey)
    expect(deriveKey(s, 'SMB2AESCMAC\0', context('SmbSign\0')).toString('hex')).toBe(ccm300.signingKey)
    expect(deriveKey(s, 'SMB2AESCCM\0', context('ServerIn \0')).toString('hex')).toBe(ccm300.encryptionKey)
    expect(deriveKey(s, 'SMB2AESCCM\0', context('ServerOut\0')).toString('hex')).toBe(ccm300.decryptionKey)
    for (const v of [gcm311, ccm311]) {
      let hash: Buffer = Buffer.alloc(64)
      for (const packet of [v.negotiateRequest, v.negotiateResponse, v.setupRequest1, v.setupResponse1, v.setupRequest2]) hash = createHash('sha512').update(hash).update(hex(packet)).digest()
      expect(hash.toString('hex')).toBe(v.preauthHash)
      expect(deriveKey(hex(v.sessionKey), 'SMBSigningKey\0', hash).toString('hex')).toBe(v.signingKey)
      expect(deriveKey(hex(v.sessionKey), 'SMBC2SCipherKey\0', hash).toString('hex')).toBe(v.encryptionKey)
      expect(deriveKey(hex(v.sessionKey), 'SMBS2CCipherKey\0', hash).toString('hex')).toBe(v.decryptionKey)
    }
  })
  it('verifies the signature of a Windows server', () => {
    for (const v of [gcm311, ccm311]) {
      const packet = hex(v.setupResponse2)
      const signature = Buffer.from(packet.subarray(48, 64))
      packet.fill(0, 48, 64)
      expect(aesCmac(hex(v.signingKey), [packet])).toEqual(signature)
    }
  })
  it('seals and opens messages recorded from Windows', () => {
    for (const [v, seal, open, length] of [[gcm311, gcmSeal, gcmOpen, 12], [ccm311, ccmSeal, ccmOpen, 11], [ccm300, ccmSeal, ccmOpen, 11]] as const) {
      for (const [key, plain, sealed] of [[v.encryptionKey, v.writeRequest, v.writeRequestSealed], [v.encryptionKey, v.readRequest, v.readRequestSealed], [v.decryptionKey, v.writeResponse, v.writeResponseSealed], [v.decryptionKey, v.readResponse, v.readResponseSealed]] as const) {
        const message = hex(sealed)
        const [tag, nonce, aad, data] = [message.subarray(4, 20), message.subarray(20, 20 + length), message.subarray(20, 52), message.subarray(52)]
        const result = seal(hex(key), nonce, aad, cut(hex(plain)))
        expect(Buffer.concat(result.data)).toEqual(data)
        expect(Buffer.from(result.tag)).toEqual(tag)
        expect(open(hex(key), nonce, aad, data, tag)?.toString('hex')).toBe(plain)
        data[3]! ^= 1
        expect(open(hex(key), nonce, aad, data, tag)).toBeUndefined()
      }
    }
  })
  it.skipIf(!getCiphers().includes('aes-256-ccm'))('matches AES-256-CCM of OpenSSL', () => {
    for (const length of [1, 16, 1000]) {
      const key = randomBytes(32), nonce = randomBytes(11), aad = randomBytes(32), plain = randomBytes(length)
      const cipher = createCipheriv('aes-256-ccm', key, nonce, { authTagLength: 16 })
      cipher.setAAD(aad, { plaintextLength: length })
      const data = cipher.update(plain)
      cipher.final()
      const sealed = ccmSeal(key, nonce, aad, [plain])
      expect(Buffer.concat(sealed.data)).toEqual(data)
      expect(Buffer.from(sealed.tag)).toEqual(cipher.getAuthTag())
    }
  })
  it('matches an independent AES-256-GCM', () => {
    const key = randomBytes(32), nonce = randomBytes(12), aad = randomBytes(32), plain = randomBytes(1000)
    const sealed = gcmSeal(key, nonce, aad, cut(plain))
    expect(Buffer.concat([...sealed.data, sealed.tag])).toEqual(Buffer.from(gcm(key, nonce, aad).encrypt(plain)))
  })
  it('truncates HMAC-SHA256', () => {
    // RFC 4231, test case 2
    expect(hmacSha256(Buffer.from('Jefe'), [Buffer.from('what do ya want '), Buffer.from('for nothing?')]).toString('hex')).toBe('5bdcc146bf60754e6a042426089575c7')
  })
})
