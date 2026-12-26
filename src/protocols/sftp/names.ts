import iconv from 'iconv-lite'
import { BackendError } from '../../core/errors.ts'

export interface NameCodec {
  /** Rejects names that the character set cannot represent with `invalid-filename`. */
  encode(path: string): Buffer
  decode(name: Buffer): string
}

/** Longest character in bytes, for all supported character sets. */
const LONGEST = 4
const RAW = 0xef00
const isRaw = /[\uef80-\uefff]/

/**
 * To the server names are bytes; nothing guarantees that they are valid in the character set. The bytes that are not become
 * U+EF80 to U+EFFF, as in MirBSD. These private characters can be turned back, so that such files can be renamed and deleted,
 * and unlike lone surrogates they survive in URLs and files.
 */
export function createNameCodec(charset: string): NameCodec {
  if (!iconv.encodingExists(charset)) throw new BackendError('invalid-argument', `Unknown character set ${charset}`)
  /** Undefined unless exactly these bytes can be restored. */
  const exact = (bytes: Buffer): string | undefined => {
    const text = iconv.decode(bytes, charset, { stripBOM: false })
    return !isRaw.test(text) && iconv.encode(text, charset).equals(bytes) ? text : undefined
  }
  const decode = (name: Buffer): string => {
    const whole = exact(name)
    if (whole !== undefined) return whole
    let text = ''
    for (let i = 0; i < name.length;) {
      let length = 1
      let part = exact(name.subarray(i, i + 1))
      while (part === undefined && ++length <= Math.min(LONGEST, name.length - i)) part = exact(name.subarray(i, i + length))
      const byte = name[i]!
      text += part ?? String.fromCharCode(byte < 0x80 ? byte : RAW + byte)
      i += part === undefined ? 1 : length
    }
    return text
  }
  return {
    decode,
    encode(path) {
      const bytes = Buffer.concat(path.split(/([\uef80-\uefff]+)/).map((part, i) => i % 2 ? Buffer.from(part, 'utf16le').filter((_, n) => n % 2 === 0) : iconv.encode(part, charset)))
      if (path.includes('\0') || decode(bytes) !== path) throw new BackendError('invalid-filename', `The name cannot be represented in the character set ${charset}`, { path })
      return bytes
    },
  }
}
