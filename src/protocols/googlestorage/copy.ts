import type { CopyFeature, MoveFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { mapLimit } from '../../core/util/async.ts'
import { encodeRfc3986, isDescendant } from '../../core/util/paths.ts'
import { isDenied } from './acl.ts'
import { isBucket, locate, objectUrl, withSignal } from './api.ts'
import type { Location, StorageApi } from './api.ts'
import { objectItem } from './items.ts'
import { plainPlaceholder, stat } from './list.ts'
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
  const acl = sameBucket && original.acl?.length ? original.acl.map(({ entity, role }: AccessControl) => ({ entity, role })) : undefined
  const run = async (body: ObjectSettings): Promise<ObjectResource> => {
    let rewriteToken: string | undefined
    for (;;) {
      const reply = await api.json<RewriteResponse>({
        method: 'POST', url: `${objectUrl(source)}/rewriteTo/b/${encodeRfc3986(target.bucket)}/o/${encodeRfc3986(target.key)}`, json: body,
        buckets: [source.bucket, target.bucket], timeout: REWRITE_TIMEOUT, ...withSignal(signal),
        query: {
          // All calls have to read the same content, also when the file is replaced meanwhile.
          sourceGeneration: original.generation, ifGenerationMatch: overwrite ? undefined : 0, rewriteToken,
          // A key of the user is kept within the bucket. The name of its version is not accepted here.
          destinationKmsKeyName: sameBucket ? original.kmsKeyName?.replace(/\/cryptoKeyVersions\/[^/]+$/, '') : undefined,
          fields: `done,rewriteToken,resource(${OBJECT_FIELDS})`,
        },
      })
      if (reply.done && reply.resource) return reply.resource
      if (!reply.rewriteToken) throw new BackendError('interoperability', 'The server stopped copying')
      rewriteToken = reply.rewriteToken
    }
  }
  const copy = acl ? await api.withAcl(target.bucket, () => run({ ...settings, acl }), () => run(settings)) : await run(settings)
  if (options.removeSource) await api.send({ method: 'DELETE', url: objectUrl(source), query: { ifGenerationMatch: original.generation }, buckets: [source.bucket], ...withSignal(signal) })
  return copy
}

/** Atomic rename within a bucket, which keeps all properties and has no early deletion fees. */
async function rename(api: StorageApi, bucket: string, from: string, to: string, { signal, overwrite }: CopyOptions): Promise<ObjectResource> {
  return api.json<ObjectResource>({
    method: 'POST', url: `${objectUrl({ bucket, key: from })}/moveTo/o/${encodeRfc3986(to)}`,
    query: { ifGenerationMatch: overwrite ? undefined : 0, fields: OBJECT_FIELDS }, buckets: [bucket], ...withSignal(signal),
  })
}

async function moveObject(api: StorageApi, source: Location, target: Location, options: CopyOptions): Promise<ObjectResource> {
  if (source.bucket === target.bucket) {
    try {
      return await rename(api, source.bucket, source.key, target.key, options)
    } catch (e) {
      // Private endpoints and compatible services may not know the method; a missing file is reported by the fallback.
      if (!['unsupported', 'invalid-argument', 'not-found'].includes(toBackendError(e).code)) throw e
    }
  }
  return rewrite(api, source, target, { ...options, overwrite: options.overwrite ?? false, removeSource: true })
}

/** Names of all objects below a folder, including its placeholders. */
export async function* folderKeys(api: StorageApi, folder: Location, signal?: AbortSignal): AsyncGenerator<string[]> {
  let placeholder = folder.key === ''
  for await (const page of api.objects(folder.bucket, { prefix: folder.key || undefined, fields: 'nextPageToken,items/name' }, signal)) {
    const keys = (page.items ?? []).map(o => o.name)
    placeholder ||= keys.includes(folder.key)
    yield keys
  }
  if (!placeholder && await plainPlaceholder(api, folder.bucket, folder.key, signal)) yield [folder.key.slice(0, -1)]
}

async function transfer(api: StorageApi, source: PathRef, target: PathRef, options: CopyOptions, one: (from: Location, to: Location) => Promise<ObjectResource>): Promise<RemoteItem> {
  const from = locate(source)
  const to = locate({ ...target, type: source.type })
  if (source.type !== 'directory') return objectItem(to.bucket, await one(from, to))
  if (source.path === target.path || isDescendant(target.path, source.path)) throw new BackendError('invalid-argument', 'A folder cannot be moved or copied into itself', { path: target.path })
  const folder: PathRef = { path: target.path, type: 'directory' }
  if (!options.overwrite) {
    const existing = await stat(api, folder, options).catch((e: unknown) => { if (toBackendError(e).code === 'not-found') return undefined; throw e })
    if (existing) throw new BackendError('conflict', 'The folder already exists', { path: target.path })
  }
  let found = false
  for await (const keys of folderKeys(api, from, options.signal)) {
    found ||= keys.length > 0
    await mapLimit(keys, PARALLEL, key => one({ bucket: from.bucket, key }, { bucket: to.bucket, key: to.key + key.slice(from.key.length) }))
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
    run: (source, target, options = {}) => transfer(api, source, target, options, (from, to) => moveObject(api, from, to, options)),
  }
}
