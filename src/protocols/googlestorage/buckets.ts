import type { CdnDistribution, CdnFeature, LifecycleFeature, LocationFeature, LoggingFeature, MkdirOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { toBackendError } from '../../core/errors.ts'
import { encodeRfc3986 } from '../../core/util/paths.ts'
import { grantRole, isDenied, predefinedAcl } from './acl.ts'
import { BUCKETS, bucketUrl, createdSince, locate, withSignal } from './api.ts'
import type { StorageApi } from './api.ts'
import { bucketItem } from './items.ts'
import { bucketNames } from './list.ts'
import { REGIONS } from './regions.ts'
import { BUCKET_FIELDS, STORAGE_CLASSES } from './types.ts'
import type { BucketResource, LifecycleRule } from './types.ts'

const DEFAULT_LOCATION = 'US'
/** Group that Cloud Storage uses to write access logs. */
const LOG_WRITER = 'group:cloud-storage-analytics@google.com'

async function readBucket(api: StorageApi, bucket: string, fields: string, signal?: AbortSignal): Promise<BucketResource> {
  return api.json<BucketResource>({ url: bucketUrl(bucket), query: { fields }, buckets: [bucket], ...withSignal(signal) })
}

/** `metageneration` makes the server reject the change when the bucket was changed since it was read. */
export async function patchBucket(api: StorageApi, bucket: string, json: Partial<BucketResource>, signal?: AbortSignal, metageneration?: string): Promise<void> {
  await api.send({ method: 'PATCH', url: bucketUrl(bucket), json, query: { ifMetagenerationMatch: metageneration, fields: 'name' }, buckets: [bucket], ...(metageneration && { retries: 0 }), ...withSignal(signal) })
}

export async function createBucket(api: StorageApi, volume: PathRef, options: MkdirOptions, hostRegion?: string): Promise<RemoteItem> {
  const preferences = api.context.options
  // Access control lists only exist without uniform bucket-level access, so a default one asks for the older model.
  const acl = preferences.getString('googlestorage.acl.default', '')
  const { bucket: name } = locate(volume)
  const create = () => api.json<BucketResource>({
    method: 'POST', url: BUCKETS, retries: 0, ...withSignal(options.signal),
    query: { project: api.project, predefinedAcl: acl ? predefinedAcl(acl, true) : undefined, fields: BUCKET_FIELDS },
    json: {
      name,
      location: options.region || hostRegion || preferences.getString('googlestorage.location', DEFAULT_LOCATION),
      storageClass: options.storageClass || preferences.getString('googlestorage.storageclass', 'STANDARD'),
      iamConfiguration: { uniformBucketLevelAccess: { enabled: !acl } },
    },
  })
  return bucketItem(api.learn(await api.once(create, async started => {
    const response = await api.request({ url: bucketUrl(name), query: { fields: BUCKET_FIELDS }, buckets: [name], ...withSignal(options.signal) })
    const found = await response.json<BucketResource>()
    return createdSince(started, response, found.timeCreated) ? found : undefined
  }, options.signal)))
}

export function locationFeature(api: StorageApi, regions: string[] | undefined, hostRegion?: string): LocationFeature {
  const options = regions?.length ? regions.map(id => REGIONS.find(r => r.id === id.toUpperCase()) ?? { id, label: id }) : REGIONS
  const wanted = hostRegion || api.context.options.getString('googlestorage.location', DEFAULT_LOCATION)
  return {
    options: () => options,
    // Google writes regions in lower case in most places.
    defaultRegion: options.find(o => o.id.toUpperCase() === wanted.toUpperCase())?.id ?? wanted,
    get: async (volume, { signal } = {}) => (await readBucket(api, locate(volume).bucket, 'location', signal)).location,
  }
}

// ---- lifecycle

/** Only rules of this simple form can be shown. All others are kept as they are. */
function ageOf(rule: LifecycleRule, type: string): number | undefined {
  const { age, ...others } = rule.condition
  return rule.action.type === type && typeof age === 'number' && Object.keys(others).length === 0 ? age : undefined
}

export function lifecycleFeature(api: StorageApi): LifecycleFeature {
  return {
    transitionClasses: STORAGE_CLASSES.filter(c => ['NEARLINE', 'COLDLINE', 'ARCHIVE'].includes(c.id)),
    async get(volume, { signal } = {}) {
      const rules = (await readBucket(api, locate(volume).bucket, 'lifecycle', signal)).lifecycle?.rule ?? []
      const transition = rules.find(r => ageOf(r, 'SetStorageClass') !== undefined)
      const expiration = rules.find(r => ageOf(r, 'Delete') !== undefined)
      return {
        ...(transition && { transitionDays: ageOf(transition, 'SetStorageClass')!, ...(transition.action.storageClass && { transitionClass: transition.action.storageClass }) }),
        ...(expiration && { expirationDays: ageOf(expiration, 'Delete')! }),
      }
    },
    async set(volume, { transitionDays, transitionClass = 'NEARLINE', expirationDays }, { signal } = {}) {
      const { bucket } = locate(volume)
      await api.repeat(async () => {
        const { lifecycle, metageneration } = await readBucket(api, bucket, 'lifecycle,metageneration', signal)
        const rule = (lifecycle?.rule ?? []).filter(r => ageOf(r, 'SetStorageClass') === undefined && ageOf(r, 'Delete') === undefined)
        if (transitionDays !== undefined) rule.push({ action: { type: 'SetStorageClass', storageClass: transitionClass }, condition: { age: transitionDays } })
        if (expirationDays !== undefined) rule.push({ action: { type: 'Delete' }, condition: { age: expirationDays } })
        await patchBucket(api, bucket, { lifecycle: rule.length ? { rule } : null }, signal, metageneration)
      }, signal)
    },
  }
}

// ---- access logs

export function loggingFeature(api: StorageApi): LoggingFeature {
  return {
    async get(volume, { signal } = {}) {
      const { logging } = await readBucket(api, locate(volume).bucket, 'logging', signal)
      return {
        enabled: Boolean(logging?.logBucket),
        ...(logging?.logBucket && { target: logging.logBucket }), ...(logging?.logObjectPrefix && { prefix: logging.logObjectPrefix }),
      }
    },
    async set(volume, { enabled, target, prefix }, { signal } = {}) {
      const { bucket } = locate(volume)
      if (!enabled) return patchBucket(api, bucket, { logging: null }, signal)
      const logBucket = target || bucket
      try {
        await grantRole(api, logBucket, 'roles/storage.objectCreator', LOG_WRITER, signal)
      } catch (e) {
        // Somebody else may have granted it already; the setting itself is worth trying.
        if (!isDenied(e)) throw e
        api.context.log.warn('Cannot allow Cloud Storage to write access logs', { bucket: logBucket, reason: toBackendError(e).message })
      }
      await patchBucket(api, bucket, { logging: { logBucket, ...(prefix && { logObjectPrefix: prefix }) } }, signal)
    },
    targets: (_volume, { signal } = {}) => bucketNames(api, signal),
  }
}

// ---- static website

/** Buckets named like a domain are served at that domain, which has to point to Google with a CNAME record. */
const websiteUrl = (api: StorageApi, bucket: string): string => bucket.includes('.') ? `http://${bucket}/` : `${api.origin}/${encodeRfc3986(bucket)}/`

export function websiteFeature(api: StorageApi): CdnFeature {
  const describe = (bucket: string, website: BucketResource['website']): CdnDistribution => ({
    method: 'website', enabled: Boolean(website), status: website ? 'Deployed' : 'Disabled', origin: `${bucket}.storage.googleapis.com`,
    url: websiteUrl(api, bucket), cnames: [],
    ...(website?.mainPageSuffix && { indexDocument: website.mainPageSuffix }), ...(website?.notFoundPage && { errorDocument: website.notFoundPage }),
  })
  return {
    name: 'Google Cloud Storage', methods: () => ['website'], supports: { index: true, cname: false, logging: false, analytics: false },
    async read(volume, _method, { signal } = {}) {
      const { bucket } = locate(volume)
      return describe(bucket, (await readBucket(api, bucket, 'website', signal)).website)
    },
    async write(volume, { enabled, indexDocument, errorDocument }, { signal } = {}) {
      const { bucket } = locate(volume)
      // A patch keeps what it does not name, so a page is removed explicitly.
      const website = enabled ? { mainPageSuffix: indexDocument || (errorDocument ? null : 'index.html'), notFoundPage: errorDocument || null } : null
      await api.send({ method: 'PATCH', url: bucketUrl(bucket), json: { website }, query: { fields: 'name' }, buckets: [bucket], ...withSignal(signal) })
      return describe(bucket, (await readBucket(api, bucket, 'website', signal)).website)
    },
  }
}
