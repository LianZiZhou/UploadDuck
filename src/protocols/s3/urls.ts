import type { OpOptions, PathRef, RemoteItem, ShareFeature, UrlEntry } from '../../core/contracts/index.ts'
import { encodePath, isFolder, isRoot, keyOf } from '../../core/util/paths.ts'
import { publish } from './acl.ts'
import { bucketOf, isBucket, versionQuery } from './objects.ts'
import type { S3Session } from './session.ts'

const HOUR = 3600
const DAY = 24 * HOUR

function duration(seconds: number): string {
  const names: [number, string][] = [[30 * DAY, 'month'], [7 * DAY, 'week'], [DAY, 'day'], [HOUR, 'hour'], [60, 'minute'], [1, 'second']]
  // One day is called 24 hours, as in the documentation.
  const [unit, name] = names.find(([u]) => seconds % u === 0 && !(u === DAY && seconds === DAY))!
  const n = seconds / unit
  return `${n} ${name}${n === 1 ? '' : 's'}`
}

function keyIn(item: PathRef): string { return isBucket(item) ? '' : keyOf(item.path) + (isFolder(item) ? '/' : '') }

/** Seconds a link can be valid: links signed with temporary credentials end with them. */
async function lifetime(s: S3Session, signal?: AbortSignal): Promise<{ limit: number; session: boolean }> {
  const { expiresAt, sessionToken } = (await s.credentials?.get(signal)) ?? {}
  const left = expiresAt === undefined ? Infinity : Math.max(1, Math.floor((expiresAt - s.now().getTime()) / 1000))
  return { limit: Math.min(s.maxPresignSeconds, left > 60 ? Math.floor(left / 60) * 60 : left), session: !!sessionToken && expiresAt === undefined }
}

async function signed(s: S3Session, file: PathRef, seconds: number, { limit, session }: Awaited<ReturnType<typeof lifetime>>, signal?: AbortSignal): Promise<UrlEntry> {
  const expires = Math.min(seconds, limit)
  const url = await s.presign({ bucket: bucketOf(file), key: keyOf(file.path), ...(file.versionId !== undefined && { query: versionQuery(file)! }), ...(signal && { signal }) }, expires)
  return { kind: 'signed', url, label: `Pre-Signed URL (expires in ${duration(expires)}${session ? ' or with the session' : ''})`, expires: Date.now() + expires * 1000 }
}

export async function urls(s: S3Session, item: RemoteItem, options: OpOptions = {}): Promise<UrlEntry[]> {
  if (isRoot(item)) return []
  const entries: UrlEntry[] = []
  const key = keyIn(item)
  const file = !isFolder(item) && !isBucket(item) && item.fileId === undefined && !item.attributes.deleteMarker
  const current = item.versionId === undefined
  if (s.host.webUrl && current) entries.push({ kind: 'web', url: s.host.webUrl.replace(/\/+$/, '') + '/' + encodePath(key), label: 'Web URL' })
  const url = s.publicUrl(bucketOf(item), key)
  if (current) {
    entries.push({ kind: 'web', url: url.href, label: `${url.protocol === 'https:' ? 'HTTPS' : 'HTTP'} URL` })
    if (url.protocol === 'https:' && !url.port) entries.push({ kind: 'web', url: url.href.replace(/^https/, 'http'), label: 'HTTP URL' })
  }
  entries.push({ kind: 'provider', url: `s3://${bucketOf(item)}/${encodePath(key)}`, label: 'S3 URL' })
  if (file && s.credentials) {
    const preferred = Math.floor(s.options.getNumber('s3.url.expire.seconds', DAY))
    const life = await lifetime(s, options.signal)
    const choices = new Set([HOUR, DAY, 7 * DAY, ...(s.legacySignature ? [30 * DAY] : []), ...(preferred > 0 ? [preferred] : [])].map(seconds => Math.min(seconds, life.limit)))
    for (const seconds of [...choices].sort((a, b) => a - b)) entries.push(await signed(s, item, seconds, life, options.signal))
  }
  return entries
}

export function shareFeature(s: S3Session): ShareFeature {
  return {
    password: false,
    // Temporary credentials can end earlier; the finished link tells when.
    ...(Number.isFinite(s.maxPresignSeconds) && { maxDays: { download: Math.floor(s.maxPresignSeconds / DAY) } }),
    download: {
      supported: item => !isFolder(item) && !isBucket(item) && !isRoot(item) && item.fileId === undefined,
      async create(item, options = {}) {
        if (options.expires !== undefined) return signed(s, item, Math.max(1, Math.round((options.expires - Date.now()) / 1000)), await lifetime(s, options.signal), options.signal)
        await publish(s, item, options)
        return { kind: 'share', url: s.publicUrl(bucketOf(item), keyOf(item.path)).href, label: 'Public URL' }
      },
    },
  }
}
