import { createCipheriv, createDecipheriv, createHash, createHmac, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { aeskw, aessiv } from '@noble/ciphers/aes.js'
import { BackendError } from '../errors.ts'
import type { BackendErrorOptions } from '../errors.ts'

/** Encryption and MAC master key of a vault, 256 bits each. */
export interface MasterKeys { encryption: Buffer; mac: Buffer }

export function vaultFailure(message: string, options?: BackendErrorOptions): BackendError {
  return new BackendError('vault-failure', message, options)
}

// Electron's BoringSSL has neither AES key wrap nor AES-SIV, hence the JavaScript implementations.

/** RFC 3394. */
export function wrapKey(kek: Uint8Array, key: Uint8Array): Buffer { return Buffer.from(aeskw(kek).encrypt(key)) }
/** RFC 3394. Throws when the integrity check fails. */
export function unwrapKey(kek: Uint8Array, wrapped: Uint8Array): Buffer { return Buffer.from(aeskw(kek).decrypt(wrapped)) }

/** RFC 5297; `key` is the MAC key followed by the CTR key. */
export function sivEncrypt(key: Uint8Array, plain: Uint8Array, ...associated: Uint8Array[]): Buffer {
  return Buffer.from(aessiv(key, ...associated).encrypt(plain))
}
/** RFC 5297. Throws when the data is not authentic. */
export function sivDecrypt(key: Uint8Array, sealed: Uint8Array, ...associated: Uint8Array[]): Buffer {
  return Buffer.from(aessiv(key, ...associated).decrypt(sealed))
}

/** Encryption and decryption are the same operation. */
export function aesCtr(key: Uint8Array, nonce: Uint8Array, data: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-ctr', key, nonce)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

const TAG = 16
/** Returns the ciphertext followed by the 16 byte tag. */
export function gcmEncrypt(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array, associated?: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG })
  if (associated) cipher.setAAD(associated)
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}
/** Throws when the data is not authentic. */
export function gcmDecrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, associated?: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG })
  if (associated) decipher.setAAD(associated)
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG))
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()])
}

export function hmac(algorithm: 'sha256' | 'sha384' | 'sha512', key: Uint8Array, ...data: Uint8Array[]): Buffer {
  const mac = createHmac(algorithm, key)
  for (const d of data) mac.update(d)
  return mac.digest()
}
export function sha1(data: Uint8Array | string): Buffer { return createHash('sha1').update(data).digest() }
export function equal(a: Uint8Array, b: Uint8Array): boolean { return a.length === b.length && timingSafeEqual(a, b) }

/** Bytes of a passphrase in its normal form. The caller overwrites them after use; the string itself is out of reach. */
export function passphraseBytes(passphrase: string): Buffer { return Buffer.from(passphrase.normalize('NFC'), 'utf8') }

export function scrypt(password: Uint8Array, salt: Uint8Array, cost: number, blockSize: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const maxmem = 128 * blockSize * (cost + 16)
    scryptCallback(password, salt, 32, { N: cost, r: blockSize, p: 1, maxmem }, (e, key) => { if (e) reject(e); else resolve(key) })
  })
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
/** RFC 4648 with padding. */
export function base32Encode(data: Uint8Array): string {
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of data) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) { bits -= 5; out += BASE32[(value >>> bits) & 31] }
    value &= (1 << bits) - 1
  }
  if (bits) out += BASE32[(value << (5 - bits)) & 31]
  return out.padEnd(Math.ceil(out.length / 8) * 8, '=')
}
/** Case-insensitive. Returns undefined unless `text` is the canonical encoding of some data. */
export function base32Decode(text: string): Buffer | undefined {
  const upper = text.toUpperCase()
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const c of upper.replace(/=+$/, '')) {
    const digit = BASE32.indexOf(c)
    if (digit < 0) return undefined
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) { bits -= 8; out.push(value >>> bits); value &= (1 << bits) - 1 }
  }
  const data = Buffer.from(out)
  return base32Encode(data) === upper ? data : undefined
}

/** Base64URL with padding, as used by Cryptomator for names. */
export function base64UrlPadded(data: Uint8Array): string {
  const text = Buffer.from(data).toString('base64url')
  return text.padEnd(Math.ceil(text.length / 4) * 4, '=')
}
/** Node decodes leniently; only the canonical form is accepted here so that every name has one encoding. */
export function base64UrlDecode(text: string, padded: boolean): Buffer | undefined {
  const data = Buffer.from(text, 'base64url')
  return (padded ? base64UrlPadded(data) : data.toString('base64url')) === text ? data : undefined
}
