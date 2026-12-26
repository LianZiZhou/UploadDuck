import { BackendError } from '../../core/errors.ts'
import { extname } from '../../core/util/paths.ts'

/** Look-alikes for characters that OneDrive and SharePoint refuse in names. */
const SUBSTITUTES: Record<string, string> = { '"': '\uFF02', '*': '\uFF0A', ':': '\uFF1A', '<': '\uFF1C', '>': '\uFF1E', '?': '\uFF1F', '\\': '\uFF3C', '|': '\uFF5C' }
const RESERVED = /^(\.lock|con|prn|aux|nul|com[0-9]|lpt[0-9]|desktop\.ini)$/i

/**
 * Forbidden characters become full-width look-alikes. They are not mapped back: full-width punctuation is common in
 * genuine East Asian names, and items are addressed by id once they are listed.
 */
export function mapName(name: string): string {
  return name
    .replace(/["*:<>?\\|]/g, c => SUBSTITUTES[c]!)
    .replace(/[\u0000-\u001F]/g, c => String.fromCharCode(0x2400 + c.charCodeAt(0)))
    .replace(/^ +| +$/g, s => '\u2420'.repeat(s.length))
    .replace(/\.$/, '\uFF0E')
}

/** Name for a new item. Rejects names that the service reserves. */
export function toServerName(name: string): string {
  const mapped = mapName(name)
  if (RESERVED.test(mapped) || mapped.startsWith('~$') || /_vti_/i.test(mapped)) {
    throw new BackendError('invalid-filename', `The name ${name} is reserved by OneDrive and SharePoint`)
  }
  return mapped
}

/** Titles of groups and sites may contain slashes, which cannot be part of a path segment. */
export function toSegment(title: string): string { return title.replaceAll('/', '\u2215') }

/**
 * Assigns one path segment to every entry. Names are compared without case. All entries of a clash get their hint
 * appended, so that a name does not depend on the order of the server's reply.
 */
export function uniqueSegments<T>(entries: T[], name: (entry: T) => string, hint: (entry: T) => string, isFile: (entry: T) => boolean = () => false): Map<string, T> {
  const counts = new Map<string, number>()
  const key = (entry: T) => toSegment(name(entry)).toLowerCase()
  for (const entry of entries) counts.set(key(entry), (counts.get(key(entry)) ?? 0) + 1)
  const out = new Map<string, T>()
  for (const entry of entries) {
    const segment = toSegment(name(entry))
    if (counts.get(key(entry)) === 1) { out.set(segment, entry); continue }
    // `report.docx` becomes `report (hint).docx`.
    const extension = isFile(entry) ? extname(segment) : ''
    const stem = extension ? segment.slice(0, -extension.length - 1) : segment
    const unique = `${stem} (${toSegment(hint(entry))})`
    const numbered = (n: number) => `${unique}${n > 1 ? ` ${n}` : ''}${extension && '.' + extension}`
    let n = 1
    while (out.has(numbered(n))) n++
    out.set(numbered(n), entry)
  }
  return out
}
