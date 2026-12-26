import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { BackendError } from '../errors.ts'
import { invalid } from './der.ts'

export interface EncryptionKey { type: number; value: Buffer }

interface Profile {
  name: string
  keySize: number
  hash: 'sha1' | 'sha256' | 'sha384'
  /** Length of checksums. */
  macSize: number
  checksum: number
}
/** AES with HMAC-SHA1 (RFC 3962) and HMAC-SHA2 (RFC 8009), in the order of preference of MIT Kerberos. */
const PROFILES = new Map<number, Profile>([
  [18, { name: 'aes256-cts-hmac-sha1-96', keySize: 32, hash: 'sha1', macSize: 12, checksum: 16 }],
  [17, { name: 'aes128-cts-hmac-sha1-96', keySize: 16, hash: 'sha1', macSize: 12, checksum: 15 }],
  [20, { name: 'aes256-cts-hmac-sha384-192', keySize: 32, hash: 'sha384', macSize: 24, checksum: 20 }],
  [19, { name: 'aes128-cts-hmac-sha256-128', keySize: 16, hash: 'sha256', macSize: 16, checksum: 19 }],
])
const OTHER_NAMES: Record<number, string> = { 1: 'des-cbc-crc', 3: 'des-cbc-md5', 16: 'des3-cbc-sha1', 23: 'rc4-hmac', 24: 'rc4-hmac-exp', 25: 'camellia128-cts-cmac', 26: 'camellia256-cts-cmac' }
export const SUPPORTED: readonly number[] = [...PROFILES.keys()]
export const enctypeName = (type: number): string => PROFILES.get(type)?.name ?? OTHER_NAMES[type] ?? `number ${type}`

const BLOCK = 16
const ZERO = Buffer.alloc(BLOCK)

function profileOf(key: EncryptionKey): Profile {
  const profile = PROFILES.get(key.type)
  if (!profile) throw new BackendError('unsupported', `The Kerberos encryption type ${enctypeName(key.type)} is not supported`)
  if (key.value.length !== profile.keySize) throw invalid('bad key length')
  return profile
}

function cbc(key: Buffer, data: Buffer, decrypt = false): Buffer {
  const cipher = (decrypt ? createDecipheriv : createCipheriv)(`aes-${key.length * 8}-cbc`, key, ZERO).setAutoPadding(false)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

/** CBC with ciphertext stealing (CS3) and a zero initial vector. `data` holds at least one block. */
export function encryptCts(key: Buffer, data: Buffer): Buffer {
  const padded = Buffer.concat([data, ZERO.subarray(0, -data.length & 15)])
  const out = cbc(key, padded)
  if (out.length === BLOCK) return out
  const last = out.length - BLOCK, previous = last - BLOCK
  return Buffer.concat([out.subarray(0, previous), out.subarray(last), out.subarray(previous, previous + data.length - last)])
}
export function decryptCts(key: Buffer, data: Buffer): Buffer {
  if (data.length === BLOCK) return cbc(key, data, true)
  const rest = (data.length - 1) % BLOCK + 1
  const stolen = data.length - rest, last = stolen - BLOCK
  // The last block of plain CBC comes first and holds the end of the block before it, which was cut off.
  const block = cbc(key, data.subarray(last, stolen), true)
  const previous = Buffer.concat([data.subarray(stolen), block.subarray(rest)])
  const end = Buffer.from(block.subarray(0, rest).map((b, i) => b ^ previous[i]!))
  return Buffer.concat([cbc(key, Buffer.concat([data.subarray(0, last), previous]), true), end])
}

/** RFC 3961, section 5.1. */
export function nfold(input: Uint8Array, size: number): Buffer {
  const bits = BigInt(input.length * 8), value = BigInt(`0x${Buffer.from(input).toString('hex')}`)
  const mask = (1n << bits) - 1n, outBits = BigInt(size * 8), outMask = (1n << outBits) - 1n
  let copies = 1
  while (copies * input.length % size) copies++
  let all = 0n
  for (let i = 0; i < copies; i++) {
    const by = BigInt(13 * i) % bits
    all = all << bits | (value >> by | value << bits - by) & mask
  }
  // Addition with end-around carry.
  let sum = 0n
  for (; all; all >>= outBits) sum += all & outMask
  while (sum > outMask) sum = (sum & outMask) + (sum >> outBits)
  return Buffer.from(sum.toString(16).padStart(size * 2, '0'), 'hex')
}
/** DK of RFC 3961 for AES, where random-to-key is the identity. */
export function deriveSha1(key: Buffer, constant: Uint8Array): Buffer {
  let block = nfold(constant, BLOCK)
  const blocks: Buffer[] = []
  while (blocks.length * BLOCK < key.length) blocks.push(block = cbc(key, block))
  return Buffer.concat(blocks)
}
/** KDF-HMAC-SHA2 of RFC 8009. */
function deriveSha2(hash: string, key: Buffer, label: Buffer, size: number): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(size * 8)
  return createHmac(hash, key).update(Buffer.from([0, 0, 0, 1])).update(label).update(Buffer.from([0])).update(length).digest().subarray(0, size)
}

const Purpose = { checksum: 0x99, encryption: 0xaa, integrity: 0x55 } as const
/** Kc, Ke and Ki. */
export function deriveKey(key: EncryptionKey, usage: number, purpose: keyof typeof Purpose): Buffer {
  const { hash, keySize, macSize } = profileOf(key)
  const label = Buffer.alloc(5)
  label.writeUInt32BE(usage)
  label[4] = Purpose[purpose]
  return hash === 'sha1' ? deriveSha1(key.value, label) : deriveSha2(hash, key.value, label, purpose === 'encryption' ? keySize : macSize)
}
function mac(profile: Profile, key: Buffer, ...data: Uint8Array[]): Buffer {
  const hmac = createHmac(profile.hash, key)
  for (const d of data) hmac.update(d)
  return hmac.digest().subarray(0, profile.macSize)
}

export function encrypt(key: EncryptionKey, usage: number, data: Uint8Array, confounder: Uint8Array = randomBytes(BLOCK)): Buffer {
  const profile = profileOf(key)
  const plain = Buffer.concat([confounder, data])
  const encrypted = encryptCts(deriveKey(key, usage, 'encryption'), plain)
  const integrity = deriveKey(key, usage, 'integrity')
  return Buffer.concat([encrypted, profile.hash === 'sha1' ? mac(profile, integrity, plain) : mac(profile, integrity, ZERO, encrypted)])
}
export function decrypt(key: EncryptionKey, usage: number, data: Buffer): Buffer {
  const profile = profileOf(key)
  const size = data.length - profile.macSize
  if (size < BLOCK) throw invalid('encrypted part is too short')
  const encrypted = data.subarray(0, size)
  const integrity = deriveKey(key, usage, 'integrity')
  const check = (expected: Buffer) => { if (!timingSafeEqual(expected, data.subarray(size))) throw invalid('wrong checksum') }
  if (profile.hash !== 'sha1') check(mac(profile, integrity, ZERO, encrypted))
  const plain = decryptCts(deriveKey(key, usage, 'encryption'), encrypted)
  if (profile.hash === 'sha1') check(mac(profile, integrity, plain))
  return plain.subarray(BLOCK)
}
export function checksum(key: EncryptionKey, usage: number, ...data: Uint8Array[]): Buffer { return mac(profileOf(key), deriveKey(key, usage, 'checksum'), ...data) }
export const checksumType = (key: EncryptionKey): number => profileOf(key).checksum
/** A new key of the same type. */
export const randomKey = (like: EncryptionKey): EncryptionKey => ({ type: like.type, value: randomBytes(profileOf(like).keySize) })
