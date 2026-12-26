import { extname } from '../util/paths.ts'

const LIMIT = 255
/** End of the names of unfinished files. */
export const PARTIAL = '.duckpart'

/** A name that the local file system accepts and that stays inside its folder. The extension survives. */
export function sanitizeLocalName(name: string, platform: NodeJS.Platform = process.platform): string {
  // The Finder shows a colon as a slash.
  let clean = name.replaceAll('/', platform === 'darwin' ? ':' : '_').replaceAll('\0', '_')
  if (platform === 'win32') {
    clean = clean.replace(/[<>:"\\|?*\u0001-\u001f]/g, '_').replace(/[. ]+$/, m => '_'.repeat(m.length))
    if (/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/i.test(clean)) clean = '_' + clean
  }
  if (clean === '' || clean === '.' || clean === '..') clean = '_'.repeat(clean.length || 1)
  return shorten(clean, LIMIT, platform)
}

/** Linux limits names to 255 bytes, Windows and macOS to 255 UTF-16 units. */
function shorten(name: string, limit: number, platform: NodeJS.Platform): string {
  const length = (s: string) => platform === 'win32' || platform === 'darwin' ? s.length : Buffer.byteLength(s)
  if (length(name) <= limit) return name
  const extension = extname(name)
  const suffix = extension && length(extension) <= 20 ? '.' + extension : ''
  let end = '', used = length(suffix)
  for (const character of name.slice(0, name.length - suffix.length)) {
    if ((used += length(character)) > limit) break
    end += character
  }
  return end + suffix
}

function split(name: string): [string, string] {
  const extension = extname(name)
  return extension ? [name.slice(0, -extension.length - 1), '.' + extension] : [name, '']
}

/** `report.pdf` -> `report (2026-12-26 07-28-23).pdf` with the format `{0} ({1}){2}`. */
export function renamed(name: string, format: string, stamp: number, attempt = 1): string {
  const [base, suffix] = split(name)
  const d = new Date(stamp)
  const two = (n: number) => String(n).padStart(2, '0')
  const time = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`
  return fill(format.includes('{1}') ? format : '{0} ({1}){2}', base, attempt > 1 ? `${time} ${attempt}` : time, suffix)
}

/** `photo.jpg` -> `photo (2).jpg` */
export function numbered(name: string, attempt: number): string {
  const [base, suffix] = split(name)
  return fill('{0} ({1}){2}', base, String(attempt), suffix)
}

export function temporaryName(name: string, format: string, id: string): string {
  return fill(format.includes('{1}') ? format : '{0}-{1}', name, id).replaceAll('/', '_')
}

/** Shortens the first value, so that a name that is almost too long gets no longer than file systems allow. */
function fill(format: string, ...[first, ...rest]: [string, ...string[]]): string {
  // Java's MessageFormat, which the original option uses, quotes literal text with apostrophes.
  const insert = (value: string) => format.replace(/^'(.*)'$/, '$1').replace(/\{(\d)\}/g, (m, i: string) => [value, ...rest][Number(i)] ?? m)
  const room = LIMIT - Buffer.byteLength(insert(''))
  if (Buffer.byteLength(first) <= room) return insert(first)
  let short = '', used = 0
  for (const character of first) {
    if ((used += Buffer.byteLength(character)) > room) break
    short += character
  }
  return insert(short)
}
