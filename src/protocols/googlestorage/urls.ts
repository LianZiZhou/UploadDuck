import { sign } from 'node:crypto'
import type { OpOptions, PathRef, RemoteItem, ShareFeature, ShareOptions, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { encodePath } from '../../core/util/paths.ts'
import { GOOG4, MAX_PRESIGN_SECONDS, presignV4 } from '../s3/signer.ts'
import { AUTHENTICATED, EVERYONE, grantRead } from './acl.ts'
import { isBucket, locate, locateObject } from './api.ts'
import type { StorageApi } from './api.ts'
import type { ServiceAccount } from './auth.ts'

const HOUR = 3600
const DAY = 24 * HOUR

/** V4 signature with the RSA key of a service account. */
export function signUrl(account: ServiceAccount, url: URL, expires: number, options: { method?: string; headers?: Record<string, string>; date?: Date; payloadHash?: string } = {}): URL {
  const { method = 'GET', headers, date, payloadHash } = options
  return presignV4({ method, url, ...(headers && { headers }) }, {
    credentials: { accessKeyId: account.email, secretAccessKey: '' }, region: 'auto', service: 'storage', expires,
    dialect: { ...GOOG4, algorithm: 'GOOG4-RSA-SHA256' }, signString: s => sign('sha256', Buffer.from(s), account.key).toString('hex'),
    ...(date && { date }), ...(payloadHash && { payloadHash }),
  })
}

/** `/<bucket>/<name of the object>` */
function objectPath(item: PathRef): string { const { bucket, key } = locate(item); return key ? `/${bucket}/${key}` : `/${bucket}` }
/** Browsers resolve `..` in an address, which would then lead to another file. */
const isAddressable = (path: string): boolean => !path.split('/').some(s => s === '.' || s === '..')
const publicUrl = (api: StorageApi, path: string): string => api.origin + encodePath(path)

function lifetime(seconds: number): string {
  const [count, unit] = seconds % DAY === 0 && seconds > DAY ? [seconds / DAY, 'day'] : seconds % HOUR === 0 ? [seconds / HOUR, 'hour'] : [Math.ceil(seconds / 60), 'minute']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

function requireAddress(item: PathRef): void {
  if (!isAddressable(objectPath(item))) throw new BackendError('invalid-filename', 'There is no web address for names with segments that consist of dots', { path: item.path })
}

function signedEntry(api: StorageApi, account: ServiceAccount, item: PathRef, wanted: number): UrlEntry {
  requireAddress(item)
  const seconds = Math.max(1, Math.min(MAX_PRESIGN_SECONDS, Math.floor(wanted)))
  const { bucket } = locateObject(item)
  const url = new URL(publicUrl(api, objectPath(item)))
  const userProject = api.billedProject([bucket])
  if (item.versionId) url.searchParams.set('generation', item.versionId)
  if (userProject) url.searchParams.set('userProject', userProject)
  return { kind: 'signed', url: signUrl(account, url, seconds).href, label: `Pre-Signed URL (expires in ${lifetime(seconds)})`, expires: Date.now() + seconds * 1000 }
}

/** Signed URLs need the key of a service account; the token of a user cannot sign. */
export async function urls(api: StorageApi, item: RemoteItem, { signal }: OpOptions = {}): Promise<UrlEntry[]> {
  if (signal?.aborted) throw new BackendError('canceled')
  if (item.path === '/') return []
  const path = objectPath(item), { bucket } = locate(item)
  const { account } = api.tokens
  const provider: UrlEntry = { kind: 'provider', url: `gs://${path.slice(1)}`, label: 'Google Storage URI' }
  if (!isAddressable(path)) return [provider]
  const entries: UrlEntry[] = [{ kind: 'web', url: publicUrl(api, path), label: 'HTTPS URL' }, provider]
  // Such buckets can be served as website at their own domain.
  if (bucket.includes('.')) entries.push({ kind: 'origin', url: `http://${encodePath(path.slice(1))}`, label: 'Website URL' })
  if (item.type !== 'file' || isBucket(item)) return entries
  entries.push({ kind: 'authenticated', url: `https://storage.cloud.google.com${encodePath(path)}`, label: 'Authenticated URL' })
  if (account) {
    const preferred = api.context.options.getNumber('googlestorage.url.expire.seconds', DAY)
    for (const seconds of new Set([HOUR, preferred, MAX_PRESIGN_SECONDS])) entries.push(signedEntry(api, account, item, seconds))
  }
  return entries
}

/** Sharing lets everybody read the file permanently. Links that expire are signed instead. */
export function shareFeature(api: StorageApi): ShareFeature {
  const { account } = api.tokens
  return {
    password: false,
    maxDays: { download: account ? MAX_PRESIGN_SECONDS / DAY : 0 },
    download: {
      supported: item => item.type === 'file' && !item.versionId,
      async create(item: PathRef, { expires, recipient = EVERYONE, password, signal }: ShareOptions = {}) {
        if (password) throw new BackendError('unsupported', 'Google Cloud Storage does not support passwords for links')
        if (expires !== undefined) {
          if (!account) throw new BackendError('unsupported', 'Only a service account can create links that expire')
          return signedEntry(api, account, item, (expires - Date.now()) / 1000)
        }
        requireAddress(item)
        const { bucket } = locateObject(item), path = objectPath(item)
        const grant = () => grantRead(api, item, recipient, signal)
        await api.withAcl(bucket, grant, async () => {
          throw new BackendError('unsupported', 'The bucket uses uniform bucket-level access, so single files cannot be shared. Change the permissions of the bucket, or use a signed URL of a service account.', { path: item.path })
        }).catch((e: unknown) => { throw toBackendError(e) })
        return recipient === AUTHENTICATED
          ? { kind: 'authenticated', url: `https://storage.cloud.google.com${encodePath(path)}`, label: 'Authenticated URL' }
          : { kind: 'share', url: publicUrl(api, path), label: 'Public URL' }
      },
    },
    recipients: async () => [{ id: EVERYONE, label: 'Everyone' }, { id: AUTHENTICATED, label: 'Google Account Holders' }],
  }
}
