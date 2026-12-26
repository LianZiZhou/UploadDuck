import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { createHasher } from '../../../src/core/util/checksum.ts'
import { combinedCrc32c } from '../../../src/protocols/googlestorage/crc.ts'

const crc = (data: Uint8Array) => { const h = createHasher('crc32c'); h.update(data); return h.digest() }
const part = (data: Uint8Array, number = 1) => ({ number, size: data.length, checksum: { algorithm: 'crc32c' as const, hash: crc(data) } })

it('calculates the checksum of a file from its parts', () => {
  // Check value of CRC-32C in the catalogue of parametrised CRC algorithms.
  expect(combinedCrc32c([part(Buffer.from('1234')), part(Buffer.from('56789'))])).toBe('e3069283')
  const data = randomBytes(300_000)
  for (const cuts of [[0], [1], [255, 256], [100_000, 100_001, 299_999]]) {
    const pieces = [0, ...cuts].map((start, i) => data.subarray(start, cuts[i]))
    expect(combinedCrc32c(pieces.map(part))).toBe(crc(data))
  }
  expect(combinedCrc32c([part(data), { number: 2, size: 1 }])).toBeUndefined()
})
