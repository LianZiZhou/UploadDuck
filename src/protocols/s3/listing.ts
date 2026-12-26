import type { ListOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { childrenOf, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { basename, isRoot, keyOf, makeItem } from '../../core/util/paths.ts'
import { hasCode } from './errors.ts'
import { bucketOf, itemFrom } from './objects.ts'
import type { S3Session } from './session.ts'

export interface ListQuery { bucket: string; prefix: string; delimiter?: string; limit?: number; signal?: AbortSignal }
export interface ListPage { root: XmlNode; objects: { key: string; node: XmlNode }[]; prefixes: string[] }

/** Keys are URL-encoded on request, with `+` for spaces. */
function decoder(root: XmlNode): (value: string | undefined) => string {
  if (textOf(root, 'EncodingType')?.toLowerCase() !== 'url') return v => v ?? ''
  return v => { try { return decodeURIComponent((v ?? '').replace(/\+/g, ' ')) } catch { return v ?? '' } }
}
function prefixesOf(root: XmlNode, decode: (v: string | undefined) => string): string[] {
  return childrenOf(root, 'CommonPrefixes').flatMap(p => childrenOf(p, 'Prefix')).map(p => decode(p.text))
}
const isTruncated = (root: XmlNode) => textOf(root, 'IsTruncated')?.trim().toLowerCase() === 'true'

/** Pages of ListObjectsV2, or of ListObjects for servers that do not know version 2. */
export async function* listPages(s: S3Session, q: ListQuery): AsyncGenerator<ListPage> {
  const size = q.limit ?? s.options.getNumber('s3.listing.chunksize', 1000)
  let version = s.listVersion
  let token: string | undefined
  let marker: string | undefined
  // Some servers repeat common prefixes on every page.
  const seen = new Set<string>()
  for (;;) {
    let root: XmlNode
    try {
      root = await s.xml({
        bucket: q.bucket, ...(q.signal && { signal: q.signal }),
        query: {
          ...(version === 2 ? { 'list-type': 2, 'continuation-token': token } : { marker }), ...(s.listEncoding && { 'encoding-type': 'url' }),
          delimiter: q.delimiter, 'max-keys': size, prefix: q.prefix || undefined,
        },
      })
    } catch (e) {
      if (version === 1 || token !== undefined || !hasCode(e, 'NotImplemented', 'InvalidArgument')) throw e
      version = 1
      continue
    }
    const decode = decoder(root)
    const objects = childrenOf(root, 'Contents').map(node => ({ key: decode(textOf(node, 'Key')), node }))
    const prefixes = prefixesOf(root, decode)
    const fresh = prefixes.filter(p => !seen.has(p))
    for (const p of fresh) seen.add(p)
    yield { root, objects, prefixes: fresh }
    if (!isTruncated(root) || q.limit !== undefined) return
    token = textOf(root, 'NextContinuationToken') || undefined
    if (token) continue
    // A server without version 2 ignored `list-type` and expects a marker.
    version = 1
    const last = [objects.at(-1)?.key, prefixes.at(-1)].filter(v => v !== undefined).sort().at(-1)
    const next = decode(textOf(root, 'NextMarker')) || last
    if (!next || next === marker) throw new BackendError('interoperability', 'Server returned an incomplete listing without a marker to continue')
    marker = next
  }
}

/** Whether any key starts with `prefix`. */
export async function prefixExists(s: S3Session, bucket: string, prefix: string, signal?: AbortSignal): Promise<boolean> {
  for await (const page of listPages(s, { bucket, prefix, limit: 1, ...(signal && { signal }) })) return page.objects.length > 0 || page.prefixes.length > 0
  return false
}

/** Folder prefix of a ref: empty for a bucket. */
export function prefixOf(directory: PathRef): string { const key = keyOf(directory.path); return key ? key + '/' : '' }

/** Direct children only; empty names and names with further slashes cannot be shown as path. */
function isChild(key: string, prefix: string): boolean {
  const name = key.slice(prefix.length).replace(/\/$/, '')
  return key.startsWith(prefix) && name !== '' && !name.includes('/')
}
const folderItem = (bucket: string, prefix: string) => makeItem(`/${bucket}/${prefix.slice(0, -1)}`, 'directory')

export async function* list(s: S3Session, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  if (isRoot(directory)) { yield await listVolumes(s, options.signal); return }
  if (options.versions) {
    let started = false
    try {
      for await (const items of listVersioned(s, directory, options.signal)) { started = true; yield items }
      return
    } catch (e) {
      // Not permitted, or a store without versions.
      if (started || !(hasCode(e, 'AccessDenied', 'NotImplemented', 'MethodNotAllowed', 'InvalidArgument') || (e instanceof BackendError && e.code === 'unsupported'))) throw e
      s.context.log.info('Versions cannot be listed', { reason: e.message })
    }
  }
  const bucket = bucketOf(directory)
  const prefix = prefixOf(directory)
  let found = prefix === ''
  const md5 = s.etagsAreMd5(bucket, options.signal)
  for await (const page of listPages(s, { bucket, prefix, delimiter: '/', ...(options.signal && { signal: options.signal }) })) {
    found ||= page.objects.length > 0 || page.prefixes.length > 0
    const checksums = await md5
    const items = [
      ...page.prefixes.filter(p => isChild(p, prefix)).map(p => folderItem(bucket, p)),
      ...page.objects.filter(o => isChild(o.key, prefix)).map(o => itemFrom(o.node, bucket, o.key, checksums)),
    ]
    if (items.length) yield items
  }
  if (!found) throw new BackendError('not-found', undefined, { path: directory.path })
}

async function listVolumes(s: S3Session, signal?: AbortSignal): Promise<RemoteItem[]> {
  return (await s.listBuckets(signal)).map(b => makeItem('/' + b.name, 'volume', {
    ...(b.created !== undefined && { created: b.created, modified: b.created }), ...(b.region && { region: b.region }),
  }, { ...(b.region && { region: b.region }) }))
}

/** Items for all versions and delete markers of a page. */
async function* versionPages(s: S3Session, q: ListQuery): AsyncGenerator<{ items: { key: string; item: RemoteItem; latest: boolean }[]; prefixes: string[] }> {
  let markers: Record<string, string | undefined> = {}
  const md5 = s.etagsAreMd5(q.bucket, q.signal)
  for (;;) {
    const root = await s.xml({
      bucket: q.bucket, ...(q.signal && { signal: q.signal }),
      query: { versions: '', ...(s.listEncoding && { 'encoding-type': 'url' }), delimiter: q.delimiter, 'max-keys': s.options.getNumber('s3.listing.chunksize', 1000), prefix: q.prefix || undefined, ...markers },
    })
    const decode = decoder(root)
    const checksums = await md5
    const items = root.children.filter(c => c.name === 'Version' || c.name === 'DeleteMarker').map(node => {
      const key = decode(textOf(node, 'Key'))
      const latest = textOf(node, 'IsLatest') === 'true'
      const deleteMarker = node.name === 'DeleteMarker'
      const versionId = textOf(node, 'VersionId')
      const item = itemFrom(node, q.bucket, key, checksums)
      // Only refs of old versions carry the version id: deleting a ref with one is permanent.
      const old = !latest || deleteMarker
      return { key, latest, item: {
        ...item, ...(old && { versionId: versionId || 'null' }),
        attributes: { ...item.attributes, ...(old && { previousVersion: true }), ...(deleteMarker && { deleteMarker }), ...(!old && versionId && versionId !== 'null' && { custom: { 's3.version': versionId } }) },
      } }
    })
    yield { items, prefixes: prefixesOf(root, decode) }
    if (!isTruncated(root)) return
    const next = { 'key-marker': decode(textOf(root, 'NextKeyMarker')), 'version-id-marker': textOf(root, 'NextVersionIdMarker') || undefined }
    if (!next['key-marker'] || (next['key-marker'] === markers['key-marker'] && next['version-id-marker'] === markers['version-id-marker'])) {
      throw new BackendError('interoperability', 'Server returned an incomplete list of versions without a marker to continue')
    }
    markers = next
  }
}

async function* listVersioned(s: S3Session, directory: PathRef, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
  const bucket = bucketOf(directory)
  const prefix = prefixOf(directory)
  const query: ListQuery = { bucket, prefix, delimiter: '/', ...(signal && { signal }) }
  let found = prefix === ''
  let existing: Set<string> | undefined
  for await (const page of versionPages(s, query)) {
    found ||= page.items.length > 0 || page.prefixes.length > 0
    const prefixes = page.prefixes.filter(p => isChild(p, prefix))
    if (prefixes.length && !existing) {
      // Folders that contain nothing but old versions are listed as well; tell them apart.
      existing = new Set()
      for await (const current of listPages(s, query)) for (const p of current.prefixes) existing.add(p)
    }
    const items = [
      ...prefixes.map(p => { const f = folderItem(bucket, p); return existing!.has(p) ? f : { ...f, attributes: { previousVersion: true } } }),
      ...page.items.filter(i => isChild(i.key, prefix)).map(i => i.item),
    ]
    if (items.length) yield items
  }
  const uploads = await pendingItems(s, query)
  if (!found && !uploads.length) throw new BackendError('not-found', undefined, { path: directory.path })
  if (uploads.length) yield uploads
}

export interface PendingUpload { key: string; id: string; initiated?: number; storageClass?: string; algorithm?: string; type?: string }
/** Multipart uploads that were started but not completed. */
export async function pendingUploads(s: S3Session, q: ListQuery): Promise<PendingUpload[]> {
  const uploads: PendingUpload[] = []
  let markers: Record<string, string | undefined> = {}
  for (;;) {
    const root = await s.xml({ bucket: q.bucket, ...(q.signal && { signal: q.signal }), query: { uploads: '', ...(s.listEncoding && { 'encoding-type': 'url' }), delimiter: q.delimiter, prefix: q.prefix || undefined, ...markers } })
    const decode = decoder(root)
    for (const node of childrenOf(root, 'Upload')) {
      const initiated = Date.parse(textOf(node, 'Initiated') ?? '')
      const storageClass = textOf(node, 'StorageClass'), algorithm = textOf(node, 'ChecksumAlgorithm'), type = textOf(node, 'ChecksumType')
      uploads.push({ key: decode(textOf(node, 'Key')), id: textOf(node, 'UploadId') ?? '', ...(Number.isFinite(initiated) && { initiated }), ...(storageClass && { storageClass }), ...(algorithm && { algorithm }), ...(type && { type }) })
    }
    const next = decode(textOf(root, 'NextKeyMarker'))
    if (!isTruncated(root) || !next) return uploads
    markers = { 'key-marker': next, 'upload-id-marker': textOf(root, 'NextUploadIdMarker') || undefined }
  }
}

async function pendingItems(s: S3Session, q: ListQuery): Promise<RemoteItem[]> {
  try {
    return (await pendingUploads(s, q)).filter(u => isChild(u.key, q.prefix) && !u.key.endsWith('/')).map(u => makeItem(`/${q.bucket}/${u.key}`, 'file', {
      incompleteUpload: true, ...(u.initiated !== undefined && { modified: u.initiated, created: u.initiated }), ...(u.storageClass && { storageClass: u.storageClass }),
    }, { fileId: u.id }))
  } catch (e) {
    if (q.signal?.aborted) throw e
    s.context.log.info('Pending uploads cannot be listed', { reason: String(e) })
    return []
  }
}

/** Older versions of one file, newest first. */
export async function versions(s: S3Session, file: PathRef, signal?: AbortSignal): Promise<RemoteItem[]> {
  const bucket = bucketOf(file)
  const key = keyOf(file.path)
  const found: RemoteItem[] = []
  for await (const page of versionPages(s, { bucket, prefix: key, ...(signal && { signal }) })) {
    for (const v of page.items) if (v.key === key && !v.latest) found.push(v.item)
    // Keys are sorted, so nothing else follows once other keys appear.
    if (page.items.length && page.items.at(-1)!.key !== key) break
  }
  // Stable, so the order of the server decides about equal times.
  return found.sort((a, b) => (b.attributes.modified ?? 0) - (a.attributes.modified ?? 0))
}

/** Finds files and folders below `directory` whose name matches. */
export async function* search(s: S3Session, directory: PathRef, text: string, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const { signal } = options
  const pattern = globToRegExp(text)
  if (isRoot(directory)) {
    for (const volume of await listVolumes(s, signal)) {
      if (pattern.test(volume.name)) yield [volume]
      yield* search(s, volume, text, options)
    }
    return
  }
  const bucket = bucketOf(directory)
  const prefix = prefixOf(directory)
  const folders = new Set<string>()
  const md5 = s.etagsAreMd5(bucket, signal)
  for await (const page of listPages(s, { bucket, prefix, ...(signal && { signal }) })) {
    const items: RemoteItem[] = []
    const checksums = await md5
    for (const { key, node } of page.objects) {
      // Folders exist only as part of keys.
      for (let i = key.indexOf('/', prefix.length); i >= 0; i = key.indexOf('/', i + 1)) {
        const folder = key.slice(0, i + 1)
        if (folder.endsWith('//') || folders.has(folder)) continue
        folders.add(folder)
        if (pattern.test(basename('/' + folder.slice(0, -1)))) items.push(folderItem(bucket, folder))
      }
      if (!key.endsWith('/') && !key.includes('//') && pattern.test(basename('/' + key))) items.push(itemFrom(node, bucket, key, checksums))
    }
    if (items.length) yield items
  }
}
