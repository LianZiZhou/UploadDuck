import type { UrlEntry } from '../../core/contracts/index.ts'
import type { RemoteItem } from '../../core/contracts/item.ts'
import { textOf } from '../../core/net/xml.ts'
import { isRoot } from '../../core/util/paths.ts'
import { sasTime } from './auth.ts'
import type { UserDelegationKey } from './auth.ts'
import { blobName, revisionQuery } from './client.ts'
import type { AzureClient } from './client.ts'

const HOUR = 3_600_000, DAY = 24 * HOUR
const VALIDITY: [label: string, ms: number][] = [['1 hour', HOUR], ['24 hours', DAY], ['7 days', 7 * DAY], ['30 days', 30 * DAY], ['1 year', 365 * DAY]]
/** Longest lifetime of a user delegation key, and with it of the URLs it signs. */
const DELEGATION = 7 * DAY

/** Links to a file: its address, and signed URLs where the login can create them. */
export class UrlBuilder {
  readonly #client: AzureClient
  #key: { value: UserDelegationKey; expires: number } | undefined

  constructor(client: AzureClient) { this.#client = client }

  async urls(item: RemoteItem, signal?: AbortSignal): Promise<UrlEntry[]> {
    if (isRoot(item)) return []
    const name = blobName(item)
    const query = item.versionId?.startsWith('del') ? undefined : Object.entries(revisionQuery(name)).map(([k, v]) => `?${k}=${encodeURIComponent(v)}`).join('')
    if (query === undefined) return []
    const entries: UrlEntry[] = [{ kind: 'provider', url: this.#client.url(name.container, name.key) + query, label: 'HTTPS URL' }]
    const { kind } = this.#client.authorization
    if (item.type !== 'file' || (kind !== 'key' && kind !== 'token')) return entries
    const now = Date.now()
    const delegation = kind === 'token' ? await this.#delegationKey(now, signal) : undefined
    if (kind === 'token' && !delegation) return entries
    for (const [label, ms] of VALIDITY) {
      if (delegation && ms > DELEGATION) break
      // The key may be some minutes old.
      const expires = Math.min(now + ms, delegation?.expires ?? Infinity)
      const url = this.#client.signedUrl(name, expires, delegation?.value)
      if (url) entries.push({ kind: 'signed', url, label: `Pre-Signed URL (expires in ${label})`, expires })
    }
    return entries
  }

  /** Undefined when the user may not create signatures. */
  async #delegationKey(now: number, signal?: AbortSignal): Promise<{ value: UserDelegationKey; expires: number } | undefined> {
    if (this.#key && this.#key.expires - now > DELEGATION - HOUR) return this.#key
    const expires = now + DELEGATION - 5 * 60_000
    try {
      const answer = await this.#client.xml({
        method: 'POST', query: { restype: 'service', comp: 'userdelegationkey' }, headers: { 'content-type': 'application/xml' }, ...(signal && { signal }),
        body: `<?xml version="1.0" encoding="utf-8"?><KeyInfo><Start>${sasTime(now - 5 * 60_000)}</Start><Expiry>${sasTime(expires)}</Expiry></KeyInfo>`,
      })
      const text = (element: string) => textOf(answer, element) ?? ''
      this.#key = {
        expires: Math.min(expires, Date.parse(text('SignedExpiry')) || expires),
        value: {
          oid: text('SignedOid'), tid: text('SignedTid'), start: text('SignedStart'), expiry: text('SignedExpiry'),
          service: text('SignedService'), version: text('SignedVersion'), value: text('Value'),
        },
      }
      return this.#key
    } catch (e) {
      if (signal?.aborted) throw e
      return undefined
    }
  }
}
