import type { Choice } from '../../core/contracts/index.ts'

/** Resources of the Cloud Storage JSON API v1, reduced to what is used here. 64 bit integers are strings. */

export interface AccessControl { entity: string; role: string; email?: string; domain?: string }

/** Properties of an object that a client can set and that a copy has to repeat. */
export interface ObjectSettings {
  contentType?: string
  contentEncoding?: string
  contentDisposition?: string
  contentLanguage?: string
  cacheControl?: string
  metadata?: Record<string, string>
  /** RFC 3339. Holds the modification date of the file. */
  customTime?: string
  storageClass?: string
  acl?: AccessControl[]
}
export interface ObjectResource extends ObjectSettings {
  name: string
  size?: string
  generation?: string
  metageneration?: string
  etag?: string
  /** Base64. Missing for objects that were composed or uploaded in parts. */
  md5Hash?: string
  /** Base64 of the big-endian value. */
  crc32c?: string
  timeCreated?: string
  updated?: string
  /** Present on noncurrent versions only. */
  timeDeleted?: string
  kmsKeyName?: string
  owner?: { entity?: string }
}
export interface ObjectList { items?: ObjectResource[]; prefixes?: string[]; nextPageToken?: string }
export interface RewriteResponse { done: boolean; rewriteToken?: string; resource?: ObjectResource }

export interface LifecycleRule { action: { type: string; storageClass?: string }; condition: Record<string, unknown> }
export interface BucketResource {
  name: string
  metageneration?: string
  timeCreated?: string
  updated?: string
  location?: string
  storageClass?: string
  acl?: AccessControl[]
  iamConfiguration?: { uniformBucketLevelAccess?: { enabled?: boolean } }
  versioning?: { enabled?: boolean } | null
  logging?: { logBucket?: string; logObjectPrefix?: string } | null
  lifecycle?: { rule?: LifecycleRule[] } | null
  website?: { mainPageSuffix?: string; notFoundPage?: string } | null
}
export interface BucketList { items?: BucketResource[]; nextPageToken?: string }

export interface PolicyBinding { role: string; members: string[]; condition?: { title?: string; expression?: string } }
export interface Policy { version?: number; etag?: string; bindings?: PolicyBinding[] }

export const STORAGE_CLASSES: Choice[] = [
  { id: 'STANDARD', label: 'Standard Storage' }, { id: 'NEARLINE', label: 'Nearline Storage' },
  { id: 'COLDLINE', label: 'Coldline Storage' }, { id: 'ARCHIVE', label: 'Archive Storage' },
  { id: 'MULTI_REGIONAL', label: 'Multi-Regional Storage' }, { id: 'REGIONAL', label: 'Regional Storage' },
]

/** `fields` selectors: listings shrink to a fraction, and nothing is requested that needs more permissions. */
export const OBJECT_FIELDS = 'name,size,generation,metageneration,etag,md5Hash,crc32c,timeCreated,updated,timeDeleted,contentType,contentEncoding,contentDisposition,contentLanguage,cacheControl,metadata,customTime,storageClass,kmsKeyName'
export const BUCKET_FIELDS = 'name,metageneration,timeCreated,updated,location,storageClass,iamConfiguration/uniformBucketLevelAccess/enabled'
