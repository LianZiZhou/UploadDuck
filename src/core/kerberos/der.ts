import { BackendError } from '../errors.ts'

/** Strict DER for messages of KDCs and servers, which are not trusted: every length is checked against the enclosing element. */
export function invalid(what: string): BackendError { return new BackendError('interoperability', `Invalid Kerberos message: ${what}`) }

export const Tag = { INTEGER: 0x02, BIT_STRING: 0x03, OCTET_STRING: 0x04, OID: 0x06, ENUMERATED: 0x0a, TIME: 0x18, STRING: 0x1b, SEQUENCE: 0x30 } as const
export const application = (n: number): number => 0x60 | n
export const context = (n: number): number => 0xa0 | n

/** Reads consecutive elements. */
export class DerReader {
  readonly #data: Buffer
  #at = 0
  constructor(data: Buffer) { this.#data = data }

  get done(): boolean { return this.#at === this.#data.length }
  /** Tag of the next element. */
  get tag(): number | undefined { return this.#data[this.#at] }

  /** Content of the next element, which must have this tag. */
  read(tag: number): Buffer {
    const data = this.#data
    if (this.tag !== tag) throw invalid(`expected the tag 0x${tag.toString(16)}`)
    let at = this.#at + 1
    let length = data[at++] ?? 0x80
    if (length >= 0x80) {
      const size = length & 0x7f
      // Neither indefinite lengths nor more than any message may have.
      if (size === 0 || size > 4 || at + size > data.length) throw invalid('bad length')
      length = data.readUIntBE(at, size)
      if (length < 0x80 || length < 2 ** (8 * (size - 1))) throw invalid('length is not minimal')
      at += size
    }
    if (length > data.length - at) throw invalid('truncated')
    this.#at = at + length
    return data.subarray(at, this.#at)
  }
  optional(tag: number): Buffer | undefined { return this.tag === tag ? this.read(tag) : undefined }
  /** The next element with its tag and length. */
  raw(tag: number): Buffer {
    const from = this.#at
    this.read(tag)
    return this.#data.subarray(from, this.#at)
  }
  end(): void { if (!this.done) throw invalid('unexpected data') }
}

/** Content of the only element in `data`. */
export function only(data: Buffer, tag: number): Buffer {
  const reader = new DerReader(data)
  const value = reader.read(tag)
  reader.end()
  return value
}
/** Reads the fields of a SEQUENCE, the only element in `data`. All of them have to be known. */
export function sequence<T>(data: Buffer, read: (fields: DerReader) => T): T {
  const reader = new DerReader(only(data, Tag.SEQUENCE))
  const value = read(reader)
  reader.end()
  return value
}
export function sequenceOf<T>(data: Buffer, read: (elements: DerReader) => T): T[] {
  return sequence(data, elements => {
    const list: T[] = []
    while (!elements.done) list.push(read(elements))
    return list
  })
}

/** Int32, UInt32 and Microseconds of RFC 4120. */
export function readInteger(data: Buffer): number {
  const value = only(data, Tag.INTEGER)
  if (value.length < 1 || value.length > 5) throw invalid('integer out of range')
  if (value.length > 1 && (value[0] === 0 && value[1]! < 0x80 || value[0] === 0xff && value[1]! >= 0x80)) throw invalid('integer is not minimal')
  const n = value.readIntBE(0, value.length)
  if (n < -0x80000000 || n > 0xffffffff) throw invalid('integer out of range')
  return n
}
export const readOctets = (data: Buffer): Buffer => only(data, Tag.OCTET_STRING)
export const readString = (data: Buffer): string => only(data, Tag.STRING).toString('utf8')
/** Seconds since 1970. */
export function readTime(data: Buffer): number {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(only(data, Tag.TIME).toString('latin1'))
  const time = m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : NaN
  if (Number.isNaN(time)) throw invalid('bad time')
  return time / 1000
}
/** KerberosFlags: the first 32 bits. */
export function readFlags(data: Buffer): number {
  const value = only(data, Tag.BIT_STRING)
  if (value.length < 5 || value[0]! > 7) throw invalid('bad flags')
  return value.readUInt32BE(1)
}

// ---- encoding
export function tlv(tag: number, ...content: Uint8Array[]): Buffer {
  const value = Buffer.concat(content)
  const size: number[] = []
  if (value.length < 0x80) size.push(value.length)
  else {
    for (let n = value.length; n > 0; n = Math.floor(n / 256)) size.unshift(n & 255)
    size.unshift(0x80 | size.length)
  }
  return Buffer.concat([Buffer.from([tag, ...size]), value])
}
/** SEQUENCE of explicitly tagged fields; undefined ones are omitted. */
export function fields(values: Record<number, Buffer | undefined>): Buffer {
  return tlv(Tag.SEQUENCE, ...Object.entries(values).flatMap(([n, v]) => v ? [tlv(context(Number(n)), v)] : []))
}
export function integer(n: number): Buffer {
  const bytes = Buffer.alloc(6)
  bytes.writeIntBE(n, 0, 6)
  let from = 0
  while (from < 5 && (bytes[from] === 0 && bytes[from + 1]! < 0x80 || bytes[from] === 0xff && bytes[from + 1]! >= 0x80)) from++
  return tlv(Tag.INTEGER, bytes.subarray(from))
}
export const octets = (data: Uint8Array): Buffer => tlv(Tag.OCTET_STRING, data)
export const generalString = (text: string): Buffer => tlv(Tag.STRING, Buffer.from(text, 'utf8'))
export const generalizedTime = (seconds: number): Buffer => tlv(Tag.TIME, Buffer.from(new Date(seconds * 1000).toISOString().replace(/[-:T]|\.\d+/g, ''), 'latin1'))
export function flags(bits: number): Buffer {
  const value = Buffer.alloc(5)
  value.writeUInt32BE(bits >>> 0, 1)
  return tlv(Tag.BIT_STRING, value)
}
