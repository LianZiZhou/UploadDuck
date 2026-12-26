import { BackendError } from '../errors.ts'
import type { PlistValue } from './index.ts'

/** Seconds between 1970-01-01 and 2001-01-01, the epoch of property list dates. */
const EPOCH = 978_307_200
/** Nested shared references turn a few bytes into gigabytes. */
const MAX_VALUES = 1_000_000
const invalid = () => new BackendError('invalid-argument', 'Invalid binary property list')

/**
 * Layout: `bplist00`, objects, offset table, 32 byte trailer. Every object starts with a marker byte: type in the high
 * and size in the low nibble. Containers hold indexes into the offset table.
 */
export function parseBinaryPlist(bytes: Uint8Array): PlistValue {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (data.length < 40) throw invalid()
  const trailer = data.length - 32
  const offsetSize = data[trailer + 6]!
  const refSize = data[trailer + 7]!
  const count = Number(data.readBigUInt64BE(trailer + 8))
  const top = Number(data.readBigUInt64BE(trailer + 16))
  const table = Number(data.readBigUInt64BE(trailer + 24))
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 || table < 8 || table + count * offsetSize > trailer) throw invalid()

  const unsigned = (offset: number, size: number): number => {
    if (offset < 0 || offset + size > trailer) throw invalid()
    let value = 0
    for (let i = 0; i < size; i++) value = value * 256 + data[offset + i]!
    return value
  }
  // Containers may share objects, so results are cached; `undefined` marks one that is being read (a cycle).
  const cache = new Map<number, PlistValue | undefined>()
  /** Number of values in each object, counting shared ones every time. */
  const weights = new Map<number, number>()
  let total = 0

  const read = (index: number): PlistValue => {
    if (cache.has(index)) {
      const known = cache.get(index)
      if (known === undefined) throw invalid()
      total += weights.get(index)!
      if (total > MAX_VALUES) throw invalid()
      return known
    }
    if (index >= count) throw invalid()
    cache.set(index, undefined)
    const before = total++
    const value = readObject(unsigned(table + index * offsetSize, offsetSize))
    cache.set(index, value)
    weights.set(index, total - before)
    return value
  }

  const readObject = (offset: number): PlistValue => {
    const marker = unsigned(offset, 1)
    const type = marker >> 4
    let size = marker & 0x0f
    let start = offset + 1
    if (type === 0x0) {
      if (marker === 0x08) return false
      if (marker === 0x09) return true
      if (marker === 0x00) return ''
      throw invalid()
    }
    if (type === 0x1) return readInteger(start, 1 << size)
    if (type === 0x2) {
      if (start + (1 << size) > trailer) throw invalid()
      if (size === 2) return data.readFloatBE(start)
      if (size === 3) return data.readDoubleBE(start)
      throw invalid()
    }
    if (type === 0x3) {
      if (start + 8 > trailer) throw invalid()
      const date = new Date(Math.round((data.readDoubleBE(start) + EPOCH) * 1000))
      if (Number.isNaN(date.getTime())) throw invalid()
      return date
    }
    if (type === 0x8) return { 'CF$UID': unsigned(start, size + 1) }
    if (size === 0x0f) {
      const length = unsigned(start, 1)
      if (length >> 4 !== 0x1) throw invalid()
      const width = 1 << (length & 0x0f)
      size = unsigned(start + 1, width)
      start += 1 + width
    }
    const slice = (length: number) => { if (start + length > trailer) throw invalid(); return data.subarray(start, start + length) }
    switch (type) {
      case 0x4: return new Uint8Array(slice(size))
      case 0x5: return slice(size).toString('latin1')
      case 0x6: return new TextDecoder('utf-16be').decode(slice(size * 2))
      case 0x7: return slice(size).toString('utf8')
      case 0xa: case 0xb: case 0xc: {
        slice(size * refSize)
        return Array.from({ length: size }, (_, i) => read(unsigned(start + i * refSize, refSize)))
      }
      case 0xd: {
        slice(size * refSize * 2)
        return Object.fromEntries(Array.from({ length: size }, (_, i) => {
          const key = read(unsigned(start + i * refSize, refSize))
          if (typeof key !== 'string') throw invalid()
          return [key, read(unsigned(start + (size + i) * refSize, refSize))]
        }))
      }
      default: throw invalid()
    }
  }

  /** Up to 4 bytes are unsigned, longer integers are signed. */
  const readInteger = (offset: number, size: number): number | bigint => {
    if (size <= 4) return unsigned(offset, size)
    if (size > 16 || offset + size > trailer) throw invalid()
    const value = BigInt.asIntN(size * 8, BigInt('0x' + data.toString('hex', offset, offset + size)))
    return Number.isSafeInteger(Number(value)) ? Number(value) : value
  }

  return read(top)
}
