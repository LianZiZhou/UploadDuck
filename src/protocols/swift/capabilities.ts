import type { HttpClient } from '../../core/net/http.ts'
import { isCanceled } from '../../core/errors.ts'

export type TempUrlDigest = 'sha1' | 'sha256' | 'sha512'
/** Features announced by `GET /info`. Without the document only the basic API and large objects are assumed. */
export interface Capabilities {
  /** False when the provider hides the document. */
  known: boolean
  maxFileSize: number
  /** Largest `limit` in listings of a container and of the account. */
  listingLimit?: number
  accountLimit?: number
  policies: { name: string; default: boolean }[]
  /** Largest number of segments in one manifest and the smallest size of all but the last one. */
  slo?: { maxSegments: number; minSize: number }
  /** Listings report the ETag of large objects separately, so that `hash` of a manifest can be recognised. */
  sloEtag: boolean
  /** Objects per bulk delete request. */
  bulkDelete?: number
  tempUrl?: TempUrlDigest[]
  /** `X-Versions-Enabled` */
  objectVersioning: boolean
  /** `X-Versions-Location` */
  versionsLocation: boolean
}

/** Limit of a single upload unless configured otherwise. */
const MAX_FILE_SIZE = 5 * 1024 ** 3
const DIGESTS: TempUrlDigest[] = ['sha256', 'sha512', 'sha1']

export const UNKNOWN: Capabilities = {
  known: false, maxFileSize: MAX_FILE_SIZE, policies: [], slo: { maxSegments: 1000, minSize: 1024 ** 2 }, sloEtag: false,
  tempUrl: ['sha1'], objectVersioning: false, versionsLocation: false,
}

interface Info {
  swift?: { version?: string; max_file_size?: number; container_listing_limit?: number; account_listing_limit?: number; policies?: { name: string; default?: boolean }[] }
  slo?: { max_manifest_segments?: number; min_segment_size?: number }
  bulk_delete?: { max_deletes_per_request?: number }
  tempurl?: { allowed_digests?: string[] }
  object_versioning?: object
  versioned_writes?: { allowed_flags?: string[] }
}

export function parseInfo(info: Info): Capabilities {
  const [major = 0, minor = 0] = (info.swift?.version ?? '').split('.').map(Number)
  const { swift = {} } = info
  // Clusters that announce the middleware without a list only know SHA-1.
  const digests = info.tempurl && (info.tempurl.allowed_digests ? DIGESTS.filter(d => info.tempurl!.allowed_digests!.includes(d)) : ['sha1' as const])
  return {
    known: true,
    maxFileSize: Math.min(swift.max_file_size ?? MAX_FILE_SIZE, MAX_FILE_SIZE),
    ...(swift.container_listing_limit && { listingLimit: swift.container_listing_limit }),
    ...(swift.account_listing_limit && { accountLimit: swift.account_listing_limit }),
    policies: (swift.policies ?? []).map(p => ({ name: p.name, default: p.default === true })),
    ...(info.slo && { slo: { maxSegments: info.slo.max_manifest_segments ?? 1000, minSize: Math.max(info.slo.min_segment_size ?? 1, 1) } }),
    sloEtag: major > 2 || major === 2 && minor >= 19,
    ...(info.bulk_delete && { bulkDelete: info.bulk_delete.max_deletes_per_request ?? 1000 }),
    ...(digests?.length && { tempUrl: digests }),
    objectVersioning: !!info.object_versioning,
    versionsLocation: !!info.versioned_writes && (info.versioned_writes.allowed_flags ?? ['x-versions-location']).includes('x-versions-location'),
  }
}

/** `https://host/v1/AUTH_a` -> `https://host/info` */
export async function readCapabilities(http: HttpClient, storageUrl: string, signal?: AbortSignal): Promise<Capabilities> {
  const url = new URL(storageUrl)
  url.pathname = url.pathname.replace(/\/v1(\.0)?(\/.*)?$/, '') + '/info'
  try {
    const info = await http.json<Info | undefined>({ url, noAuth: true, retries: 0, timeout: 10_000, headers: { accept: 'application/json' }, ...(signal && { signal }) })
    return info?.swift || info?.slo || info?.tempurl ? parseInfo(info) : UNKNOWN
  } catch (e) {
    if (isCanceled(e)) throw e
    http.context.log.info('Storage service does not announce its features', { reason: String(e) })
    return UNKNOWN
  }
}
