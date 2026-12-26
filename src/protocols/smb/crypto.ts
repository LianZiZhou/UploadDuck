import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto'
import type { CipherGCMTypes } from 'node:crypto'

/** Messages are passed as parts, so that file contents need not be copied behind their header. */
type Parts = readonly Uint8Array[]
const ZERO = Buffer.alloc(16)
const size = (parts: Parts): number => parts.reduce((n, p) => n + p.length, 0)

/** BoringSSL has no RC4. */
export class Rc4 {
  readonly #s = Uint8Array.from({ length: 256 }, (_, i) => i)
  #i = 0
  #j = 0
  constructor(key: Uint8Array) {
    const s = this.#s
    for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i]! + key[i % key.length]!) & 255; const t = s[i]!; s[i] = s[j]!; s[j] = t }
  }
  /** Encrypts or decrypts; the key stream continues over successive calls. */
  update(data: Uint8Array): Buffer {
    const s = this.#s
    return Buffer.from(data.map(byte => {
      this.#i = (this.#i + 1) & 255
      const a = s[this.#i]!
      this.#j = (this.#j + a) & 255
      const b = s[this.#j]!
      s[this.#i] = b; s[this.#j] = a
      return byte ^ s[(a + b) & 255]!
    }))
  }
}

/** SP800-108 counter mode with HMAC-SHA256 and a 32 bit counter ([MS-SMB2] 3.1.4.2). `label` includes its NUL. */
export function deriveKey(key: Uint8Array, label: string, context: Uint8Array, length = 16): Buffer {
  const bits = Buffer.alloc(4)
  bits.writeUInt32BE(length * 8)
  return createHmac('sha256', key).update(Buffer.from([0, 0, 0, 1])).update(label, 'latin1').update(ZERO.subarray(0, 1)).update(context).update(bits).digest().subarray(0, length)
}

export function hmacSha256(key: Uint8Array, parts: Parts): Buffer {
  const mac = createHmac('sha256', key)
  for (const p of parts) mac.update(p)
  return mac.digest().subarray(0, 16)
}

/** RFC 4493 on top of native AES-CBC, whose last block is the MAC. */
export function aesCmac(key: Uint8Array, parts: Parts): Buffer {
  const ecb = createCipheriv('aes-128-ecb', key, null).setAutoPadding(false)
  const k1 = double(ecb.update(ZERO))
  const total = size(parts)
  const lastLength = total === 0 ? 0 : (total - 1) % 16 + 1
  const last = Buffer.alloc(16)
  const cbc = createCipheriv('aes-128-cbc', key, ZERO).setAutoPadding(false)
  let left = total - lastLength
  let filled = 0
  for (const p of parts) {
    const head = Math.min(left, p.length)
    if (head) cbc.update(p.subarray(0, head))
    left -= head
    last.set(p.subarray(head), filled)
    filled += p.length - head
  }
  if (lastLength < 16) last[lastLength] = 0x80
  const mask = lastLength === 16 ? k1 : double(k1)
  return cbc.update(last.map((b, i) => b ^ mask[i]!))
}

function double(block: Uint8Array): Buffer {
  const out = Buffer.alloc(16)
  for (let i = 0; i < 16; i++) out[i] = (block[i]! << 1) | ((block[i + 1] ?? 0) >> 7)
  if (block[0]! & 0x80) out[15]! ^= 0x87
  return out
}

/** RFC 4543: GCM without plaintext. */
export function aesGmac(key: Uint8Array, nonce: Uint8Array, parts: Parts): Buffer {
  const gcm = createCipheriv('aes-128-gcm', key, nonce)
  gcm.setAAD(parts.length === 1 ? parts[0]! : Buffer.concat(parts))
  gcm.final()
  return gcm.getAuthTag()
}

export interface Sealed { data: Buffer[]; tag: Buffer }

export function gcmSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, parts: Parts): Sealed {
  const gcm = createCipheriv(gcmName(key), key, nonce)
  gcm.setAAD(aad)
  const data = parts.map(p => gcm.update(p))
  gcm.final()
  return { data, tag: gcm.getAuthTag() }
}

/** Returns undefined when the tag does not match. */
export function gcmOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, data: Uint8Array, tag: Uint8Array): Buffer | undefined {
  const gcm = createDecipheriv(gcmName(key), key, nonce, { authTagLength: 16 })
  gcm.setAAD(aad)
  gcm.setAuthTag(tag)
  const plain = gcm.update(data)
  try { gcm.final() } catch { return undefined }
  return plain
}
const gcmName = (key: Uint8Array): CipherGCMTypes => key.length === 32 ? 'aes-256-gcm' : 'aes-128-gcm'

/** RFC 3610 with a 16 byte tag, composed of native CTR and CBC because BoringSSL does not offer CCM. */
export function ccmSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, parts: Parts): Sealed {
  const mac = ccmMac(key, nonce, aad, parts)
  const { ctr, mask } = ccmStream(key, nonce)
  return { data: parts.map(p => ctr.update(p)), tag: mac.map((b, i) => b ^ mask[i]!) as Buffer }
}

export function ccmOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, data: Uint8Array, tag: Uint8Array): Buffer | undefined {
  const { ctr, mask } = ccmStream(key, nonce)
  const plain = ctr.update(data)
  const mac = ccmMac(key, nonce, aad, [plain])
  return equal(mac.map((b, i) => b ^ mask[i]!), tag) ? plain : undefined
}

function ccmStream(key: Uint8Array, nonce: Uint8Array) {
  const counter = Buffer.alloc(16)
  counter[0] = 14 - nonce.length
  counter.set(nonce, 1)
  const ctr = createCipheriv(`aes-${key.length * 8}-ctr`, key, counter)
  return { ctr, mask: ctr.update(ZERO) }
}

function ccmMac(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, parts: Parts): Buffer {
  const total = size(parts)
  const cbc = createCipheriv(`aes-${key.length * 8}-cbc`, key, ZERO).setAutoPadding(false)
  const head = Buffer.alloc(16 + Math.ceil((aad.length + 2) / 16) * 16)
  // Flags: additional data present, 16 byte tag, size of the length field.
  head[0] = 0x40 | 7 << 3 | (14 - nonce.length)
  head.set(nonce, 1)
  head.writeUInt32BE(total, 12)
  head.writeUInt16BE(aad.length, 16)
  head.set(aad, 18)
  let last = cbc.update(head)
  for (const p of parts) { const out = cbc.update(p); if (out.length) last = out }
  const pad = -total & 15
  if (pad) last = cbc.update(ZERO.subarray(0, pad))
  return Buffer.from(last.subarray(-16))
}

/** Constant time. */
export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}
