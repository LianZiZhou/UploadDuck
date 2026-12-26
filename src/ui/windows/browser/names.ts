import type { RemoteItem } from '../../../core/contracts/index.ts'
import { extname, isFolder } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'

/** Message for a name that no server accepts, or undefined. Protocol specific rules are checked by the engine. */
export function nameProblem(name: string): string | undefined {
  if (!name.trim()) return t('Enter a name.')
  if (name.includes('/')) return t('A name cannot contain the character {0}.', '/')
  if (name === '.' || name === '..') return t('This name is reserved.')
  if (name.includes('\0')) return t('This name is not valid.')
  return undefined
}

export function splitName(item: Pick<RemoteItem, 'name' | 'type'> & { path: string }): { base: string; extension: string } {
  const ext = isFolder(item) ? '' : extname(item.name)
  return ext ? { base: item.name.slice(0, -ext.length - 1), extension: '.' + ext } : { base: item.name, extension: '' }
}

/** `browser.duplicate.format`: {0} base name, {1} time stamp of the file, {2} extension with the dot. */
export function duplicateName(item: RemoteItem, format: string, exists: (name: string) => boolean = () => false): string {
  const { base, extension } = splitName(item)
  const name = format.replace(/\{([012])\}/g, (_, i: string) => [base, stamp(item.attributes.modified ?? Date.now()), extension][Number(i)]!)
  if (!exists(name)) return name
  const copy = splitName({ ...item, name, path: '/' + name })
  for (let n = 2; ; n++) { const next = `${copy.base} ${n}${copy.extension}`; if (!exists(next)) return next }
}
/** No colons or slashes: the copy may be downloaded to Windows. */
function stamp(time: number): string {
  const d = new Date(time), p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`
}

// ---- local paths; the UI has no access to node:path
export type Platform = 'win32' | 'darwin' | 'linux'
/** Only Windows separates folders with a backslash; elsewhere it can be part of a name. */
export function localBasename(path: string, platform: Platform): string { return (platform === 'win32' ? path.replace(/[\\/]+$/, '').split(/[\\/]/) : path.replace(/\/+$/, '').split('/')).pop() || path }
export function localJoin(folder: string, name: string, platform: Platform): string {
  const separator = platform === 'win32' ? '\\' : '/'
  return folder.replace(platform === 'win32' ? /[\\/]+$/ : /\/+$/, '') + separator + localName(name, platform)
}
/** Remote names may contain characters that Windows does not allow. */
export function localName(name: string, platform: Platform): string {
  if (platform !== 'win32') return name.replace(/\//g, '_')
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, m => '_'.repeat(m.length))
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe) ? '_' + safe : safe
}
