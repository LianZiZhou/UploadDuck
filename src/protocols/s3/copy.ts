import type { CopyFeature, EncryptionSetting, MoveFeature, OpOptions, PathRef, RemoteItem, UploadedPart } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { childrenOf, child, textOf } from '../../core/net/xml.ts'
import { mapLimit } from '../../core/util/async.ts'
import { isDescendant, isFolder, keyOf } from '../../core/util/paths.ts'
import { getAcl } from './acl.ts'
import { unquote } from './checksum.ts'
import { hasCode } from './errors.ts'
import { head, MAX_PUT_SIZE, rejectPending, stat } from './files.ts'
import { grantHeaders, isDefaultAcl } from './grants.ts'
import { listPages, prefixExists } from './listing.ts'
import { completeUpload, discardUpload, startUpload } from './multipart.ts'
import { encryptionFrom, encryptionHeaders, LONG_TIMEOUT, metadataFrom, metadataHeaders, objectOf, storageClassHeaders, versionQuery } from './objects.ts'
import type { ObjectId } from './objects.ts'
import { deleteFolders, deleteKeys, isPlaceholder } from './remove.ts'
import type { S3Session } from './session.ts'

/** What a copy changes; everything else is taken over from the source. */
export interface CopyChanges { metadata?: Record<string, string>; storageClass?: string; encryption?: EncryptionSetting }

const PARALLEL = 8
/** Time for copies of parts that are running when another one fails. */
const PATIENCE = 30_000
const LOCK_HEADERS = ['x-amz-object-lock-mode', 'x-amz-object-lock-retain-until-date', 'x-amz-object-lock-legal-hold']
const MIB = 1024 * 1024

/** Copies one object on the server, keeping metadata, tags, ACL, storage class and encryption. */
export async function copyObject(s: S3Session, from: ObjectId, to: ObjectId, options: { version?: PathRef; changes?: CopyChanges; signal?: AbortSignal } = {}): Promise<void> {
  const { version, changes = {}, signal } = options
  const abort = signal && { signal }
  const source = await head(s, from, { ...(version && { version }), ...abort })
  const versionId = version?.versionId
  const copySource = s.copySource(from.bucket, from.key) + (versionId === undefined ? '' : `?versionId=${encodeURIComponent(versionId)}`)
  const metadata = metadataHeaders(changes.metadata ?? metadataFrom(source))
  const fixed: Record<string, string> = {
    ...storageClassHeaders(changes.storageClass ?? source.header('x-amz-storage-class')),
    ...encryptionHeaders(changes.encryption ?? await transferableEncryption(s, source, from, to, signal)),
  }
  // A rewritten object is a new version, which has to be as protected as the old one.
  if (from.bucket === to.bucket && from.key === to.key && !version) for (const name of LOCK_HEADERS) { const value = source.header(name); if (value && value !== 'OFF') fixed[name] = value }
  const grants = await grantsOf(s, from, version, signal)
  const size = Number(source.header('content-length') ?? NaN)
  if (!Number.isFinite(size)) throw new BackendError('interoperability', 'The server does not tell the size of the file', { path: `/${from.bucket}/${from.key}` })
  const run = async (acl: Record<string, string>): Promise<void> => {
    if (size > s.options.getNumber('s3.copy.multipart.threshold', MAX_PUT_SIZE)) return copyParts(s, copySource, from, to, size, { ...metadata, ...fixed, ...acl }, source, version, signal)
    // The redirect location is not part of the metadata that S3 copies itself.
    const replace = changes.metadata !== undefined || metadata['x-amz-website-redirect-location'] !== undefined
    const headers = { 'x-amz-copy-source': copySource, 'x-amz-metadata-directive': replace ? 'REPLACE' : 'COPY', ...(replace && metadata), ...fixed, ...acl }
    try { await s.xml({ method: 'PUT', ...to, headers, timeout: LONG_TIMEOUT, ...abort }) } catch (e) {
      // SeaweedFS shows placeholders of folders, but cannot copy them. They have no content that could get lost.
      if (size || !isPlaceholder(from.key) || !hasCode(e, 'NoSuchKey')) throw e
      await s.send({ method: 'PUT', ...to, headers: { ...metadata, ...fixed, ...acl }, body: new Uint8Array(0), ...abort })
    }
  }
  try { await run(grants) } catch (e) {
    // The target bucket has ACLs disabled, or the store has none.
    if (!Object.keys(grants).length || !hasCode(e, 'AccessControlListNotSupported', 'NotImplemented')) throw e
    await run({})
  }
}

/** Encryption of the source as far as it makes sense in the target bucket, whose own default applies otherwise. */
async function transferableEncryption(s: S3Session, source: HttpResponse, from: ObjectId, to: ObjectId, signal?: AbortSignal): Promise<EncryptionSetting | undefined> {
  const encryption = encryptionFrom(source)
  if (!encryption || from.bucket === to.bucket) return encryption
  // Every object has at least this one, so it says nothing, but it would overrule the KMS key of the other bucket.
  if (encryption.algorithm === 'AES256') return undefined
  if (!encryption.key) return encryption
  // Keys of KMS belong to one region.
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
  const part = Math.max(s.options.getNumber('s3.copy.multipart.size', 256 * MIB), Math.ceil(size / 10_000 / MIB) * MIB)
  const file: PathRef = { path: `/${to.bucket}/${to.key.replace(/\/$/, '')}`, type: to.key.endsWith('/') ? 'directory' : 'file' }
  const upload = await startUpload(s, file, { ...headers, ...await tagsOf(s, from, version, signal) }, undefined, { ...(signal && { signal }) })
  const stop = new AbortController()
  const running = new Set<Promise<unknown>>()
  const copyPart = async (offset: number, number: number): Promise<UploadedPart> => {
    const length = Math.min(part, size - offset)
    const etag = source.header('etag')
    const root = await s.xml({
      method: 'PUT', ...to, query: { partNumber: number, uploadId: upload.id }, timeout: LONG_TIMEOUT, signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      // The source must not change while its parts are copied.
      headers: { 'x-amz-copy-source': copySource, 'x-amz-copy-source-range': `bytes=${offset}-${offset + length - 1}`, ...(etag && { 'x-amz-copy-source-if-match': etag }) },
    })
    const copied = unquote(textOf(root, 'ETag'))
    return { number, size: length, ...(copied && { etag: copied }) }
  }
  try {
    const parts = await mapLimit(Array.from({ length: Math.ceil(size / part) }, (_, i) => i * part), PARALLEL, (offset, i) => {
      const task = copyPart(offset, i + 1)
      running.add(task)
      return task
    })
    await completeUpload(s, upload, parts, { ...(signal && { signal }) })
  } catch (e) {
    // A part that arrives after the upload was aborted would stay and cost money. The server goes on when only the connection ends.
    const patience = setTimeout(() => stop.abort(), PATIENCE)
    await Promise.allSettled(running)
    clearTimeout(patience)
    await discardUpload(s, upload)
    throw e
  }
}

/** Changes properties of an object in place, which S3 can only do by copying it onto itself. */
export async function rewrite(s: S3Session, item: PathRef, changes: CopyChanges, options: OpOptions = {}): Promise<void> {
  rejectPending(item)
  if (item.versionId !== undefined) throw new BackendError('unsupported', 'Previous versions cannot be changed', { path: item.path })
  const id = objectOf(item)
  const current = await head(s, id, { ...options, ...(isFolder(item) && { allow: [404] }) })
  // Folders that exist only as part of names have no properties; recursive changes go on with their contents.
  if (!current.ok) return
  // S3 rejects a copy onto itself that changes nothing it knows of, so the metadata is always replaced.
  const metadata = changes.metadata ?? metadataFrom(current)
  await copyObject(s, id, id, { changes: { ...changes, metadata }, ...(options.signal && { signal: options.signal }) })
}

function supported(source: PathRef, target: PathRef): boolean {
  return keyOf(source.path) !== '' && keyOf(target.path) !== '' && source.fileId === undefined && source.path !== target.path && !isDescendant(target.path, source.path)
}

async function transfer(s: S3Session, source: PathRef, target: PathRef, move: boolean, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
  const { signal } = options
  if (!supported(source, target)) throw new BackendError('unsupported', 'Buckets cannot be copied or renamed', { path: source.path })
  const folder = isFolder(source)
  // Files of the folder would replace others in it that are still to be copied.
  if (folder && isDescendant(source.path, target.path)) throw new BackendError('conflict', 'A folder cannot replace a folder that contains it', { path: target.path })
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
    const folders: string[] = []
    const copy = (keys: string[]) => mapLimit(keys, PARALLEL, key => copyObject(s, { bucket: from.bucket, key }, { bucket: to.bucket, key: to.key + key.slice(from.key.length) }, options))
    for await (const page of listPages(s, { bucket: from.bucket, prefix: from.key, ...(signal && { signal }) })) {
      const keys = page.objects.map(o => o.key)
      found ||= keys.length > 0
      const files = keys.filter(key => !isPlaceholder(key))
      // Stores that keep files in real folders need these before their contents, and can delete them only afterwards.
      const levels = Map.groupBy(keys.filter(isPlaceholder), key => key.split('/').length)
      for (const depth of [...levels.keys()].sort((a, b) => a - b)) await copy(levels.get(depth)!)
      await copy(files)
      if (move) await deleteKeys(s, from.bucket, files.map(key => ({ key })), options)
      folders.push(...keys.filter(isPlaceholder))
    }
    if (!found) throw new BackendError('not-found', undefined, { path: source.path })
    if (move) await deleteFolders(s, from.bucket, from.key, folders, options)
  }
  return stat(s, place, options)
}

export function copyFeature(s: S3Session): CopyFeature { return { recursive: true, supported, run: (source, target, options) => transfer(s, source, target, false, options) } }
export function moveFeature(s: S3Session): MoveFeature { return { recursive: true, supported, run: (source, target, options) => transfer(s, source, target, true, options) } }
