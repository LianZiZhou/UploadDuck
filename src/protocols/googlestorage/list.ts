import type { ListOptions, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { basename, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { isDenied } from './acl.ts'
import { BUCKETS, bucketUrl, locate, objectUrl, withSignal } from './api.ts'
import type { StorageApi } from './api.ts'
import { FOLDER_TYPE, bucketItem, objectItem } from './items.ts'
import { pathOfKey } from './names.ts'
import { BUCKET_FIELDS, OBJECT_FIELDS } from './types.ts'
import type { BucketList, BucketResource, ObjectResource } from './types.ts'

export const LIST_FIELDS = `nextPageToken,prefixes,items(${OBJECT_FIELDS})`

/** Older versions of Cyberduck created placeholders that are named like the folder, without a slash at the end. */
const isPlainPlaceholder = (o: ObjectResource): boolean => o.contentType === FOLDER_TYPE && Number(o.size ?? 0) === 0 && !o.name.endsWith('/')

export async function getObject(api: StorageApi, bucket: string, key: string, generation?: string, signal?: AbortSignal): Promise<ObjectResource> {
  return api.json<ObjectResource>({ url: objectUrl({ bucket, key }), query: { generation, fields: OBJECT_FIELDS }, buckets: [bucket], ...withSignal(signal) })
}

export async function optional<T>(result: Promise<T>): Promise<T | undefined> {
  try { return await result } catch (e) { if (toBackendError(e).code === 'not-found') return undefined; throw e }
}
export async function plainPlaceholder(api: StorageApi, bucket: string, folderKey: string, signal?: AbortSignal): Promise<ObjectResource | undefined> {
  const object = await optional(getObject(api, bucket, folderKey.slice(0, -1), undefined, signal))
  return object && isPlainPlaceholder(object) ? object : undefined
}

async function* listBuckets(api: StorageApi, signal?: AbortSignal): AsyncGenerator<BucketResource[]> {
  if (!api.project) throw new BackendError('invalid-argument', 'The project ID is required to list buckets. Enter it as user name of the bookmark.')
  let pageToken: string | undefined
  do {
    const page = await api.json<BucketList>({ url: BUCKETS, query: { project: api.project, pageToken, fields: `nextPageToken,items(${BUCKET_FIELDS})` }, ...withSignal(signal) })
    yield (page.items ?? []).map(b => api.learn(b))
    pageToken = page.nextPageToken
  } while (pageToken)
}

export async function bucketNames(api: StorageApi, signal?: AbortSignal): Promise<string[]> {
  const names: string[] = []
  for await (const page of listBuckets(api, signal)) names.push(...page.map(b => b.name))
  return names
}

export async function* list(api: StorageApi, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const { signal, versions } = options
  if (isRoot(directory)) {
    for await (const page of listBuckets(api, signal)) yield page.map(bucketItem)
    return
  }
  const { bucket, key: prefix } = locate({ ...directory, type: 'directory' })
  const folders = new Set<string>()
  let found = prefix === ''
  const query = { prefix: prefix || undefined, delimiter: '/', includeTrailingDelimiter: true, versions: versions || undefined, fields: LIST_FIELDS }
  for await (const page of api.objects(bucket, query, signal)) {
    const items: RemoteItem[] = []
    found ||= Boolean(page.items?.length || page.prefixes?.length)
    // Placeholders come first, since they know more than the name of the folder.
    for (const o of page.items ?? []) {
      if (o.name === prefix) {
        // The placeholder of this folder. Some programs give it content, which is a file without a name.
        if (Number(o.size ?? 0) > 0) items.push(objectItem(bucket, o, false))
        continue
      }
      const item = isPlainPlaceholder(o) ? objectItem(bucket, { ...o, name: o.name + '/' }) : objectItem(bucket, o)
      if (item.type === 'directory') {
        // With versions, the placeholder of a deleted folder is no reason to show it.
        if (o.timeDeleted || folders.has(item.path)) continue
        folders.add(item.path)
      }
      items.push(item)
    }
    for (const p of page.prefixes ?? []) {
      const path = joinPath(directory.path, pathOfKey(p.slice(prefix.length, -1)))
      if (folders.has(path)) continue
      folders.add(path)
      items.push(makeItem(path, 'directory'))
    }
    if (items.length) yield items
  }
  if (!found && !(await plainPlaceholder(api, bucket, prefix, signal))) throw new BackendError('not-found', `The folder ${directory.path} does not exist`, { path: directory.path })
}

async function statBucket(api: StorageApi, bucket: string, signal?: AbortSignal): Promise<RemoteItem> {
  try {
    return bucketItem(api.learn(await api.json<BucketResource>({ url: bucketUrl(bucket), query: { fields: BUCKET_FIELDS }, buckets: [bucket], ...withSignal(signal) })))
  } catch (e) {
    if (!isDenied(e)) throw e
    // Roles that only allow access to objects do not include reading the bucket itself.
    await api.send({ url: `${bucketUrl(bucket)}/o`, query: { maxResults: 1, fields: 'kind' }, buckets: [bucket], ...withSignal(signal) })
    return makeItem(`/${bucket}`, 'volume')
  }
}

export async function stat(api: StorageApi, ref: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem> {
  if (isRoot(ref)) return makeItem('/', 'directory')
  const { bucket, key } = locate(ref)
  try {
    if (!key) return await statBucket(api, bucket, signal)
    if (ref.type !== 'directory') {
      const object = await getObject(api, bucket, key, ref.versionId, signal)
      return isPlainPlaceholder(object) ? objectItem(bucket, { ...object, name: key + '/' }) : objectItem(bucket, object, false)
    }
    // The placeholder is the first result, if there is one. Otherwise any file proves that the folder exists.
    const { items = [] } = await api.json<{ items?: ObjectResource[] }>({
      url: `${bucketUrl(bucket)}/o`, query: { prefix: key, maxResults: 1, fields: `items(${OBJECT_FIELDS})` }, buckets: [bucket], ...withSignal(signal),
    })
    const placeholder = items[0]?.name === key ? items[0] : items.length ? undefined : await plainPlaceholder(api, bucket, key, signal)
    if (placeholder) return objectItem(bucket, { ...placeholder, name: key })
    if (items.length) return makeItem(ref.path, 'directory')
    throw new BackendError('not-found')
  } catch (e) {
    const error = toBackendError(e)
    throw error.code === 'not-found' ? new BackendError('not-found', error.message, { path: ref.path, ...(error.status !== undefined && { status: error.status }) }) : error
  }
}

/** Previous versions of one file, newest first. */
export async function versions(api: StorageApi, file: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem[]> {
  const { bucket, key } = locate(file)
  const out: ObjectResource[] = []
  for await (const { items = [] } of api.objects(bucket, { prefix: key, versions: true, fields: LIST_FIELDS }, signal)) {
    const same = items.filter(o => o.name === key)
    out.push(...same.filter(o => o.timeDeleted))
    // Results are sorted by name, so all versions precede other names that begin with the same characters.
    if (same.length < items.length) break
  }
  return out.sort((a, b) => Number(BigInt(b.generation ?? 0) - BigInt(a.generation ?? 0))).map(o => objectItem(bucket, o, false))
}

/** Finds files and folders by name below a folder with one flat listing per bucket. */
export async function* search(api: StorageApi, directory: PathRef, text: string, { signal }: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  if (isRoot(directory)) {
    for await (const page of listBuckets(api, signal)) for (const b of page) yield* search(api, { path: `/${b.name}`, type: 'volume' }, text, withSignal(signal))
    return
  }
  const { bucket, key: prefix } = locate({ ...directory, type: 'directory' })
  const pattern = globToRegExp(text)
  const folders = new Set<string>()
  for await (const page of api.objects(bucket, { prefix: prefix || undefined, fields: LIST_FIELDS }, signal)) {
    const matches: RemoteItem[] = []
    for (const o of page.items ?? []) {
      const names = o.name.slice(prefix.length).split('/')
      const name = names.pop()!
      let path = directory.path
      for (const n of names) {
        path = joinPath(path, pathOfKey(n))
        if (!folders.has(path) && pattern.test(basename(path))) { folders.add(path); matches.push(makeItem(path, 'directory')) }
      }
      if (name && pattern.test(name)) matches.push(objectItem(bucket, o))
    }
    if (matches.length) yield matches
  }
}
