import { createHash } from 'node:crypto'
import type { Hash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { ChecksumAlgorithm } from '../contracts/item.ts'

export interface Hasher {
  update(data: Uint8Array): void
  /** Lower-case hex as in `Checksum.hash`; numbers have the most significant byte first. Call once, at the end. */
  digest(): string
}

export function createHasher(algorithm: ChecksumAlgorithm): Hasher {
  switch (algorithm) {
    case 'crc32': return rolling(crc32, 0)
    case 'crc32c': return rolling(crc32c, 0)
    case 'adler32': return rolling(adler32, 1)
    case 'crc64nvme': return new Crc64()
    case 'dropbox': return new DropboxHash()
    case 'quickxor': return new QuickXorHash()
    default: {
      const hash = createHash(algorithm)
      return { update: data => { hash.update(data) }, digest: () => hash.digest('hex') }
    }
  }
}

function rolling(step: (data: Uint8Array, previous: number) => number, value: number): Hasher {
  return { update: data => { value = step(data, value) }, digest: () => value.toString(16).padStart(8, '0') }
}

// CRC-32C (Castagnoli), RFC 3720 section B.4. Eight tables process eight bytes per step.
const TABLES = Array.from({ length: 8 }, () => new Uint32Array(256))
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1
  TABLES[0]![i] = c
}
for (let t = 1; t < 8; t++) for (let i = 0; i < 256; i++) { const p = TABLES[t - 1]![i]!; TABLES[t]![i] = TABLES[0]![p & 255]! ^ (p >>> 8) }

/** Pass the previous result to continue a calculation. */
export function crc32c(data: Uint8Array, previous = 0): number {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES as [Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array]
  let c = ~previous
  let i = 0
  for (const end = data.length - 7; i < end; i += 8) {
    c = t7[(c ^ data[i]!) & 255]! ^ t6[((c >>> 8) ^ data[i + 1]!) & 255]! ^ t5[((c >>> 16) ^ data[i + 2]!) & 255]! ^ t4[(c >>> 24) ^ data[i + 3]!]!
      ^ t3[data[i + 4]!]! ^ t2[data[i + 5]!]! ^ t1[data[i + 6]!]! ^ t0[data[i + 7]!]!
  }
  for (; i < data.length; i++) c = t0[(c ^ data[i]!) & 255]! ^ (c >>> 8)
  return ~c >>> 0
}

/** RFC 1950. The first call starts with `previous` 1. */
export function adler32(data: Uint8Array, previous = 1): number {
  let a = previous & 0xffff, b = previous >>> 16
  for (let i = 0; i < data.length;) {
    // 5552 is the longest run that cannot overflow 32 bits.
    for (const end = Math.min(i + 5552, data.length); i < end; i++) { a += data[i]!; b += a }
    a %= 65521; b %= 65521
  }
  return ((b << 16) | a) >>> 0
}

// CRC-64/NVME, eight tables of 256 entries as 32-bit halves: BigInt arithmetic is too slow per byte.
const HI = new Uint32Array(8 * 256), LO = new Uint32Array(8 * 256)
for (let i = 0; i < 256; i++) {
  let hi = 0, lo = i
  for (let bit = 0; bit < 8; bit++) {
    const odd = lo & 1
    lo = (lo >>> 1) | (hi << 31)
    hi >>>= 1
    if (odd) { hi ^= 0x9a6c9329; lo ^= 0xac4bc9b5 }
  }
  HI[i] = hi; LO[i] = lo
}
for (let i = 256; i < 8 * 256; i++) {
  const hi = HI[i - 256]!, lo = LO[i - 256]!
  HI[i] = (hi >>> 8) ^ HI[lo & 0xff]!
  LO[i] = ((lo >>> 8) | (hi << 24)) ^ LO[lo & 0xff]!
}

class Crc64 implements Hasher {
  #hi = -1
  #lo = -1

  update(data: Uint8Array): void {
    let hi = this.#hi, lo = this.#lo, i = 0
    for (const end = data.length - 7; i < end; i += 8) {
      const a = lo ^ (data[i]! | data[i + 1]! << 8 | data[i + 2]! << 16 | data[i + 3]! << 24)
      const b = hi ^ (data[i + 4]! | data[i + 5]! << 8 | data[i + 6]! << 16 | data[i + 7]! << 24)
      const t7 = 1792 + (a & 0xff), t6 = 1536 + (a >>> 8 & 0xff), t5 = 1280 + (a >>> 16 & 0xff), t4 = 1024 + (a >>> 24)
      const t3 = 768 + (b & 0xff), t2 = 512 + (b >>> 8 & 0xff), t1 = 256 + (b >>> 16 & 0xff), t0 = b >>> 24
      hi = HI[t7]! ^ HI[t6]! ^ HI[t5]! ^ HI[t4]! ^ HI[t3]! ^ HI[t2]! ^ HI[t1]! ^ HI[t0]!
      lo = LO[t7]! ^ LO[t6]! ^ LO[t5]! ^ LO[t4]! ^ LO[t3]! ^ LO[t2]! ^ LO[t1]! ^ LO[t0]!
    }
    for (; i < data.length; i++) {
      const t = (lo ^ data[i]!) & 0xff
      lo = ((lo >>> 8) | (hi << 24)) ^ LO[t]!
      hi = (hi >>> 8) ^ HI[t]!
    }
    this.#hi = hi; this.#lo = lo
  }

  digest(): string {
    const out = Buffer.alloc(8)
    out.writeInt32BE(~this.#hi, 0)
    out.writeInt32BE(~this.#lo, 4)
    return out.toString('hex')
  }
}

const DROPBOX_BLOCK = 4 * 1024 * 1024
/** Dropbox `content_hash`: SHA-256 over the concatenated SHA-256 digests of all 4 MiB blocks. */
class DropboxHash implements Hasher {
  readonly #blocks = createHash('sha256')
  #block: Hash | undefined
  #filled = 0

  update(data: Uint8Array): void {
    for (let rest = data; rest.length > 0;) {
      const take = rest.subarray(0, DROPBOX_BLOCK - this.#filled)
      this.#block ??= createHash('sha256')
      this.#block.update(take)
      this.#filled += take.length
      if (this.#filled === DROPBOX_BLOCK) this.#endBlock()
      rest = rest.subarray(take.length)
    }
  }

  digest(): string { this.#endBlock(); return this.#blocks.digest('hex') }

  #endBlock(): void {
    if (this.#block) this.#blocks.update(this.#block.digest())
    this.#block = undefined
    this.#filled = 0
  }
}

/**
 * quickXorHash of OneDrive and SharePoint: every byte is XORed into a 160 bit ring at a position that advances by
 * 11 bits per byte, and the length is XORed into the last 64 bits.
 */
class QuickXorHash implements Hasher {
  /** XOR of all bytes that share a ring position. Positions repeat every 160 bytes. */
  readonly #cells = new Uint8Array(160)
  #next = 0
  #length = 0

  update(data: Uint8Array): void {
    const cells = this.#cells
    let next = this.#next
    for (let i = 0; i < data.length; i++) {
      cells[next]! ^= data[i]!
      if (++next === 160) next = 0
    }
    this.#next = next
    this.#length += data.length
  }

  digest(): string {
    const out = Buffer.alloc(20)
    for (let i = 0; i < 160; i++) {
      const bit = (i * 11) % 160
      const shifted = this.#cells[i]! << (bit & 7)
      out[bit >> 3]! ^= shifted & 0xff
      out[((bit >> 3) + 1) % 20]! ^= shifted >> 8
    }
    const length = Buffer.alloc(8)
    length.writeBigUInt64LE(BigInt(this.#length))
    for (let i = 0; i < 8; i++) out[12 + i]! ^= length[i]!
    return out.toString('hex')
  }
}
