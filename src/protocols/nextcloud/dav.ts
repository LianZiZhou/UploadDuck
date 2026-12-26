import type { Checksum, OpOptions, PathRef, RemoteItem, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { refOf } from '../../core/util/paths.ts'
import { collect, propfindBody, readMultistatus } from '../webdav/multistatus.ts'
import type { DavResource, PropertyName } from '../webdav/multistatus.ts'
import { isStorableTime } from '../webdav/properties.ts'
import type { DavUpload } from '../webdav/session.ts'
import { checksumHeader, unixTime } from './properties.ts'
import type { Flavor } from './endpoint.ts'

/** Requests with the login of the session. URLs are absolute or encoded paths on the server. */
export interface DavHttp {
  request(request: HttpRequest): Promise<HttpResponse>
  /** Discards the content of the answer. */
  send(request: HttpRequest): Promise<HttpResponse>
}

/** What uploads, versions and the trash need from the session. */
export interface DavFiles extends DavHttp {
  upload(upload: DavUpload): Promise<HttpResponse>
  /** `https://host:port` of the server. */
  readonly origin: string
  readonly flavor: Flavor
  /** Algorithms the server accepts; undefined when it does not tell. */
  readonly checksums: string[] | undefined
  /** Address of an item. Folders end with a slash. */
  urlFor(ref: PathRef): URL
  /** Token of the lock this session holds on a file. */
  heldLock(file: PathRef): string | undefined
  stat(ref: PathRef, options?: OpOptions): Promise<RemoteItem>
}

/** Resources of a collection. `url` is absolute or an encoded path. */
export async function* streamPropfind(http: DavHttp, url: string, depth: 0 | 1, names: PropertyName[], signal?: AbortSignal): AsyncGenerator<DavResource[]> {
  yield* readMultistatus(await http.request({
    method: 'PROPFIND', url, headers: { depth, 'content-type': 'application/xml; charset=utf-8' }, body: propfindBody(names), ...(signal && { signal }),
  }), signal)
}
/** The same for a collection that is known to be small. */
export async function propfind(...request: Parameters<typeof streamPropfind>): Promise<DavResource[]> { return collect(streamPropfind(...request)) }

/** Request headers that carry the attributes of an upload. Only Nextcloud stores a creation date. */
export function attributeHeaders(options: Pick<WriteOptions, 'modified' | 'created' | 'checksum'>, dav: Pick<DavFiles, 'flavor' | 'checksums'>): Record<string, string> {
  const checksum = checksumHeader(options.checksum, dav.checksums)
  return {
    ...(options.modified !== undefined && isStorableTime(options.modified) && { 'x-oc-mtime': unixTime(options.modified) }),
    ...(options.created !== undefined && isStorableTime(options.created) && dav.flavor === 'nextcloud' && { 'x-oc-ctime': unixTime(options.created) }),
    ...(checksum && { 'oc-checksum': checksum }),
  }
}

/** Nextcloud only stores `OC-Checksum`, but returns the hash of what it received when asked to. */
export function hashRequest(checksum: Checksum | undefined, flavor: Flavor): Record<string, string> {
  return checksum && flavor === 'nextcloud' && ['md5', 'sha1', 'sha256'].includes(checksum.algorithm) ? { 'x-hash': checksum.algorithm } : {}
}

export function verifyHash(response: HttpResponse, checksum: Checksum | undefined, file: PathRef): void {
  const actual = checksum && response.header(`x-hash-${checksum.algorithm}`)
  if (actual && actual.toLowerCase() !== checksum.hash) throw new BackendError('checksum-mismatch', 'The server received different data than was sent', { path: file.path })
}

/** Reads back a finished upload. Infinite Scale hides some properties until its postprocessing is done. */
export async function uploaded(dav: DavFiles, file: PathRef, known: { size: number; modified?: number }, options: OpOptions = {}): Promise<WriteResult> {
  const item = await dav.stat({ path: file.path, type: 'file' }, options)
  return { ref: refOf(item), attributes: { ...known, ...item.attributes } }
}

/** ETag of a file before it is replaced, to recognise the new content later; empty when there is no file. */
export async function etagOf(dav: DavFiles, file: PathRef, options: OpOptions): Promise<string> {
  try { return (await dav.stat({ path: file.path, type: 'file' }, options)).attributes.etag ?? '' } catch (e) {
    if (toBackendError(e).code === 'not-found') return ''
    throw e
  }
}

/**
 * Whether `file` holds the content of an upload that got no answer. `before` is the ETag of the previous content, empty when
 * whatever is there must be new. Without it only the date proves that this is not an older file of the same size.
 */
export async function isReplaced(dav: DavFiles, file: PathRef, known: { size: number; modified?: number; checksum?: string }, before: string | undefined, options: OpOptions): Promise<boolean> {
  try {
    const { size, etag, modified, checksum } = (await dav.stat({ path: file.path, type: 'file' }, options)).attributes
    const [algorithm, hash] = known.checksum?.split(':') ?? []
    if (size !== known.size || (checksum && checksum.algorithm === algorithm && checksum.hash !== hash)) return false
    const sameTime = known.modified !== undefined && isStorableTime(known.modified) && modified !== undefined && unixTime(modified) === unixTime(known.modified)
    if (before === undefined || etag === undefined) return sameTime
    return etag !== before && (sameTime || known.modified === undefined || !isStorableTime(known.modified))
  } catch (e) {
    if (toBackendError(e).code === 'not-found') return false
    throw e
  }
}
