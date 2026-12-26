import { encodePath, encodeRfc3986 } from '../../core/util/paths.ts'
import type { DavHttp } from './dav.ts'

/** A path that spells out the WebDAV address shown in the web interface, e.g. `/cloud/remote.php/dav/files/alice/Photos`. */
export interface DavAddress {
  /** Folder of the installation: empty, or e.g. `/cloud`. */
  base: string
  /** Path below the user's files. */
  rest: string
}

export function parseDavAddress(path: string): DavAddress | undefined {
  const match = /^((?:\/[^/]+)*?)\/remote\.php(?:\/(?:webdav|dav(?:\/files(?:\/[^/]+)?)?))?(\/.*)?$/.exec(path)
  // What is left behind `/remote.php` or `/remote.php/dav` is another service, e.g. the address book.
  if (!match || (match[2] && !/\/remote\.php\/(?:webdav|dav\/files\/[^/]+)\//.test(path))) return undefined
  return { base: match[1]!, rest: match[2] || '/' }
}

export type Flavor = 'nextcloud' | 'owncloud' | 'ocis'

/** Body of `status.php`. */
export interface ServerStatus {
  installed?: boolean
  maintenance?: boolean
  version?: string
  versionstring?: string
  productname?: string
  product?: string
}

/** Usual folders of installations that do not own the web root. */
const FOLDERS = ['', '/nextcloud', '/owncloud', '/cloud']

/**
 * Finds the folder of the installation by its public `status.php`. A folder named in the bookmark is taken as is,
 * and an unknown server is assumed to live in the web root so that the login reports the actual problem.
 */
export async function findInstallation(http: DavHttp, known: string | undefined, signal?: AbortSignal): Promise<{ base: string; status?: ServerStatus }> {
  for (const base of known === undefined ? FOLDERS : [known]) {
    const response = await http.request({ url: encodePath(base) + '/status.php', headers: { accept: 'application/json' }, noAuth: true, allow: true, ...(signal && { signal }) })
    const status = parseStatus(response.ok ? await response.text() : (await response.discard(), ''))
    if (status) return { base, status }
  }
  return { base: known ?? '' }
}

function parseStatus(text: string): ServerStatus | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && ('versionstring' in value || 'installed' in value) ? value as ServerStatus : undefined
  } catch { return undefined }
}

/** Encoded URL paths of the DAV collections next to the files. */
export function davCollections(base: string, user: string) {
  const root = encodePath(base) + '/remote.php'
  const id = encodeRfc3986(user)
  return {
    uploads: `${root}/dav/uploads/${id}`,
    /** Nextcloud. */
    versions: `${root}/dav/versions/${id}`,
    trashbin: `${root}/dav/trashbin/${id}`,
    /** ownCloud. */
    meta: `${root}/dav/meta`,
    ownCloudTrash: `${root}/dav/trash-bin/${id}`,
  }
}
export type DavCollections = ReturnType<typeof davCollections>
