import type { Checksum, ItemAttributes, RemoteItem } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, makeItem } from '../../core/util/paths.ts'

/** File or folder as returned by the API; paths have no leading slash. https://developers.files.com/rest/files/files */
export interface FilesEntry {
  path: string
  type: 'file' | 'directory'
  size?: number | null
  created_at?: string | null
  /** Time of the last operation on the server. */
  mtime?: string | null
  /** Modification date set by the client. */
  provided_mtime?: string | null
  crc32?: string | null
  md5?: string | null
  sha1?: string | null
  sha256?: string | null
  mime_type?: string | null
  region?: string | null
  /** Any of `r`, `w`, `d`, `l`. */
  permissions?: string | null
  custom_metadata?: Record<string, string | null> | null
  download_uri?: string
}

const ALGORITHMS = ['md5', 'sha1', 'sha256', 'crc32'] as const
type FilesAlgorithm = (typeof ALGORITHMS)[number]
export const isSupported = (algorithm: string): algorithm is FilesAlgorithm => (ALGORITHMS as readonly string[]).includes(algorithm)

/** The server calculates checksums in the background, so all of them may be missing. */
export function checksumOf(entry: FilesEntry, algorithm?: FilesAlgorithm): Checksum | undefined {
  const found = algorithm ?? ALGORITHMS.find(a => entry[a])
  const hash = found && entry[found]
  return hash ? { algorithm: found, hash: hash.toLowerCase().padStart(found === 'crc32' ? 8 : 0, '0') } : undefined
}

/** Only proven by a checksum that both files have. */
export function sameContent(a: FilesEntry, b: FilesEntry): boolean {
  const known = ALGORITHMS.filter(algorithm => a[algorithm] && b[algorithm])
  return a.type === 'file' && b.type === 'file' && a.size === b.size && known.length > 0 && known.every(algorithm => a[algorithm] === b[algorithm])
}

export function metadataOf(entry: FilesEntry): Record<string, string> {
  return Object.fromEntries(Object.entries(entry.custom_metadata ?? {}).map(([key, value]) => [key, value ?? '']))
}

export function toItem(entry: FilesEntry): RemoteItem {
  const file = entry.type === 'file'
  const modified = entry.provided_mtime ?? entry.mtime
  const checksum = checksumOf(entry)
  const metadata = metadataOf(entry)
  const { permissions } = entry
  const attributes: ItemAttributes = {
    ...(file && typeof entry.size === 'number' && { size: entry.size }),
    ...(modified && { modified: Date.parse(modified) }),
    ...(entry.created_at && { created: Date.parse(entry.created_at) }),
    ...(checksum && { checksum }),
    ...(file && entry.mime_type && { contentType: entry.mime_type }),
    ...(entry.region && { region: entry.region }),
    ...(Object.keys(metadata).length && { metadata }),
    ...(permissions && { readable: /[rl]/.test(permissions), writable: permissions.includes('w') }),
  }
  return makeItem('/' + entry.path, file ? 'file' : 'directory', attributes)
}

/** Catches names that the server would change instead of refusing them: it reads a backslash as a slash. */
export function checkName(path: string, folder = false): void {
  const name = basename(path)
  if (!name.trim() || name === '.' || name === '..' || /[\\\0\u200b]/.test(name) || (folder && name !== name.trimEnd())) {
    throw new BackendError('invalid-filename', 'Files.com does not support names with backslashes or zero-width spaces, and folder names that end with a space.', { path })
  }
}
