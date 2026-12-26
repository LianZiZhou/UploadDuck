import type { CopyFeature, EncryptionSetting, MoveFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { childrenOf, child, textOf } from '../../core/net/xml.ts'
import { mapLimit } from '../../core/util/async.ts'
import { encodePath, isDescendant, isFolder, keyOf } from '../../core/util/paths.ts'
import { getAcl } from './acl.ts'
import { unquote } from './checksum.ts'
import { hasCode } from './errors.ts'
import { head, MAX_PUT_SIZE, rejectPending, stat } from './files.ts'
import { grantHeaders, isDefaultAcl } from './grants.ts'
import { listPages, prefixExists } from './listing.ts'
import { abortUpload, completeUpload, startUpload } from './multipart.ts'
import { encryptionFrom, encryptionHeaders, LONG_TIMEOUT, metadataFrom, metadataHeaders, objectOf, storageClassHeaders, versionQuery } from './objects.ts'
import type { ObjectId } from './objects.ts'
import { deleteKeys } from './remove.ts'
import type { S3Session } from './session.ts'

/** What a copy changes; everything else is taken over from the source. */
export interface CopyChanges { metadata?: Record<string, string>; storageClass?: string; encryption?: EncryptionSetting }

const PARALLEL = 8
const LOCK_HEADERS = ['x-amz-object-lock-mode', 'x-amz-object-lock-retain-until-date', 'x-amz-object-lock-legal-hold']
const MIB = 1024 * 1024

/** Copies one object on the server, keeping metadata, tags, ACL, storage class and encryption. */
export async function copyObject(s: S3Session, from: ObjectId, to: ObjectId, options: { version?: PathRef; changes?: CopyChanges; signal?: AbortSignal } = {}): Promise<void> {
  const { version, changes = {}, signal } = options
  const abort = signal && { signal }
  const source = await head(s, from, { ...(version && { version }), ...abort })
  const versionId = version?.versionId
  const copySource = encodePath(`${from.bucket}/${from.key}`) + (versionId === undefined ? '' : `?versionId=${encodeURIComponent(versionId)}`)
  const metadata = metadataHeaders(changes.metadata ?? metadataFrom(source))
  const fixed: Record<string, string> = {
    ...storageClassHeaders(changes.storageClass ?? source.header('x-amz-storage-class')),
    ...encryptionHeaders(changes.encryption ?? await transferableEncryption(s, source, from, to, signal)),
  }
  // A rewritten object is a new version, which has to be as protected as the old one.
  if (from.bucket === to.bucket && from.key === to.key && !version) for (const name of LOCK_HEADERS) { const value = source.header(name); if (value) fixed[name] = value }
  const grants = await grantsOf(s, from, version, signal)
  const size = Number(source.header('content-length') ?? 0)
  const run = async (acl: Record<string, string>): Promise<void> => {
    if (size > s.options.getNumber('s3.copy.multipart.threshold', MAX_PUT_SIZE)) return copyParts(s, copySource, from, to, size, { ...metadata, ...fixed, ...acl }, source, version, signal)
    // The redirect location is not part of the metadata that S3 copies itself.
    const replace = changes.metadata !== undefined || metadata['x-amz-website-redirect-location'] !== undefined
    const headers = { 'x-amz-copy-source': copySource, 'x-amz-metadata-directive': replace ? 'REPLACE' : 'COPY', ...(replace && metadata), ...fixed, ...acl }
    await s.xml({ method: 'PUT', ...to, headers, timeout: LONG_TIMEOUT, ...abort })
  }
  try { await run(grants) } catch (e) {
    // The target bucket has ACLs disabled, or the store has none.
    if (!Object.keys(grants).length || !hasCode(e, 'AccessControlListNotSupported', 'NotImplemented')) throw e
    await run({})
  }
}

/** Keys of KMS belong to one region. */
async function transferableEncryption(s: S3Session, source: HttpResponse, from: ObjectId, to: ObjectId, signal?: AbortSignal): Promise<EncryptionSetting | undefined> {
  const encryption = encryptionFrom(source)
  if (!encryption?.key || from.bucket === to.bucket) return encryption
  return await s.bucketRegion(from.bucket, signal) === await s.bucketRegion(to.bucket, signal) ? encryption : undefined
}

async function grantsOf(s: S3Session, from: ObjectId, version: PathRef | undefined, signal?: AbortSignal): Promise<Record<string, string>> {
  if (await s.aclsDisabled(from.bucket, signal)) return {}
  try {
    const acl = await getAcl(s, from.bucket, from.key, version, signal)
    return isDefaultAcl(acl) ? {} : grantHeaders(acl)
  } catch (e) {
    if (signal?.aborted) throw e
    s.context.log.debug('ACL of the source is unknown', { reason: String(e) })
    return {}
  }
}

async function tagsOf(s: S3Session, from: ObjectId, version: PathRef | undefined, signal?: AbortSignal): Promise<Record<string, string>> {
  try {
    const root = await s.xml({ ...from, query: { tagging: '', ...(version && versionQuery(version)) }, ...(signal && { signal }) })
    const tags = childrenOf(child(root, 'TagSet'), 'Tag').map(t => `${encodeURIComponent(textOf(t, 'Key') ?? '')}=${encodeURIComponent(textOf(t, 'Value') ?? '')}`)
    return tags.length ? { 'x-amz-tagging': tags.join('&') } : {}
  } catch (e) {
    if (signal?.aborted) throw e
    s.context.log.info('Tags of the source are not copied', { reason: String(e) })
    return {}
  }
}

/** Objects above 5 GB have to be copied in ranges, which does not carry over any property. */
async function copyParts(s: S3Session, copySource: string, from: ObjectId, to: ObjectId, size: number, headers: Record<string, string>, source: HttpResponse, version: PathRef | undefined, signal?: AbortSignal): Promise<void> {
  const abort = signal && { signal }
  const part = Math.max(s.options.getNumber('s3.copy.multipart.size', 256 * MIB), Math.ceil(size / 10_000 / MIB) * MIB)
  const file: PathRef = { path: `/${to.bucket}/${to.key.replace(/\/$/, '')}`, type: to.key.endsWith('/') ? 'directory' : 'file' }
  const upload = await startUpload(s, file, { ...headers, ...await tagsOf(s, from, version, signal) }, undefined, { ...abort })
  try {
    const etag = source.header('etag')
    const parts = await mapLimit(Array.from({ length: Math.ceil(size / part) }, (_, i) => i * part), PARALLEL, async (offset, i) => {
      const length = Math.min(part, size - offset)
      const root = await s.xml({
        method: 'PUT', ...to, query: { partNumber: i + 1, uploadId: upload.id }, timeout: LONG_TIMEOUT, ...abort,
        // The source must not change while its parts are copied.
        headers: { 'x-amz-copy-source': copySource, 'x-amz-copy-source-range': `bytes=${offset}-${offset + length - 1}`, ...(etag && { 'x-amz-copy-source-if-match': etag }) },
      })
      const copied = unquote(textOf(root, 'ETag'))
      return { number: i + 1, size: length, ...(copied && { etag: copied }) }
    })
    await completeUpload(s, upload, parts, { ...abort })
  } catch (e) {
    await abortUpload(s, upload).catch(() => s.context.log.warn('Cannot remove the incomplete copy', { path: file.path }))
    throw e
  }
}

/** Changes properties of an object in place, which S3 can only do by copying it onto itself. */
export async function rewrite(s: S3Session, item: PathRef, changes: CopyChanges, options: OpOptions = {}): Promise<void> {
  rejectPending(item)
  if (item.versionId !== undefined) throw new BackendError('unsupported', 'Previous versions cannot be changed', { path: item.path })
  const id = objectOf(item)
  // S3 rejects a copy onto itself that changes nothing it knows of, so the metadata is always replaced.
  const metadata = changes.metadata ?? metadataFrom(await head(s, id, options))
  await copyObject(s, id, id, { changes: { ...changes, metadata }, ...(options.signal && { signal: options.signal }) })
}

function supported(source: PathRef, target: PathRef): boolean {
  return keyOf(source.path) !== '' && keyOf(target.path) !== '' && source.fileId === undefined && source.path !== target.path && !isDescendant(target.path, source.path)
}

async function transfer(s: S3Session, source: PathRef, target: PathRef, move: boolean, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
  const { signal } = options
  if (!supported(source, target)) throw new BackendError('unsupported', 'Buckets cannot be copied or renamed', { path: source.path })
  const folder = isFolder(source)
  const from = objectOf(source)
  const place: PathRef = { path: target.path, type: folder ? 'directory' : 'file' }
  const to = objectOf(place)
  if (!options.overwrite) {
    const exists = folder ? await prefixExists(s, to.bucket, to.key, signal) : (await head(s, to, { allow: [404], ...(signal && { signal }) })).ok
    if (exists) throw new BackendError('conflict', undefined, { path: target.path })
  }
  if (!folder) {
    await copyObject(s, from, to, { version: source, ...(signal && { signal }) })
    if (move) await deleteKeys(s, from.bucket, [{ key: from.key, ...versionQuery(source) }], options)
  } else {
    let found = false
    for await (const page of listPages(s, { bucket: from.bucket, prefix: from.key, ...(signal && { signal }) })) {
      const keys = page.objects.map(o => o.key)
      found ||= keys.length > 0
      await mapLimit(keys, PARALLEL, key => copyObject(s, { bucket: from.bucket, key }, { bucket: to.bucket, key: to.key + key.slice(from.key.length) }, options))
      if (move) await deleteKeys(s, from.bucket, keys.map(key => ({ key })), options)
    }
    if (!found) throw new BackendError('not-found', undefined, { path: source.path })
  }
  return stat(s, place, options)
}

export function copyFeature(s: S3Session): CopyFeature { return { recursive: true, supported, run: (source, target, options) => transfer(s, source, target, false, options) } }
export function moveFeature(s: S3Session): MoveFeature { return { recursive: true, supported, run: (source, target, options) => transfer(s, source, target, true, options) } }
