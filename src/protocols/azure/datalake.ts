import type { Acl, AclEntry } from '../../core/contracts/item.ts'
import type { PermissionFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { encodePath, isDescendant } from '../../core/util/paths.ts'
import { blobName, createdSince, LONG_TIMEOUT, sibling } from './client.ts'
import type { AzureClient, AzureRequest, BlobName } from './client.ts'
import { isCode } from './errors.ts'

/** Operations of the Data Lake Storage API, for accounts with a hierarchical namespace. */

function path(name: BlobName, signal?: AbortSignal): AzureRequest {
  return { dfs: true, container: name.container, key: name.key, timeout: LONG_TIMEOUT, ...(signal && { signal }) }
}

/** Repeats an operation on a folder that the service processes in portions. */
async function continued(run: (continuation?: string) => Promise<{ header(name: string): string | undefined }>): Promise<void> {
  let continuation: string | undefined
  do continuation = (await run(continuation)).header('x-ms-continuation') || undefined
  while (continuation)
}

/** Whether the account has a hierarchical namespace, asked for one of its containers. */
export async function isHierarchical(client: AzureClient, container: string, signal?: AbortSignal): Promise<boolean> {
  const response = await client.send({ method: 'HEAD', dfs: true, container, query: { resource: 'filesystem' }, ...(signal && { signal }) })
  return response.header('x-ms-namespace-enabled') === 'true'
}

export async function createDirectory(client: AzureClient, name: BlobName, signal?: AbortSignal): Promise<void> {
  await client.once({ ...path(name, signal), method: 'PUT', query: { resource: 'directory' }, headers: { 'if-none-match': '*' } }, async started => {
    const found = await client.head(name, signal)
    return createdSince(started, found) ? found : undefined
  })
}

/** Deletes a folder with its contents. */
export async function deleteDirectory(client: AzureClient, name: BlobName, signal?: AbortSignal): Promise<void> {
  await continued(continuation => client.remove({ ...path(name, signal), query: { recursive: true, paginated: true, continuation } }))
}

export interface RenameOptions { folder: boolean; overwrite?: boolean; signal?: AbortSignal }

/** Atomic rename of a file or folder within the account. Files replace an existing one when `overwrite` is set. */
async function rename(client: AzureClient, source: BlobName, target: BlobName, o: RenameOptions): Promise<void> {
  const { authorization } = client
  const from = `/${source.container}/${encodePath(source.key)}${authorization.kind === 'sas' ? `?${authorization.sas.query}` : ''}`
  // A signature may permit moving without reading.
  const original = await client.head(source, o.signal).catch(e => { if (isCode(e, 'access-denied')) return undefined; throw e })
  /** The renamed item keeps its date of creation and size, and the old name is gone. */
  const moved = async () => {
    const found = await client.head(target, o.signal)
    const same = ['x-ms-creation-time', 'content-length'].every(name => original && found.header(name) === original.header(name))
    return same && (await client.head(source, o.signal, [404])).status === 404 ? found : undefined
  }
  await continued(continuation => client.once({
    ...path(target, o.signal), method: 'PUT', query: { continuation },
    headers: { 'x-ms-rename-source': from, ...(!o.overwrite && continuation === undefined && { 'if-none-match': '*' }) },
  }, moved))
}

/** Renames within the account. An existing folder is not replaced by the service, so it is put aside until the new one is in place. */
export async function renamePath(client: AzureClient, source: BlobName, target: BlobName, o: RenameOptions): Promise<void> {
  if (!o.folder || !o.overwrite) return rename(client, source, target, o)
  const place = `/${target.container}/${target.key}`
  if (source.container === target.container && isDescendant(`/${source.key}`, `/${target.key}`)) throw new BackendError('conflict', 'The folder contains the one that would replace it', { path: place })
  const old = sibling(target)
  const exists = await rename(client, target, old, { ...o, overwrite: false }).then(() => true, e => { if (isCode(e, 'not-found')) return false; throw e })
  try {
    await rename(client, source, target, { ...o, overwrite: false })
  } catch (e) {
    // Also after a cancellation.
    if (exists) await rename(client, old, target, { folder: true }).catch(() => { throw new BackendError('conflict', `The replaced folder is now called ${old.key}`, { path: place, cause: e }) })
    throw e
  }
  if (exists) await deleteDirectory(client, old, o.signal)
}

async function setAccess(client: AzureClient, name: BlobName, headers: Record<string, string>, signal?: AbortSignal): Promise<void> {
  await client.send({ ...path(name, signal), method: 'PATCH', query: { action: 'setAccessControl' }, headers })
}

function pathName(item: Parameters<typeof blobName>[0]): BlobName {
  const name = blobName(item)
  if (name.root) throw new BackendError('unsupported', 'Containers have no permissions of their own', { path: item.path })
  return name
}

export function permissionFeature(client: AzureClient): PermissionFeature {
  return {
    set: (item, mode, o) => setAccess(client, pathName(item), { 'x-ms-permissions': (mode & 0o1777).toString(8).padStart(4, '0') }, o?.signal),
    setOwner: (item, owner, o) => setAccess(client, pathName(item), { 'x-ms-owner': owner }, o?.signal),
    setGroup: (item, group, o) => setAccess(client, pathName(item), { 'x-ms-group': group }, o?.signal),
  }
}

/** Every combination of read, write and execute. */
export const POSIX_ROLES = ['rwx', 'rw-', 'r-x', 'r--', '-wx', '-w-', '--x', '---']
const LABELS: Record<string, string> = { user: 'Owner', group: 'Owning group', mask: 'Mask', other: 'Others' }

/** `[default:]type:[id]:permissions`; identifiers keep the `default:` prefix so that nothing is lost when saving. */
function parseAce(text: string): AclEntry | undefined {
  const match = /^(default:)?(user|group|mask|other):(.*):([r-][w-][x-])$/.exec(text.trim())
  if (!match) return undefined
  const [, scope = '', type, id, role] = match as unknown as [string, string | undefined, string, string, string]
  const kind = id ? type as 'user' | 'group' : type === 'user' ? 'owner' : type === 'group' ? 'group' : 'other'
  return {
    kind, role, identifier: scope + (id || (type === 'user' ? 'owner' : type === 'group' ? 'owning-group' : type)),
    displayName: `${id || LABELS[type]!}${scope && ' (default)'}`,
  }
}

function formatAce(entry: AclEntry): string {
  const scope = entry.identifier.startsWith('default:') ? 'default:' : ''
  const id = entry.identifier.slice(scope.length).trim()
  if (!POSIX_ROLES.includes(entry.role)) throw new BackendError('invalid-argument', `Invalid permission ${entry.role}`)
  if (entry.kind === 'owner') return `${scope}user::${entry.role}`
  if (entry.kind === 'group' && id === 'owning-group') return `${scope}group::${entry.role}`
  if (entry.kind === 'other' && (id === 'mask' || id === 'other')) return `${scope}${id}::${entry.role}`
  if ((entry.kind === 'user' || entry.kind === 'group') && id && !/[:,\s]/.test(id)) return `${scope}${entry.kind}:${id}:${entry.role}`
  throw new BackendError('invalid-argument', `Invalid access control entry for ${entry.identifier || entry.kind}`)
}

export async function getPosixAcl(client: AzureClient, name: BlobName, signal?: AbortSignal): Promise<Acl> {
  const response = await client.send({ ...path(name, signal), method: 'HEAD', query: { action: 'getAccessControl' } })
  return { entries: (response.header('x-ms-acl') ?? '').split(',').flatMap(text => parseAce(text) ?? []) }
}

/** Gives one path the access control list of another, as far as the user may do that. */
export async function copyPosixAcl(client: AzureClient, from: BlobName, to: BlobName, signal?: AbortSignal): Promise<void> {
  try { await setPosixAcl(client, to, await getPosixAcl(client, from, signal), signal) } catch (e) { if (!isCode(e, 'access-denied')) throw e }
}

export async function setPosixAcl(client: AzureClient, name: BlobName, acl: Acl, signal?: AbortSignal): Promise<void> {
  await setAccess(client, name, { 'x-ms-acl': acl.entries.map(formatAce).join(',') }, signal)
}
