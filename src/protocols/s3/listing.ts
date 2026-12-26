import type { ListOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { childrenOf, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { mapLimit } from '../../core/util/async.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { basename, isRoot, keyOf, makeItem } from '../../core/util/paths.ts'
import { hasCode } from './errors.ts'
import { head } from './files.ts'
import { attributesFrom, bucketOf, itemFrom, objectOf } from './objects.ts'
import type { S3Session } from './session.ts'

export interface ListQuery { bucket: string; prefix: string; delimiter?: string; /** Entries per page. */ pageSize?: number; signal?: AbortSignal }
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
  const size = q.pageSize ?? s.options.getNumber('s3.listing.chunksize', 1000)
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
    if (!isTruncated(root)) return
    const previous = token
    token = textOf(root, 'NextContinuationToken') || undefined
    if (token && token === previous) throw new BackendError('interoperability', 'Server returned a listing without end')
    if (token) continue
    // A server without version 2 ignored `list-type` and expects a marker.
    version = 1
    // Servers sort the bytes of the names.
    const last = [objects.at(-1)?.key, prefixes.at(-1)].filter(v => v !== undefined).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).at(-1)
    const next = decode(textOf(root, 'NextMarker')) || last
    if (!next || next === marker) throw new BackendError('interoperability', 'Server returned an incomplete listing without a marker to continue')
    marker = next
  }
}

/** Whether any key starts with `prefix`. */
export async function prefixExists(s: S3Session, bucket: string, prefix: string, signal?: AbortSignal): Promise<boolean> {
  // A page can be empty although more follow, for example where many files were deleted.
  for await (const page of listPages(s, { bucket, prefix, pageSize: 1, ...(signal && { signal }) })) if (page.objects.length || page.prefixes.length) return true
  return false
}

/** Folder prefix of a ref: empty for a bucket. */
export function prefixOf(directory: PathRef): string { const key = keyOf(directory.path); return key ? key + '/' : '' }

/** Names that a path cannot have. It would lead to another item, or to the bucket itself. */
const isName = (name: string) => name !== '' && name !== '.' && name !== '..'
/** Direct children that can be shown as path. */
function isChild(key: string, prefix: string): boolean {
  const name = key.slice(prefix.length).replace(/\/$/, '')
  return key.startsWith(prefix) && isName(name) && !name.includes('/')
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
  let hidden = 0
  for await (const page of listPages(s, { bucket, prefix, delimiter: '/', ...(options.signal && { signal: options.signal }) })) {
    found ||= page.objects.length > 0 || page.prefixes.length > 0
    const prefixes = page.prefixes.filter(p => isChild(p, prefix)), objects = page.objects.filter(o => isChild(o.key, prefix))
    hidden += page.prefixes.length - prefixes.length + page.objects.filter(o => o.key !== prefix).length - objects.length
    const items = [...prefixes.map(p => folderItem(bucket, p)), ...objects.map(o => itemFrom(o.node, bucket, o.key))]
    if (items.length) yield await described(s, items, options.signal)
  }
  if (hidden) s.context.log.warn('Files with an empty name, “.” or “..” in their key cannot be shown', { path: directory.path, count: hidden })
  if (!found) throw new BackendError('not-found', undefined, { path: directory.path })
}

/** Completes files with the dates and everything else that only their metadata tells. Costs one request per file, so it is an option. */
async function described(s: S3Session, items: RemoteItem[], signal?: AbortSignal): Promise<RemoteItem[]> {
  if (!s.options.getBoolean('s3.listing.metadata.enable', false)) return items
  return mapLimit(items, 16, async item => {
    if (item.type !== 'file' || item.attributes.deleteMarker) return item
    try {
      const { custom, ...attributes } = attributesFrom(s, await head(s, objectOf(item), { version: item, checksums: true, ...(signal && { signal }) }))
      return { ...item, attributes: { ...item.attributes, ...attributes, ...((custom || item.attributes.custom) && { custom: { ...item.attributes.custom, ...custom } }) } }
    } catch (e) {
      if (signal?.aborted) throw e
      return item
    }
  })
}

async function listVolumes(s: S3Session, signal?: AbortSignal): Promise<RemoteItem[]> {
  return (await s.listBuckets(signal)).map(b => makeItem('/' + b.name, 'volume', {
    ...(b.created !== undefined && { created: b.created, modified: b.created }), ...(b.region && { region: b.region }),
  }, { ...(b.region && { region: b.region }) }))
}

/** Items for all versions and delete markers of a page. */
export async function* versionPages(s: S3Session, q: ListQuery): AsyncGenerator<{ items: { key: string; versionId: string; item: RemoteItem; latest: boolean }[]; prefixes: string[] }> {
  let markers: Record<string, string | undefined> = {}
  for (;;) {
    const root = await s.xml({
      bucket: q.bucket, ...(q.signal && { signal: q.signal }),
      query: { versions: '', ...(s.listEncoding && { 'encoding-type': 'url' }), delimiter: q.delimiter, 'max-keys': q.pageSize ?? s.options.getNumber('s3.listing.chunksize', 1000), prefix: q.prefix || undefined, ...markers },
    })
    const decode = decoder(root)
    const items = root.children.filter(c => c.name === 'Version' || c.name === 'DeleteMarker').map(node => {
      const key = decode(textOf(node, 'Key'))
      const latest = textOf(node, 'IsLatest') === 'true'
      const deleteMarker = node.name === 'DeleteMarker'
      const versionId = textOf(node, 'VersionId') || 'null'
      const item = itemFrom(node, q.bucket, key)
      // Only refs of old versions carry the version id: deleting a ref with one is permanent.
      const old = !latest || deleteMarker
      return { key, versionId, latest, item: {
        ...item, ...(old && { versionId }),
        attributes: { ...item.attributes, ...(old && { previousVersion: true }), ...(deleteMarker && { deleteMarker }), ...(!old && versionId !== 'null' && { custom: { 's3.version': versionId } }) },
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
    if (items.length) yield await described(s, items, signal)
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
    const next = { 'key-marker': decode(textOf(root, 'NextKeyMarker')), 'upload-id-marker': textOf(root, 'NextUploadIdMarker') || undefined }
    if (!isTruncated(root) || !next['key-marker']) return uploads
    if (next['key-marker'] === markers['key-marker'] && next['upload-id-marker'] === markers['upload-id-marker']) throw new BackendError('interoperability', 'Server returned a list of uploads without end')
    markers = next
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
  for await (const page of listPages(s, { bucket, prefix, ...(signal && { signal }) })) {
    const items: RemoteItem[] = []
    for (const { key, node } of page.objects) {
      if (!key.replace(/\/$/, '').split('/').every(isName)) continue
      // Folders exist only as part of keys.
      for (let i = key.indexOf('/', prefix.length); i >= 0; i = key.indexOf('/', i + 1)) {
        const folder = key.slice(0, i + 1)
        if (folders.has(folder)) continue
        folders.add(folder)
        if (pattern.test(basename('/' + folder.slice(0, -1)))) items.push(folderItem(bucket, folder))
      }
      if (!key.endsWith('/') && pattern.test(basename('/' + key))) items.push(itemFrom(node, bucket, key))
    }
    if (items.length) yield items
  }
}
