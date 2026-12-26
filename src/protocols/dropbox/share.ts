import type { Choice, OpOptions, PathRef, RemoteItem, ShareFeature, ShareOptions, UrlEntry } from '../../core/contracts/index.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import { basename, dirname, encodePath, encodeRfc3986, isFolder, isRoot } from '../../core/util/paths.ts'
import type { DropboxApi } from './api.ts'
import { DropboxError } from './errors.ts'
import { formatTimestamp, pathArgument } from './model.ts'
import type { Account, SharedLink, Union } from './model.ts'

/** Documented lifetime of temporary links. */
const TEMPORARY_LINK_HOURS = 4

/** Audiences of shared links. Accounts without a team only have public links. */
const AUDIENCES: Choice[] = [
  { id: 'public', label: 'Anyone with the link' },
  { id: 'team', label: 'Team members with the link' },
  { id: 'no_one', label: 'People who already have access' },
]

function linkSettings(options: ShareOptions): Record<string, unknown> | undefined {
  const { password, expires, recipient } = options
  if (password === undefined && expires === undefined && recipient === undefined) return undefined
  return {
    ...(password !== undefined && { require_password: true, link_password: password }),
    ...(expires !== undefined && { expires: formatTimestamp(expires) }),
    ...(recipient !== undefined && { audience: recipient }),
  }
}

function toEntry(link: SharedLink): UrlEntry {
  return {
    kind: 'share', url: link.url,
    label: link.link_permissions.require_password ? 'Shared Link (password protected)' : 'Shared Link',
    ...(link.expires !== undefined && { expires: Date.parse(link.expires) }),
  }
}

/** There is at most one link per item; a second one is refused together with the metadata of the first. */
async function existingLink(api: DropboxApi, item: PathRef, error: DropboxError, options: OpOptions): Promise<SharedLink> {
  const reported = error.union['shared_link_already_exists'] as Union | undefined
  if (reported?.['metadata']) return reported['metadata'] as SharedLink
  const { links: [link] } = await api.rpc<{ links: SharedLink[] }>('sharing/list_shared_links', { path: pathArgument(item), direct_only: true },
    { signal: options.signal, path: item.path })
  if (!link) throw error
  return link
}

async function createLink(api: DropboxApi, item: PathRef, options: ShareOptions): Promise<UrlEntry> {
  const call = { signal: options.signal, path: item.path }
  const settings = linkSettings(options)
  try {
    return toEntry(await api.rpc<SharedLink>('sharing/create_shared_link_with_settings', { path: pathArgument(item), ...(settings && { settings }) }, call))
  } catch (e) {
    if (!(e instanceof DropboxError) || !e.tags.includes('shared_link_already_exists')) throw e
    const link = await existingLink(api, item, e, options)
    if (!settings) return toEntry(link)
    return toEntry(await api.rpc<SharedLink>('sharing/modify_shared_link_settings', { url: link.url, settings }, call))
  }
}

async function createRequest(api: DropboxApi, folder: PathRef, options: ShareOptions): Promise<UrlEntry> {
  // Ignoring the password would publish the folder with less protection than asked for.
  if (options.password !== undefined) throw new BackendError('unsupported', 'File requests cannot be protected with a password', { path: folder.path })
  const { expires } = options
  const request = await api.rpc<{ url: string }>('file_requests/create', {
    title: basename(folder.path), destination: folder.path, open: true, ...(expires !== undefined && { deadline: { deadline: formatTimestamp(expires) } }),
  }, { signal: options.signal, path: folder.path })
  return { kind: 'share', url: request.url, label: 'File Request', ...(expires !== undefined && { expires }) }
}

export function share(api: DropboxApi, account: Account): ShareFeature {
  const basic = account.account_type['.tag'] === 'basic'
  return {
    // Basic accounts can only create public links that do not expire, and file requests without a deadline.
    password: !basic,
    ...(basic && { maxDays: { download: 0, upload: 0 } }),
    download: { supported: item => !isRoot(item), create: (item, options = {}) => createLink(api, item, options) },
    upload: { supported: item => isFolder(item) && !isRoot(item), create: (item, options = {}) => createRequest(api, item, options) },
    ...(account.team && { recipients: async () => AUDIENCES }),
  }
}

function webUrl(item: RemoteItem): string {
  const home = 'https://www.dropbox.com/home'
  if (item.attributes.link !== undefined) return item.attributes.link
  if (isRoot(item)) return home
  if (isFolder(item)) return home + encodePath(item.path)
  const parent = dirname(item.path)
  return `${home}${parent === '/' ? '' : encodePath(parent)}?preview=${encodeRfc3986(basename(item.path))}`
}

export async function urls(api: DropboxApi, item: RemoteItem, options: OpOptions = {}): Promise<UrlEntry[]> {
  const entries: UrlEntry[] = [{ kind: 'web', url: webUrl(item), label: 'Dropbox Web URL' }]
  if (item.type !== 'file' || item.attributes.readable === false || item.attributes.deleteMarker) return entries
  try {
    const { link } = await api.rpc<{ link: string }>('files/get_temporary_link', { path: pathArgument(item) }, { signal: options.signal, path: item.path })
    entries.push({
      kind: 'signed', url: link, label: `Temporary URL (expires in ${TEMPORARY_LINK_HOURS} hours)`, expires: Date.now() + TEMPORARY_LINK_HOURS * 3_600_000,
    })
  } catch (e) {
    // The account may not be allowed to create links; the web URL is still useful.
    if (isCanceled(e)) throw e
  }
  return entries
}
