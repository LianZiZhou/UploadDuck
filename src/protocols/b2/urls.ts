import type { OpOptions, PathRef, RemoteItem, ShareFeature, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { encodeRfc3986, encodePath, isRoot, keyOf, volumeOf } from '../../core/util/paths.ts'
import { urlById, urlByName } from './download.ts'
import { hasDotSegment } from './encoding.ts'
import { locate } from './files.ts'
import type { B2Services } from './services.ts'

const DAY = 86_400
/** Seconds; B2 does not authorize downloads for longer. */
const MAX_VALIDITY = 7 * DAY

/** Tokens are bound to a name (strictly speaking to all names that start with it), not to a version. */
function sharable(item: PathRef): boolean {
  return item.type === 'file' && item.versionId === undefined && !hasDotSegment(keyOf(item.path))
}

async function authorizedUrl(b2: B2Services, item: PathRef, seconds: number, signal?: AbortSignal): Promise<{ url: string; expires: number }> {
  const { bucket, key } = locate(item)
  const expires = Date.now() + seconds * 1000
  const { authorizationToken } = await b2.client.call<{ authorizationToken: string }>('b2_get_download_authorization', {
    bucketId: await b2.buckets.id(bucket, signal), fileNamePrefix: key, validDurationInSeconds: seconds,
  }, { ...(signal && { signal }) })
  return { url: `${urlByName(b2.client, bucket, key)}?Authorization=${encodeRfc3986(authorizationToken)}`, expires }
}

function s3Url(b2: B2Services, bucket: string, key: string): string | undefined {
  const { s3ApiUrl } = b2.client.authorization
  // Buckets from before May 2020 are not available through the S3 API.
  if (!s3ApiUrl || b2.buckets.known(bucket)?.options?.includes('s3') === false) return undefined
  const url = new URL(s3ApiUrl)
  // The wildcard certificate does not cover names with dots.
  const virtualHost = /^[a-z0-9-]+$/.test(bucket)
  return `${url.protocol}//${virtualHost ? `${bucket}.` : ''}${url.host}/${virtualHost ? '' : `${bucket}/`}${encodePath(key)}`
}

export async function urls(b2: B2Services, item: RemoteItem, { signal }: OpOptions = {}): Promise<UrlEntry[]> {
  throwIfAborted(signal)
  if (isRoot(item)) return []
  const bucket = volumeOf(item.path)!
  const key = keyOf(item.path)
  if (item.versionId !== undefined) return item.attributes.deleteMarker || item.attributes.incompleteUpload ? [] : [{ kind: 'provider', label: 'Native URL', url: urlById(b2.client, item.versionId) }]
  if (hasDotSegment(key)) return []
  const type = b2.buckets.known(bucket)?.bucketType
  const s3 = s3Url(b2, bucket, key)
  const entries: UrlEntry[] = [
    // Browsers cannot open files of private buckets.
    { kind: type === 'allPrivate' ? 'provider' : 'web', label: 'Friendly URL', url: urlByName(b2.client, bucket, key) },
    ...(s3 ? [{ kind: 'provider', label: 'S3 URL', url: s3 } as const] : []),
  ]
  if (type === 'allPublic' || !b2.client.can('shareFiles') || !sharable(item)) return entries
  const signed = await Promise.all([1, 7].map(async (days): Promise<UrlEntry> => ({
    kind: 'signed', label: `Authorized URL (expires in ${days === 1 ? '24 hours' : `${days} days`})`, ...await authorizedUrl(b2, item, days * DAY, signal),
  })))
  return [...entries, ...signed]
}

export function shareFeature(b2: B2Services): ShareFeature {
  return {
    password: false,
    maxDays: { download: MAX_VALIDITY / DAY },
    download: {
      supported: sharable,
      async create(item, { password, expires, signal } = {}) {
        throwIfAborted(signal)
        if (password) throw new BackendError('unsupported', 'B2 does not support passwords for shared files', { path: item.path })
        const seconds = expires === undefined ? MAX_VALIDITY : Math.floor((expires - Date.now()) / 1000)
        return { kind: 'share', label: 'Authorized URL', ...await authorizedUrl(b2, item, Math.min(Math.max(seconds, 1), MAX_VALIDITY), signal) }
      },
    },
  }
}
