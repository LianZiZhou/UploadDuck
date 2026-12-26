import type { UploadedPart } from '../../core/contracts/index.ts'

/** Castagnoli polynomial. Bits are reversed: the highest one is the coefficient of x^0. */
const POLYNOMIAL = 0x82f63b78

function multiply(a: number, b: number): number {
  let product = 0
  for (let bit = 0x80000000; bit; bit >>>= 1) {
    if (a & bit) product ^= b
    b = b & 1 ? (b >>> 1) ^ POLYNOMIAL : b >>> 1
  }
  return product >>> 0
}

/** x^(8 * bytes): what appending so many bytes does to a checksum. */
function shift(bytes: number): number {
  let result = 0x80000000
  for (let n = bytes * 8, power = 0x40000000; n > 0; n = Math.floor(n / 2), power = multiply(power, power)) if (n % 2) result = multiply(power, result)
  return result
}

/** CRC-32C (hex) of a file from those of its parts, in order; undefined unless all are known. */
export function combinedCrc32c(parts: UploadedPart[]): string | undefined {
  let crc = 0
  for (const { size, checksum } of parts) {
    if (checksum?.algorithm !== 'crc32c') return undefined
    crc = (multiply(shift(size), crc) ^ parseInt(checksum.hash, 16)) >>> 0
  }
  return crc.toString(16).padStart(8, '0')
}
