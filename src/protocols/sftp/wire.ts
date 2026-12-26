import { BackendError } from '../../core/errors.ts'

/** Binary encoding shared by the SSH, agent, key file and SFTP formats (RFC 4251, section 5). */
export class WireReader {
  readonly #data: Buffer
  #position = 0
  constructor(data: Buffer) { this.#data = data }

  get remaining(): number { return this.#data.length - this.#position }
  bytes(length: number): Buffer {
    if (length > this.remaining) throw new BackendError('interoperability', 'Truncated SSH data')
    return this.#data.subarray(this.#position, this.#position += length)
  }
  uint8(): number { return this.bytes(1).readUInt8() }
  uint32(): number { return this.bytes(4).readUInt32BE() }
  uint64(): number { return Number(this.bytes(8).readBigUInt64BE()) }
  string(): Buffer { return this.bytes(this.uint32()) }
  text(): string { return this.string().toString() }
  rest(): Buffer { return this.bytes(this.remaining) }
}

/** Text from a server without control characters, which could imitate other output of a terminal or log. */
export const printable = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '')

export const uint8 = (value: number): Buffer => Buffer.of(value)
export function uint32(value: number): Buffer {
  const b = Buffer.allocUnsafe(4)
  b.writeUInt32BE(value)
  return b
}
export function uint64(value: number): Buffer {
  const b = Buffer.allocUnsafe(8)
  b.writeBigUInt64BE(BigInt(value))
  return b
}
export function string(value: string | Uint8Array): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value) : value
  return Buffer.concat([uint32(data.length), data])
}
/** Unsigned big-endian integer as `mpint`. */
export function mpint(value: Uint8Array): Buffer {
  const digits = trimZeros(value)
  return string(digits.length && digits[0]! & 0x80 ? Buffer.concat([uint8(0), digits]) : digits)
}
export function trimZeros(value: Uint8Array): Uint8Array {
  let start = 0
  while (start < value.length && value[start] === 0) start++
  return value.subarray(start)
}
