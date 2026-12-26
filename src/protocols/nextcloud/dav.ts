import type { Checksum, OpOptions, PathRef, RemoteItem, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { refOf } from '../../core/util/paths.ts'
import { collectMultistatus, propfindBody } from '../webdav/multistatus.ts'
import type { DavResource, PropertyName } from '../webdav/multistatus.ts'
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
  stat(ref: PathRef, options?: OpOptions): Promise<RemoteItem>
}

/** Resources of a small collection. `url` is absolute or an encoded path. */
export async function propfind(http: DavHttp, url: string, depth: 0 | 1, names: PropertyName[], signal?: AbortSignal): Promise<DavResource[]> {
  const response = await http.request({
    method: 'PROPFIND', url, headers: { depth, 'content-type': 'application/xml; charset=utf-8' }, body: propfindBody(names), ...(signal && { signal }),
  })
  return collectMultistatus(response, signal)
}

/** Request headers that carry the attributes of an upload. Only Nextcloud stores a creation date. */
export function attributeHeaders(options: Pick<WriteOptions, 'modified' | 'created' | 'checksum'>, dav: Pick<DavFiles, 'flavor' | 'checksums'>): Record<string, string> {
  const checksum = checksumHeader(options.checksum, dav.checksums)
  return {
    ...(options.modified !== undefined && { 'x-oc-mtime': unixTime(options.modified) }),
    ...(options.created !== undefined && dav.flavor === 'nextcloud' && { 'x-oc-ctime': unixTime(options.created) }),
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
