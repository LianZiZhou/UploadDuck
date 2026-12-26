import type { Choice, PathRef, ShareFeature, ShareOptions, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isFolder } from '../../core/util/paths.ts'
import type { Capabilities, Ocs } from './ocs.ts'

const SHARES = 'apps/files_sharing/api/v1/shares'
const LINK = 3
const EMAIL = 4
const READ = 1
const CREATE = 4

interface Share { id: string | number; permissions?: number | string; url?: string | null; token?: string | null; expiration?: string | null }

/** One entry of a sharee search result. */
interface Sharee { label?: string; shareWithDisplayNameUnique?: string; value?: { shareType?: number | string; shareWith?: string; shareWithAdditionalInfo?: string } }
type Sharees = { exact?: Record<string, Sharee[]> } & Record<string, unknown>

export interface ShareTarget {
  /** Form fields that address the item. */
  fields(item: PathRef, signal?: AbortSignal): Promise<Record<string, string>>
  /** False for roots and virtual folders. */
  shareable(item: PathRef): boolean
  /** Address for people who already have access. */
  internalLink(item: PathRef, signal?: AbortSignal): Promise<string>
  publicLink(token: string): string
}

/** `listsAll`: the server lists accounts without a search term, which Infinite Scale does not. */
export function shareFeature(ocs: Ocs, capabilities: Capabilities, target: ShareTarget, listsAll: boolean): ShareFeature {
  const { search_min_length: shortest = 1, user_enumeration: enumeration } = capabilities.files_sharing ?? {}
  const recipientSearch = !listsAll || enumeration?.enabled === false
  const create = async (item: PathRef, permissions: number, o: ShareOptions): Promise<Share> => {
    const recipient = o.recipient === undefined ? undefined : parseRecipient(o.recipient)
    const shareType = recipient?.type ?? LINK
    return ocs.request<Share>(SHARES, {
      method: 'POST', signal: o.signal,
      form: {
        ...await target.fields(item, o.signal), shareType, permissions,
        ...(recipient && { shareWith: recipient.id, sendMail: 'true' }),
        // Accounts log in, only links and mails can be protected.
        ...(o.password && (shareType === LINK || shareType === EMAIL) && { password: o.password }),
        ...(o.expires !== undefined && { expireDate: localDate(o.expires) }),
      },
    })
  }
  const entry = async (item: PathRef, share: Share, label: string, signal?: AbortSignal): Promise<UrlEntry> => {
    const expires = share.expiration ? Date.parse(share.expiration.replace(' ', 'T')) : NaN
    const url = share.url || (share.token ? target.publicLink(share.token) : await target.internalLink(item, signal))
    return { kind: 'share', url, label, ...(Number.isFinite(expires) && { expires }) }
  }
  /** Servers before Nextcloud 15 ignore the permissions of new links, which would leave the folder readable by everyone. */
  const restrict = async (share: Share, signal?: AbortSignal): Promise<Share> => {
    const uploadOnly = (s: Share) => (Number(s.permissions) & (READ | CREATE)) === CREATE
    if (uploadOnly(share)) return share
    const path = `${SHARES}/${encodeURIComponent(String(share.id))}`
    try {
      const updated = await ocs.request<Share>(path, { method: 'PUT', form: { permissions: CREATE }, signal })
      if (uploadOnly(updated)) return { ...share, ...updated }
      throw new BackendError('unsupported', 'The server does not support links that only allow uploads.')
    } catch (e) {
      await ocs.request(path, { method: 'DELETE' }).catch(() => undefined)
      throw e
    }
  }
  return {
    password: true,
    download: {
      supported: item => target.shareable(item),
      create: async (item, o = {}) => entry(item, await create(item, READ, o), 'Download Share', o.signal),
    },
    ...(capabilities.files_sharing?.public?.enabled !== false && capabilities.files_sharing?.public?.upload !== false && {
      upload: {
        supported: (item: PathRef) => isFolder(item) && target.shareable(item),
        create: async (item: PathRef, o: ShareOptions = {}) => {
          const { recipient: _, ...options } = o
          return entry(item, await restrict(await create(item, CREATE, options), o.signal), 'Upload Share', o.signal)
        },
      },
    }),
    recipientSearch,
    recipients: async (item, { query = '', signal } = {}) => {
      const search = query.trim()
      if (recipientSearch && search.length < Math.max(1, shortest)) return []
      return recipientsOf(await ocs.request<Sharees>('apps/files_sharing/api/v1/sharees', { query: { search, itemType: isFolder(item) ? 'folder' : 'file', perPage: 200, page: 1 }, signal }))
    },
  }
}

/** Users, groups, mail addresses and federated accounts; exact matches are listed separately by the server. */
function recipientsOf(result: Sharees): Choice[] {
  const { exact, ...others } = result
  const choices = new Map<string, Choice>()
  for (const group of [exact, others]) {
    for (const list of Object.values(group ?? {})) {
      if (!Array.isArray(list)) continue
      for (const { label, value, shareWithDisplayNameUnique } of list as Sharee[]) {
        if (value?.shareType === undefined || !value.shareWith) continue
        const id = `${value.shareType}:${value.shareWith}`
        const detail = shareWithDisplayNameUnique || value.shareWithAdditionalInfo || value.shareWith
        const name = label || value.shareWith
        choices.set(id, { id, label: name.includes(detail) ? name : `${name} (${detail})` })
      }
    }
  }
  return [...choices.values()]
}

function parseRecipient(recipient: string): { type: number; id: string } {
  const match = /^(\d+):(.+)$/s.exec(recipient)
  if (!match) throw new BackendError('invalid-argument', `Unknown recipient ${recipient}`)
  return { type: Number(match[1]), id: match[2]! }
}

/** The API takes a calendar day; the share is valid until its end. */
function localDate(ms: number): string {
  const d = new Date(ms)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}
