const EPOCH = 116444736000000000n

/** Epoch milliseconds to 100 ns intervals since 1601. Earlier times cannot be expressed, and 0 means none. */
export function toFileTime(ms: number): bigint {
  const time = BigInt(Math.round(ms)) * 10000n + EPOCH
  return time > 0n ? time : 1n
}

/** Undefined for the special values 0 and -1. */
export function fromFileTime(value: bigint): number | undefined {
  return value === 0n || value >= 0x7fffffffffffffffn ? undefined : Number((value - EPOCH) / 10000n)
}

export const utf16 = (text: string): Buffer => Buffer.from(text, 'utf16le')

/** Zero bytes needed to reach the next multiple of `to`. */
export const padding = (length: number, to = 8): number => -length & (to - 1)

/** Slice given by offset and length fields of a message; throws a RangeError when it lies outside. */
export function slice(packet: Buffer, offset: number, length: number): Buffer {
  if (offset + length > packet.length) throw new RangeError('Field exceeds the message')
  return packet.subarray(offset, offset + length)
}
