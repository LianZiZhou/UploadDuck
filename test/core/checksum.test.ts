import { createHash, randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import type { ChecksumAlgorithm } from '../../src/core/contracts/index.ts'
import { createHasher } from '../../src/core/util/checksum.ts'

const hash = (algorithm: ChecksumAlgorithm, ...chunks: Uint8Array[]) => { const h = createHasher(algorithm); for (const c of chunks) h.update(c); return h.digest() }
const text = (s: string) => Buffer.from(s, 'latin1')
const sha256 = (...d: Uint8Array[]) => createHash('sha256').update(Buffer.concat(d)).digest()

it.each<[ChecksumAlgorithm, string, string]>([
  // Check values of the CRC catalogue, RFC 1321, FIPS 180-4
  ['crc32', '123456789', 'cbf43926'],
  ['crc32c', '123456789', 'e3069283'],
  ['crc64nvme', '123456789', 'ae8b14860a799888'],
  ['adler32', 'Wikipedia', '11e60398'],
  ['adler32', '', '00000001'],
  ['crc32c', '', '00000000'],
  ['crc64nvme', '', '0000000000000000'],
  ['md5', 'abc', '900150983cd24fb0d6963f7d28e17f72'],
  ['sha1', 'abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
  ['sha256', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
])('%s of "%s"', (algorithm, input, expected) => { expect(hash(algorithm, text(input))).toBe(expected) })

it('crc32c matches RFC 3720 B.4', () => {
  expect(hash('crc32c', Buffer.alloc(32))).toBe('8a9136aa')
  expect(hash('crc32c', Buffer.alloc(32, 0xff))).toBe('62a8ab43')
  expect(hash('crc32c', Buffer.from(Array.from({ length: 32 }, (_, i) => i)))).toBe('46dd794e')
})
it('quickxor follows the published bit layout', () => {
  // Straightforward 160 bit reference: rotate each byte by 11 bits per position, then add the length on top.
  const reference = (data: Uint8Array) => {
    const mask = (1n << 160n) - 1n
    let v = 0n
    data.forEach((b, i) => { const s = BigInt((i * 11) % 160); const x = BigInt(b) << s; v ^= (x & mask) | (x >> 160n) })
    v ^= BigInt(data.length) << 96n
    return Buffer.from(v.toString(16).padStart(40, '0'), 'hex').reverse().toString('hex')
  }
  for (const n of [0, 1, 2, 14, 15, 159, 160, 161, 1000]) { const d = randomBytes(n); expect(hash('quickxor', d)).toBe(reference(d)) }
})
it('dropbox hashes blocks of 4 MiB', () => {
  const block = 4 * 1024 * 1024
  const d = randomBytes(2 * block + 5)
  expect(hash('dropbox', d)).toBe(sha256(sha256(d.subarray(0, block)), sha256(d.subarray(block, 2 * block)), sha256(d.subarray(2 * block))).toString('hex'))
  expect(hash('dropbox', d.subarray(0, block))).toBe(sha256(sha256(d.subarray(0, block))).toString('hex'))
  expect(hash('dropbox')).toBe(sha256().toString('hex'))
})
it('does not depend on how the data is split', () => {
  const d = randomBytes(5 * 1024 * 1024 + 3)
  for (const a of ['md5', 'sha1', 'sha256', 'sha384', 'sha512', 'crc32', 'crc32c', 'crc64nvme', 'dropbox', 'quickxor', 'adler32'] as const) {
    expect(hash(a, d.subarray(0, 1), d.subarray(1, 14), d.subarray(14, 14), d.subarray(14, 4_200_001), d.subarray(4_200_001))).toBe(hash(a, d))
  }
})
