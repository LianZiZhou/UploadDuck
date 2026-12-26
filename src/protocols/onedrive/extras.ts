import type { Choice, LockFeature, OpOptions, PathRef, Quota, RemoteItem, ShareFeature, ShareOptions, UrlEntry, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { joinPath } from '../../core/util/paths.ts'
import type { Env } from './content.ts'
import { CHECKED_OUT, SELECT, encodeId, itemUrl, parseDate, resolvedOf, toItem, toVersion } from './items.ts'
import type { DriveRef } from './items.ts'
import { MY_FILES } from './tree.ts'
import type { Drive, DriveItem, DriveItemVersion, Permission } from './types.ts'

const withSignal = (signal?: AbortSignal) => signal ? { signal } : {}

export function versioning({ graph, tree }: Env): VersioningFeature {
  return {
    deletable: false,
    async versions(file, { signal } = {}) {
      const resolved = await tree.resolve(file, signal)
      const all = await graph.all<DriveItemVersion>({ url: `${itemUrl(resolved.target)}/versions`, ...withSignal(signal) })
      // Newest first, starting with the current content.
      return all.slice(1).map(v => toVersion(v, file.path, encodeId(resolved)))
    },
    async revert(version, { signal } = {}) {
      if (version.versionId === undefined) throw new BackendError('invalid-argument', 'No version selected', { path: version.path })
      const { target } = await tree.resolve(version, signal)
      await graph.send({
        method: 'POST', url: `${itemUrl(target)}/versions/${encodeURIComponent(version.versionId)}/restoreVersion`, headers: { 'content-type': 'application/json' }, ...withSignal(signal),
      })
    },
  }
}

const RECIPIENTS: Choice[] = [
  { id: 'anonymous', label: 'Anyone with the link' },
  { id: 'organization', label: 'People in your organization with the link' },
]

async function createLink({ graph, tree }: Env, item: PathRef, { password, expires, recipient = 'anonymous', signal }: ShareOptions = {}): Promise<UrlEntry> {
  const { target } = await tree.resolve(item, signal)
  const response = await graph.request({
    method: 'POST', url: `${itemUrl(target)}/createLink`, ...withSignal(signal),
    // The service only accepts whole seconds.
    json: { type: 'view', scope: recipient, ...(password && { password }), ...(expires !== undefined && { expirationDateTime: new Date(expires).toISOString().replace(/\.\d+Z$/, 'Z') }) },
  })
  const permission = await response.json<Permission>()
  const url = permission?.link?.webUrl
  if (!url) throw new BackendError('interoperability', 'The server did not return a link', { path: item.path })
  if (password && !permission.hasPassword) {
    // Handing out the link would publish the item with less protection than asked for. 200 is a link that existed before.
    if (response.status === 201) await graph.send({ method: 'DELETE', url: `${itemUrl(target)}/permissions/${encodeURIComponent(permission.id)}`, ...withSignal(signal) })
    throw new BackendError('unsupported', 'The server does not protect this link with a password', { path: item.path })
  }
  const until = parseDate(permission.expirationDateTime)
  return { kind: 'share', url, label: password ? 'Shared Link (password protected)' : 'Shared Link', ...(until !== undefined && { expires: until }) }
}

export function share(env: Env): ShareFeature {
  const inDrive = (item: PathRef) => env.tree.volume(item.path) !== undefined && env.tree.volume(item.path) !== item.path
  return {
    // Only OneDrive for home supports passwords.
    password: env.personal,
    // There are no links that only accept files: one to edit a folder lets everybody read and delete its contents.
    download: { supported: inDrive, create: (item, options) => createLink(env, item, options) },
    ...(!env.personal && { recipients: async () => RECIPIENTS }),
  }
}

/** Checking out keeps others from editing a file until it is checked in. The checkout belongs to the account and has no token. */
export function lock({ graph, tree }: Env): LockFeature {
  return {
    async lock(file, { signal } = {}) {
      const { target } = await tree.resolve(file, signal)
      await graph.send({ method: 'POST', url: `${itemUrl(target)}/checkout`, ...withSignal(signal) })
      return CHECKED_OUT
    },
    async unlock(file, _token, { signal } = {}) {
      const { target } = await tree.resolve(file, signal)
      await graph.send({ method: 'POST', url: `${itemUrl(target)}/checkin`, json: { comment: '' }, ...withSignal(signal) })
    },
  }
}

export async function quota({ graph, tree }: Env, { path, signal }: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
  const drive = path && tree.volume(path.path) ? (await tree.resolve(path, signal)).target.drive : tree.drive?.id
  if (!drive) throw new BackendError('unsupported', 'The quota is only known for document libraries')
  const { quota: q } = await graph.json<Drive>({ url: `/drives/${encodeURIComponent(drive)}`, query: { $select: 'id,quota' }, ...withSignal(signal) })
  return { used: q?.used ?? 0, ...(q?.remaining !== undefined && { available: q.remaining }) }
}

/** `/drives/<id>/root:/Documents/my%20file` -> `['Documents', 'my file']` */
function segmentsOf(path: string): string[] {
  return path.slice(path.indexOf(':') + 1).split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s) } catch { return s } })
}

export async function* search(env: Env, directory: PathRef, query: string, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
  const { graph, tree } = env
  const node = await tree.open(directory, signal)
  if (node.kind === 'root' && tree.drive) { yield* search(env, { path: joinPath('/', MY_FILES), type: 'volume' }, query, signal); return }
  if (node.kind === 'site') { yield* search(env, { path: joinPath(directory.path, 'Drives'), type: 'volume' }, query, signal); return }
  if (node.kind === 'drives') {
    for (const drive of await tree.children(node, directory.path, signal)) yield* search(env, drive, query, signal)
    return
  }
  if (node.kind !== 'item') throw new BackendError('unsupported', 'Open a document library to search', { path: directory.path })
  const { target } = node
  // Results are located by their path in the drive, which starts above `directory` unless that is the root of the drive.
  const base = await graph.json<DriveItem>({ url: itemUrl(target), query: { $select: 'id,name,root,parentReference' }, ...withSignal(signal) })
  const prefix = base.root ? [] : [...segmentsOf(base.parentReference?.path ?? ''), base.name ?? '']
  const url = `${itemUrl(target)}/search(q='${encodeURIComponent(query.replaceAll("'", "''"))}')`
  for await (const page of graph.pages<DriveItem>({ url, query: { $select: SELECT }, ...withSignal(signal) })) {
    const parents = await parentPaths(env, page, target, signal)
    const items: RemoteItem[] = []
    page.forEach((json, i) => {
      const parent = parents[i] === undefined ? undefined : segmentsOf(parents[i])
      if (!json.name || !parent || prefix.some((s, n) => s.toLowerCase() !== parent[n]?.toLowerCase())) return
      const path = [...parent.slice(prefix.length), json.name].reduce(joinPath, directory.path)
      items.push(toItem(json, path, resolvedOf(json, target.drive)))
    })
    yield items
  }
}

/** Search results of OneDrive for Business come without the path of their folder. */
async function parentPaths({ graph }: Env, page: DriveItem[], { drive }: DriveRef, signal?: AbortSignal): Promise<(string | undefined)[]> {
  const paths = page.map(json => json.parentReference?.path)
  const missing = paths.flatMap((path, i) => path === undefined ? [i] : [])
  const results = await graph.batch<DriveItem>(missing.map(i => ({
    method: 'GET', url: `${itemUrl({ drive: page[i]!.parentReference?.driveId ?? drive, item: page[i]!.id })}?$select=id,parentReference`,
  })), signal)
  results.forEach((result, n) => {
    // The index may still know deleted files.
    if (result.error && result.error.code !== 'not-found') throw result.error
    paths[missing[n]!] = result.body?.parentReference?.path
  })
  return paths
}
