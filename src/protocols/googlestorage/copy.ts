import type { CopyFeature, MoveFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { mapLimit } from '../../core/util/async.ts'
import { encodeRfc3986, isDescendant } from '../../core/util/paths.ts'
import { isDenied } from './acl.ts'
import { isBucket, locate, objectUrl, withSignal } from './api.ts'
import type { Location, StorageApi } from './api.ts'
import { objectItem } from './items.ts'
import { getObject, plainPlaceholder, stat } from './list.ts'
import { OBJECT_FIELDS } from './types.ts'
import type { AccessControl, ObjectResource, ObjectSettings, RewriteResponse } from './types.ts'

/** Requests that run at the same time for the contents of one folder. */
const PARALLEL = 8
/** Google recommends at least 30 seconds; one call copies as much as fits into its own time limit. */
const REWRITE_TIMEOUT = 120_000

type CopyOptions = OpOptions & { overwrite?: boolean }

/** Properties including the access control list, as far as the user may read it. */
async function readSource(api: StorageApi, source: Location, generation: string | undefined, signal?: AbortSignal): Promise<ObjectResource> {
  const read = (full: boolean) => api.json<ObjectResource>({
    url: objectUrl(source), buckets: [source.bucket], ...withSignal(signal),
    query: { generation, projection: full ? 'full' : 'noAcl', fields: OBJECT_FIELDS + (full ? ',acl(entity,role)' : '') },
  })
  if (api.isUniform(source.bucket)) return read(false)
  return read(true).catch((e: unknown) => { if (isDenied(e)) return read(false); throw e })
}

const sameContent = (a: ObjectResource, b: ObjectResource): boolean => a.crc32c !== undefined && a.crc32c === b.crc32c && a.size === b.size

export interface Rewrite extends CopyOptions {
  /** Noncurrent version to read instead of the current one. */
  generation?: string
  /** Replace properties of the copy. */
  changes?: ObjectSettings
  /** Delete the source afterwards, unless it was replaced meanwhile. */
  removeSource?: boolean
}

/**
 * Copies on the server; large objects take several calls. All properties are repeated explicitly, because the server would
 * drop the access control list and use the default storage class of the bucket.
 */
export async function rewrite(api: StorageApi, source: Location, target: Location, options: Rewrite = {}): Promise<ObjectResource> {
  const { signal, generation, changes, overwrite = true } = options
  const original = await readSource(api, source, generation, signal)
  const { contentType, contentEncoding, contentDisposition, contentLanguage, cacheControl, metadata, customTime, storageClass } = original
  const settings = { contentType, contentEncoding, contentDisposition, contentLanguage, cacheControl, metadata, customTime, storageClass, ...changes }
  const sameBucket = source.bucket === target.bucket
  // Properties are changed by copying a file onto itself, which must not bring back content that was replaced meanwhile.
  const condition = sameBucket && source.key === target.key && generation === undefined ? original.generation : overwrite ? undefined : 0
  const acl = sameBucket && original.acl?.length ? original.acl.map(({ entity, role }: AccessControl) => ({ entity, role })) : undefined
  const run = async (body: ObjectSettings): Promise<ObjectResource> => {
    let rewriteToken: string | undefined
    for (;;) {
      const step = () => api.json<RewriteResponse>({
        method: 'POST', ...(condition !== undefined && { retries: 0 }), url: `${objectUrl(source)}/rewriteTo/b/${encodeRfc3986(target.bucket)}/o/${encodeRfc3986(target.key)}`, json: body,
        buckets: [source.bucket, target.bucket], timeout: REWRITE_TIMEOUT, ...withSignal(signal),
        query: {
          // All calls have to read the same content, also when the file is replaced meanwhile.
          sourceGeneration: original.generation, ifGenerationMatch: condition, rewriteToken,
          // A key of the user is kept within the bucket. The name of its version is not accepted here.
          destinationKmsKeyName: sameBucket ? original.kmsKeyName?.replace(/\/cryptoKeyVersions\/[^/]+$/, '') : undefined,
          fields: `done,rewriteToken,resource(${OBJECT_FIELDS})`,
        },
      })
      const reply = condition === undefined ? await step() : await api.once(step, async started => {
        const resource = await api.newObject(target, started, signal)
        const same = resource && resource.generation !== original.generation && sameContent(resource, original) && (!body.storageClass || resource.storageClass === body.storageClass)
        return same ? { done: true, resource } : undefined
      }, signal)
      if (reply.done && reply.resource) return reply.resource
      if (!reply.rewriteToken) throw new BackendError('interoperability', 'The server stopped copying')
      rewriteToken = reply.rewriteToken
    }
  }
  const copy = acl ? await api.withAcl(target.bucket, () => run({ ...settings, acl }), () => run(settings)) : await run(settings)
  if (options.removeSource) {
    const remove = async () => { await api.send({ method: 'DELETE', url: objectUrl(source), query: { ifGenerationMatch: original.generation }, buckets: [source.bucket], retries: 0, ...withSignal(signal) }); return true }
    await api.once(remove, async () => await api.isGone(source, signal) || undefined, signal)
  }
  return copy
}

/** Atomic rename within a bucket, which keeps all properties and has no early deletion fees. */
async function rename(api: StorageApi, bucket: string, from: string, to: string, known: ObjectResource | undefined, { signal, overwrite }: CopyOptions): Promise<ObjectResource> {
  // Moving is possible without the permission to read.
  const original = known ?? await getObject(api, bucket, from, undefined, signal).catch((e: unknown) => { if (isDenied(e)) return undefined; throw e })
  return api.once(() => api.json<ObjectResource>({
    method: 'POST', url: `${objectUrl({ bucket, key: from })}/moveTo/o/${encodeRfc3986(to)}`, retries: 0,
    query: { ifGenerationMatch: overwrite ? undefined : 0, ifSourceGenerationMatch: original?.generation, fields: OBJECT_FIELDS }, buckets: [bucket], ...withSignal(signal),
  }), async started => {
    const moved = await api.newObject({ bucket, key: to }, started, signal)
    return moved && original && sameContent(moved, original) && await api.isGone({ bucket, key: from }, signal) ? moved : undefined
  }, signal)
}

async function moveObject(api: StorageApi, source: Location, target: Location, known: ObjectResource | undefined, options: CopyOptions): Promise<ObjectResource> {
  if (source.bucket === target.bucket) {
    try {
      return await rename(api, source.bucket, source.key, target.key, known, options)
    } catch (e) {
      // Private endpoints and compatible services may not know the method; a missing file is reported by the fallback.
      if (!['unsupported', 'invalid-argument', 'not-found'].includes(toBackendError(e).code)) throw e
    }
  }
  return rewrite(api, source, target, { ...options, overwrite: options.overwrite ?? false, removeSource: true })
}

/** All objects below a folder, including its placeholders, with what identifies their content. */
export async function* folderObjects(api: StorageApi, folder: Location, signal?: AbortSignal): AsyncGenerator<ObjectResource[]> {
  let placeholder = folder.key === ''
  for await (const { items = [] } of api.objects(folder.bucket, { prefix: folder.key || undefined, fields: 'nextPageToken,items(name,size,crc32c,generation)' }, signal)) {
    placeholder ||= items.some(o => o.name === folder.key)
    yield items
  }
  const plain = placeholder ? undefined : await plainPlaceholder(api, folder.bucket, folder.key, signal)
  if (plain) yield [plain]
}

async function transfer(api: StorageApi, source: PathRef, target: PathRef, options: CopyOptions, one: (from: Location, to: Location, known?: ObjectResource) => Promise<ObjectResource>): Promise<RemoteItem> {
  const from = locate(source)
  const to = locate({ ...target, type: source.type })
  if (source.path === target.path && !source.versionId) throw new BackendError('conflict', 'A file or folder cannot replace itself', { path: target.path })
  if (source.type !== 'directory') return objectItem(to.bucket, await one(from, to), false)
  if (isDescendant(target.path, source.path)) throw new BackendError('invalid-argument', 'A folder cannot be moved or copied into itself', { path: target.path })
  // Files would be replaced before they were read.
  if (isDescendant(source.path, target.path)) throw new BackendError('conflict', 'The folder contains the one that would replace it', { path: target.path })
  const folder: PathRef = { path: target.path, type: 'directory' }
  if (!options.overwrite) {
    const existing = await stat(api, folder, options).catch((e: unknown) => { if (toBackendError(e).code === 'not-found') return undefined; throw e })
    if (existing) throw new BackendError('conflict', 'The folder already exists', { path: target.path })
  }
  let found = false
  for await (const objects of folderObjects(api, from, options.signal)) {
    found ||= objects.length > 0
    await mapLimit(objects, PARALLEL, o => one({ bucket: from.bucket, key: o.name }, { bucket: to.bucket, key: to.key + o.name.slice(from.key.length) }, o))
  }
  if (!found) throw new BackendError('not-found', undefined, { path: source.path })
  return stat(api, folder, options)
}

const supported = (source: PathRef, target: PathRef): boolean => source.path !== '/' && target.path !== '/' && !isBucket(source) && !isBucket(target)

export function copyFeature(api: StorageApi): CopyFeature {
  return {
    recursive: true, supported,
    run: (source, target, options = {}) => transfer(api, source, target, options, (from, to) => {
      return rewrite(api, from, to, { ...withSignal(options.signal), overwrite: options.overwrite ?? false, ...(source.versionId && { generation: source.versionId }) })
    }),
  }
}

export function moveFeature(api: StorageApi): MoveFeature {
  return {
    recursive: true, supported: (source, target) => supported(source, target) && !source.versionId,
    run: (source, target, options = {}) => transfer(api, source, target, options, (from, to, known) => moveObject(api, from, to, known, options)),
  }
}
