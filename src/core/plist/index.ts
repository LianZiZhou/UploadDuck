import { parseBinaryPlist } from './binary.ts'
import { parseXmlPlist } from './xml.ts'
import { BackendError } from '../errors.ts'

/** Property list value. `UID` references of keyed archives read as `{ 'CF$UID': n }`. */
export type PlistValue = string | number | bigint | boolean | Date | Uint8Array | PlistValue[] | PlistDict
export interface PlistDict { [key: string]: PlistValue }
export { buildPlist } from './xml.ts'

/** Reads XML and binary (`bplist00`) property lists. Rejects malformed input with `invalid-argument`. */
export function parsePlist(data: Uint8Array | string): PlistValue {
  try {
    if (typeof data === 'string') return parseXmlPlist(data)
    return Buffer.from(data.buffer, data.byteOffset, Math.min(8, data.byteLength)).toString('latin1') === 'bplist00' ? parseBinaryPlist(data) : parseXmlPlist(decodeText(data))
  } catch (e) {
    if (e instanceof BackendError && e.code === 'invalid-argument') throw e
    throw new BackendError('invalid-argument', 'Invalid property list', { cause: e })
  }
}

export function isPlistDict(value: PlistValue | undefined): value is PlistDict {
  return typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof Uint8Array)
}

function decodeText(data: Uint8Array): string {
  const [a, b] = data
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(data)
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(data)
  const declared = /^\s*<\?xml[^>]*\bencoding=["']([\w.:-]+)["']/.exec(Buffer.from(data.subarray(0, 200)).toString('latin1'))?.[1]
  // A UTF-16 label in a file that is readable as single bytes is wrong.
  return new TextDecoder(declared && !/^utf-?16/i.test(declared) ? declared : 'utf-8').decode(data)
}
