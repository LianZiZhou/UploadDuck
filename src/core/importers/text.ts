import iconv from 'iconv-lite'
import { BackendError } from '../errors.ts'

/** `TextDecoder` of some Node versions decodes 0x80 to 0x9F of this code page as control characters. */
export function decodeAnsi(data: Uint8Array): string { return iconv.decode(Buffer.from(data), 'win1252') }

/** Decodes by byte order mark, then as UTF-8, and finally as Windows-1252, the usual code page of old Windows applications. */
export function decodeText(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data)
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data)
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { return decodeAnsi(data) }
}

/** `values` has lower-case keys; `get` is empty-string tolerant and removes surrounding quotes. */
export interface IniSection { name: string; values: Map<string, string>; get(key: string): string | undefined }

function createSection(name: string): IniSection {
  const values = new Map<string, string>()
  return { name, values, get: key => values.get(key.toLowerCase())?.replace(/^"(.*)"$/s, '$1') || undefined }
}

/** Sections in file order. Text without any section is rejected. */
export function parseIni(text: string): IniSection[] {
  const sections: IniSection[] = []
  let binary = false
  for (const raw of text.split(/\r?\n|\r/)) {
    const line = raw.trim()
    if (line.includes('\0')) binary = true
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) { sections.push(createSection(line.slice(1, -1))); continue }
    const i = line.indexOf('=')
    // Total Commander marks single UTF-8 values with a byte order mark.
    if (i > 0) sections.at(-1)?.values.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim().replace(/^\ufeff/, ''))
  }
  if (text.trim() !== '' && (binary || sections.length === 0)) throw new BackendError('interoperability', 'The file is not an INI file or it is encrypted')
  return sections
}

/** Decodes `%XX` escapes as UTF-8, or as Windows-1252 when the bytes are not UTF-8. Other characters stay as they are. */
export function percentDecode(text: string): string {
  if (!/%[0-9a-f]{2}/i.test(text)) return text
  const bytes: number[] = []
  for (let i = 0; i < text.length;) {
    const hex = /^%([0-9a-f]{2})/i.exec(text.slice(i, i + 3))
    if (hex) { bytes.push(parseInt(hex[1]!, 16)); i += 3; continue }
    const char = String.fromCodePoint(text.codePointAt(i)!)
    bytes.push(...Buffer.from(char))
    i += char.length
  }
  return decodeText(Uint8Array.from(bytes)).replace(/^\ufeff/, '')
}

/** Bytes of a hexadecimal string, or undefined for anything else. */
export function hexBytes(text: string): Buffer | undefined {
  return text.length > 0 && text.length % 2 === 0 && /^[0-9a-f]+$/i.test(text) ? Buffer.from(text, 'hex') : undefined
}

/** A wrongly decoded password contains control characters; better none than a wrong one. */
export function plausible(password: string | undefined): string | undefined {
  return password && !/[\x00-\x1f\x7f\ufffd]/.test(password) ? password : undefined
}
