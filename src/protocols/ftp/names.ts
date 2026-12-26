import iconv from 'iconv-lite'
import { BackendError } from '../../core/errors.ts'

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
/** A single-byte character set, so that character and byte positions agree. */
const FALLBACK = 'windows-1252'
const MAX_REMEMBERED = 20_000
const SLASH = Buffer.from('/')

/** An encoded command argument together with its readable form. */
export interface Argument { text: string; bytes: Buffer }

/** A decoded line. `raw` is set when it was not valid UTF-8 and had to be guessed. */
export interface DecodedLine { text: string; raw?: Buffer }

/**
 * Converts between file names and the bytes on the wire. Names that are not valid UTF-8 are shown as Windows-1252;
 * their original bytes are kept in `raw`, by path, so that the files can still be addressed.
 */
export class NameCodec {
  readonly utf8: boolean
  readonly #charset: string
  readonly #raw: Map<string, Buffer>

  constructor(charset: string, raw: Map<string, Buffer>) {
    if (!iconv.encodingExists(charset)) throw new BackendError('invalid-argument', `Unknown character set ${charset}`)
    this.utf8 = /^utf-?8$/i.test(charset)
    this.#charset = charset
    this.#raw = raw
  }

  decode(bytes: Buffer): DecodedLine {
    if (!this.utf8) return { text: iconv.decode(bytes, this.#charset) }
    try {
      return { text: STRICT_UTF8.decode(bytes) }
    } catch {
      return { text: iconv.decode(bytes, FALLBACK), raw: bytes }
    }
  }

  encode(text: string): Buffer {
    if (!text.isWellFormed()) throw new BackendError('invalid-filename', `${text.toWellFormed()} contains characters that cannot be sent`)
    if (this.utf8) return Buffer.from(text)
    const bytes = iconv.encode(text, this.#charset)
    if (iconv.decode(bytes, this.#charset) !== text) throw new BackendError('invalid-filename', `${text} cannot be written in the character set ${this.#charset}`)
    return bytes
  }

  /** Keeps the original bytes of a listed name when its line had to be guessed. */
  remember(path: string, name: string, line: DecodedLine): void {
    // The file may have been renamed since the last listing.
    if (!line.raw) { this.#raw.delete(path); return }
    const at = line.text.lastIndexOf(name)
    if (at < 0) return
    const bytes = Buffer.from(line.raw.subarray(at, at + name.length))
    if (bytes.every(b => b < 128)) return
    if (this.#raw.size >= MAX_REMEMBERED) this.#raw.delete(this.#raw.keys().next().value!)
    this.#raw.set(path, bytes)
  }

  encodePath(path: string): Buffer {
    if (!this.#raw.size || path === '/') return this.encode(path)
    const parts: Buffer[] = []
    let at = ''
    for (const segment of path.split('/').slice(1)) {
      at += '/' + segment
      parts.push(SLASH, this.#raw.get(at) ?? this.encode(segment))
    }
    return Buffer.concat(parts)
  }
}
