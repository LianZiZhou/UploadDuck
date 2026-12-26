import { BackendError } from '../../core/errors.ts'
import { normalizePath } from '../../core/util/paths.ts'

/*
 * Remote-style paths of local files:
 *   C:\Users\me          <->  /C:/Users/me
 *   \\server\share\dir   <->  /server/share/dir
 *   /home/me             <->  /home/me
 * On Windows `/` is the list of drives and has no native counterpart.
 */

type Platform = NodeJS.Platform

const DRIVE = /^[a-z]:$/i
/** A colon would address an alternate data stream, a backslash another folder. */
const FORBIDDEN = /[<>:"|?*\\\x00-\x1f]/
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3])(?=\s*(\.|$))/i

function invalidName(name: string, path: string): BackendError {
  return new BackendError('invalid-filename', `The name ${JSON.stringify(name)} is not valid on this computer`, { path })
}

/** Converts a remote-style path. Rejects names that would address something else than a child of their folder. */
export function toNativePath(path: string, platform: Platform = process.platform): string {
  const names = path.split('/').filter(name => name !== '')
  const drive = platform === 'win32' && names[0] !== undefined && DRIVE.test(names[0])
  for (const name of drive ? names.slice(1) : names) {
    if (name === '.' || name === '..' || (platform === 'win32' ? FORBIDDEN.test(name) : name.includes('\0'))) throw invalidName(name, path)
  }
  if (platform !== 'win32') return '/' + names.join('/')
  if (drive) return names[0]!.toUpperCase() + '\\' + names.slice(1).join('\\')
  if (names.length === 0) throw new BackendError('unsupported', 'The list of drives cannot be changed', { path })
  if (names.length === 1) throw new BackendError('unsupported', `Enter a shared folder, for example \\\\${names[0]}\\share`, { path })
  return '\\\\' + names.join('\\') + (names.length === 2 ? '\\' : '')
}

/** Converts an absolute native path, including `\\?\` and forward slash forms. */
export function fromNativePath(path: string, platform: Platform = process.platform): string {
  if (platform !== 'win32') {
    if (!path.startsWith('/')) throw new BackendError('invalid-argument', 'The path is not absolute', { path })
    return normalizePath(path)
  }
  const plain = path.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:)/i, '')
  if (!/^([a-z]:(\\|$)|\\\\[^\\?.])/i.test(plain)) throw new BackendError('invalid-argument', 'The path is not absolute', { path })
  return normalizePath(plain.replaceAll('\\', '/')).replace(/^\/[a-z]:/, drive => drive.toUpperCase())
}

/** True for a drive or a shared folder (Windows only). */
export function isVolume(path: string, platform: Platform = process.platform): boolean {
  if (platform !== 'win32') return false
  const names = path.split('/').filter(name => name !== '')
  return DRIVE.test(names[0] ?? '') ? names.length === 1 : names.length === 2
}

/** Turns a name from a server into one that can be stored here; what is not allowed becomes `_`. */
export function toNativeName(name: string, platform: Platform = process.platform): string {
  if (name === '' || name === '.' || name === '..') return '_'.repeat(name.length || 1)
  if (platform !== 'win32') return name.replace(/[/\0]/g, '_')
  return name.replace(new RegExp(FORBIDDEN, 'g'), '_').replaceAll('/', '_').replace(/[. ]+$/, end => '_'.repeat(end.length)).replace(DEVICE, '$1_')
}

/** Rejects names that Windows programs could not open again. Existing files with such names remain accessible. */
export function assertCreatable(path: string, platform: Platform = process.platform): void {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (platform === 'win32' && toNativeName(name, platform) !== name) throw invalidName(name, path)
}
