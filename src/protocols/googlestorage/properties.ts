import type { ChecksumAlgorithm, Checksum, MetadataFeature, OpOptions, PathRef, StorageClassFeature, TimestampFeature, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { bucketUrl, isBucket, locate, locateObject, objectUrl, withSignal } from './api.ts'
import type { StorageApi } from './api.ts'
import { patchBucket } from './buckets.ts'
import { rewrite } from './copy.ts'
import { HEADER_NAMES, metadataOf, propertyOf, settingsOf, toHex } from './items.ts'
import { getObject, versions } from './list.ts'
import { STORAGE_CLASSES } from './types.ts'
import type { BucketResource, ObjectResource } from './types.ts'

/** `unchanged` makes the server reject the change when the object or its properties were replaced since they were read. */
async function patchObject(api: StorageApi, item: PathRef, json: Record<string, unknown>, unchanged: ObjectResource | undefined, signal?: AbortSignal): Promise<void> {
  const { bucket, key } = locateObject(item)
  await api.send({
    method: 'PATCH', url: objectUrl({ bucket, key }), json, buckets: [bucket], ...(unchanged && { retries: 0 }), ...withSignal(signal),
    query: { generation: item.versionId, ifGenerationMatch: item.versionId ? undefined : unchanged?.generation, ifMetagenerationMatch: unchanged?.metageneration, fields: 'name' },
  })
}

export function metadataFeature(api: StorageApi): MetadataFeature {
  const read = (item: PathRef, signal?: AbortSignal) => { const { bucket, key } = locateObject(item); return getObject(api, bucket, key, item.versionId, signal) }
  return {
    get: async (item, { signal } = {}) => metadataOf(await read(item, signal)),
    async set(item, metadata, { signal } = {}) {
      const wanted = settingsOf(metadata)
      await api.repeat(async () => {
        const current = await read(item, signal)
        // A patch only changes what it names; null removes a property.
        const removed = Object.keys(current.metadata ?? {}).filter(k => !Object.hasOwn(wanted.metadata ?? {}, k)).map(k => [k, null] as const)
        const headers = HEADER_NAMES.map(propertyOf).filter(p => (wanted[p] ?? '') !== (current[p] ?? '')).map(p => [p, wanted[p] || null] as const)
        await patchObject(api, item, { ...Object.fromEntries(headers), metadata: { ...Object.fromEntries(removed), ...wanted.metadata } }, current, signal)
      }, signal)
    },
    suggestions: [...HEADER_NAMES],
  }
}

export function timestampFeature(api: StorageApi): TimestampFeature {
  return {
    async set(item, { modified }, { signal } = {}) {
      if (modified === undefined) return
      const target = locateObject(item)
      const customTime = new Date(modified).toISOString()
      try {
        await patchObject(api, item, { customTime }, undefined, signal)
      } catch (e) {
        if (toBackendError(e).code !== 'invalid-argument' || item.versionId) throw e
        // The date cannot be set back, except by writing the object again.
        const current = await getObject(api, target.bucket, target.key, undefined, signal)
        if (!current.customTime || Date.parse(current.customTime) <= modified) throw e
        await rewrite(api, target, target, { changes: { customTime }, ...withSignal(signal) })
      }
    },
  }
}

export function storageClassFeature(api: StorageApi): StorageClassFeature {
  const get = async (item: PathRef, { signal }: OpOptions = {}): Promise<string | undefined> => {
    const { bucket, key } = locate(item)
    if (key) return (await getObject(api, bucket, key, item.versionId, signal)).storageClass
    return (await api.json<BucketResource>({ url: bucketUrl(bucket), query: { fields: 'storageClass' }, buckets: [bucket], ...withSignal(signal) })).storageClass
  }
  return {
    options: () => STORAGE_CLASSES, get,
    async set(item, storageClass, options = {}) {
      const target = locate(item)
      if (isBucket(item)) return patchBucket(api, target.bucket, { storageClass }, options.signal)
      if (item.versionId) throw new BackendError('unsupported', 'The storage class of previous versions cannot be changed', { path: item.path })
      // Rewriting is charged, and also counts as early deletion in the classes with a minimum storage duration.
      if (await get(item, options) !== storageClass) await rewrite(api, target, target, { changes: { storageClass }, ...withSignal(options.signal) })
    },
  }
}

export function versioningFeature(api: StorageApi): VersioningFeature {
  return {
    config: {
      async get(volume, { signal } = {}) {
        const { bucket } = locate(volume)
        const { versioning } = await api.json<BucketResource>({ url: bucketUrl(bucket), query: { fields: 'versioning' }, buckets: [bucket], ...withSignal(signal) })
        return { enabled: versioning?.enabled ?? false }
      },
      set: (volume, { enabled }, { signal } = {}) => patchBucket(api, locate(volume).bucket, { versioning: { enabled } }, signal),
    },
    versions: (file, options) => versions(api, file, options),
    async revert(version, { signal } = {}) {
      if (!version.versionId) throw new BackendError('invalid-argument', 'No version given', { path: version.path })
      const target = locateObject(version)
      await rewrite(api, target, target, { generation: version.versionId, ...withSignal(signal) })
    },
    deletable: true,
  }
}

/** Checksum stored by the server. Objects that were uploaded in parts only have a CRC-32C. */
export async function checksum(api: StorageApi, file: PathRef, algorithm?: ChecksumAlgorithm, { signal }: OpOptions = {}): Promise<Checksum | undefined> {
  const { bucket, key } = locateObject(file)
  const { md5Hash, crc32c } = await getObject(api, bucket, key, file.versionId, signal)
  if (md5Hash && (algorithm ?? 'md5') === 'md5') return { algorithm: 'md5', hash: toHex(md5Hash) }
  return crc32c && (algorithm ?? 'crc32c') === 'crc32c' ? { algorithm: 'crc32c', hash: toHex(crc32c) } : undefined
}
