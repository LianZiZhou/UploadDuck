import { createHmac } from 'node:crypto'
import type { UrlEntry } from '../../core/contracts/index.ts'
import { toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import type { TempUrlDigest } from './capabilities.ts'
import { largeObjectKind } from './headers.ts'
import type { ObjectPlace, Place, SwiftStore } from './store.ts'

export interface TempUrl { method: 'GET' | 'PUT' | 'HEAD' | 'POST' | 'DELETE'; /** Unix seconds. */ expires: number; /** Decoded path from `/v1/` on. */ path: string; key: string | Buffer; digest: TempUrlDigest }

/** Signature of the TempURL middleware: hexadecimal, or `sha512:<base64>` where hexadecimal would be too long. */
export function tempUrlSignature({ method, expires, path, key, digest }: TempUrl): string {
  const hmac = createHmac(digest, key).update(`${method}\n${expires}\n${path}`)
  return digest === 'sha512' ? 'sha512:' + hmac.digest('base64url').padEnd(88, '=') : hmac.digest('hex')
}

export function signUrl(url: string, options: Omit<TempUrl, 'path'>): string {
  const path = decodeURIComponent(new URL(url).pathname)
  // Gateways may put a prefix in front of the API version that the storage service does not see.
  const start = path.search(/\/v1(\.0)?\//)
  const signature = tempUrlSignature({ ...options, path: start > 0 ? path.slice(start) : path })
  return `${url}?temp_url_sig=${encodeURIComponent(signature)}&temp_url_expires=${options.expires}`
}

/** Secret from the account or the container. The latter does not open the segments of large objects in another container. */
async function secretKey(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<Buffer | undefined> {
  const read = async (target: Place, owner: string): Promise<Buffer | undefined> => {
    let headers: HttpResponse
    try { headers = await store.headers(target, signal) } catch (e) {
      if (!['access-denied', 'not-found'].includes(toBackendError(e).code)) throw e
      return undefined
    }
    const value = headers.header(`x-${owner}-meta-temp-url-key`) || headers.header(`x-${owner}-meta-temp-url-key-2`)
    // The server signs with the bytes of the header.
    return value ? Buffer.from(value, 'latin1') : undefined
  }
  const account = await read({ region: place.region }, 'account')
  const container = account ?? await read({ region: place.region, container: place.container }, 'container')
  if (account || !container) return account
  const object = await store.head(place, signal)
  return object && largeObjectKind(object) ? undefined : container
}

const HOUR = 3600
const LIFETIMES: [seconds: number, label: string][] = [[HOUR, '1 hour'], [24 * HOUR, '24 hours'], [7 * 24 * HOUR, '7 days'], [30 * 24 * HOUR, '30 days'], [365 * 24 * HOUR, '1 year']]

/** Temporary URLs, or none when the server does not support them or nobody has set a key. */
export async function signedUrls(store: SwiftStore, place: ObjectPlace, signal?: AbortSignal): Promise<UrlEntry[]> {
  const digest = place.region.capabilities.tempUrl?.[0]
  const key = digest && await secretKey(store, place, signal)
  if (!digest || !key) return []
  const now = Math.floor(Date.now() / 1000)
  return LIFETIMES.map(([seconds, label]) => ({
    kind: 'signed', url: signUrl(store.url(place), { method: 'GET', expires: now + seconds, key, digest }),
    label: `Pre-Signed URL (expires in ${label})`, expires: (now + seconds) * 1000,
  }))
}
