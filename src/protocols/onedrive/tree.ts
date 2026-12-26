import type { PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname, encodeRfc3986, isDescendant, joinPath } from '../../core/util/paths.ts'
import { isDenied, isNotFound } from './errors.ts'
import type { GraphClient } from './graph.ts'
import { SELECT, decodeId, isFolderItem, itemUrl, resolvedOf, sameItem, toDriveItem, toVolume } from './items.ts'
import type { DriveRef, Resolved } from './items.ts'
import { mapName, uniqueSegments } from './names.ts'
import type { Drive, DriveItem, Group, Site } from './types.ts'

export const MY_FILES = 'My Files'
const DEFAULT = 'Default'
const GROUPS = 'Groups'
const SITES = 'Sites'
const DRIVES = 'Drives'

export type TreeKind = 'onedrive' | 'sharepoint' | 'sharepoint-site'
/** Folders that exist only here: their children are drives, sites or groups. */
export type Container =
  | { kind: 'root' | 'groups' }
  /** All sites, or the subsites of `site`. */
  | { kind: 'sites'; site?: string }
  | { kind: 'site'; site: string }
  /** `owner` is the URL of a site or a group. */
  | { kind: 'drives'; owner: string }
export type Node = Container | ({ kind: 'item' } & Resolved)

const siteUrl = (id: string) => `/sites/${encodeURIComponent(id)}`
const SITE_SELECT = 'id,name,displayName,webUrl,isPersonalSite,createdDateTime,lastModifiedDateTime'
const DRIVE_SELECT = 'id,name,driveType,webUrl,createdDateTime,lastModifiedDateTime'

/** Needs the consent of an administrator, which would keep the users of many organizations from logging in. */
export const GROUPS_SCOPE = 'GroupMember.Read.All'
export const GROUPS_HINT = `The Groups folder needs the permission ${GROUPS_SCOPE}, which an administrator of the organization has to approve.\n`
  + 'After that, log in again, because the present login does not include it. To connect without groups, switch off the option sharepoint.groups.enable'
/** Casting the collection to groups is an advanced query, which needs the header and the count. */
const MEMBERSHIPS = { url: '/me/memberOf/microsoft.graph.group', query: { $count: true, $select: 'id,displayName,groupTypes' }, headers: { ConsistencyLevel: 'eventual' } }

/**
 * Remembered nodes are dropped after `TTL`, and checked before they prove that a child is missing after `TRUST`. Ordinary
 * folders are already dropped after `TRUST`: another session may have given their name to a different folder.
 */
const TTL = 5 * 60_000
const TRUST = 10_000
const MAX_REMEMBERED = 10_000

const split = (path: string) => path.split('/').filter(Boolean)
const join = (segments: string[]) => '/' + segments.join('/')
/** Neither virtual, nor the root of a drive, nor a shortcut: its path alone leads to it. */
const isOrdinary = (node: Node) => node.kind === 'item' && node.own.item !== 'root' && sameItem(node.own, node.target)
export function notFound(path: string): BackendError { return new BackendError('not-found', `${path} does not exist`, { path }) }

/** Number of leading segments that name a drive. 0 when `path` only names virtual folders. */
export function volumeLength(kind: TreeKind, path: string): number {
  const s = split(path)
  if (kind === 'onedrive') return s[0] === MY_FILES ? 1 : 0
  if (kind === 'sharepoint' && s[0] === GROUPS) return s.length > 2 ? 3 : 0
  let i = kind === 'sharepoint-site' ? sitePrefix(s) : s[0] === DEFAULT ? 1 : s[0] === SITES ? 2 : s.length
  while (s[i] === SITES) i += 2
  return s[i] === DRIVES && s.length > i + 1 ? i + 2 : 0
}

/** Paths of a single site start with its server-relative URL, e.g. `/sites/marketing/Drives/Documents`. */
function sitePrefix(segments: string[]): number {
  const i = segments.findIndex(s => s === DRIVES || s === SITES)
  return i < 0 ? segments.length : i
}

/** Maps paths to drive items. Folders are remembered by id, because paths do not lead through shortcuts to other drives. */
export class Tree {
  readonly #graph: GraphClient
  readonly #kind: TreeKind
  readonly #siteHost: string
  /** Show the groups of the user. */
  readonly #groups: boolean
  readonly #remembered = new Map<string, { node: Node; at: number }>()
  readonly #roots = new Map<string, string>()
  /** Drive behind `My Files`. */
  drive: Drive | undefined

  constructor(graph: GraphClient, kind: TreeKind, siteHost: string, groups: boolean) {
    this.#graph = graph
    this.#kind = kind
    this.#siteHost = siteHost
    this.#groups = groups
  }

  /** `path` is a virtual folder or a drive: nothing that can be moved or removed. */
  isFixed(path: string): boolean { const n = volumeLength(this.#kind, path); return n === 0 || split(path).length === n }

  /** Drive part of a path; undefined for virtual folders. */
  volume(path: string): string | undefined { const n = volumeLength(this.#kind, path); return n ? join(split(path).slice(0, n)) : undefined }

  remember(path: string, node: Node): void {
    if (this.#remembered.size >= MAX_REMEMBERED) this.#remembered.clear()
    this.#remembered.set(path, { node, at: Date.now() })
  }

  /** Drops a folder and everything below. Returns false when it was not remembered. */
  forget(path: string): boolean {
    const known = this.#remembered.delete(path)
    for (const key of this.#remembered.keys()) if (isDescendant(key, path)) this.#remembered.delete(key)
    return known
  }

  async open(ref: PathRef, signal?: AbortSignal): Promise<Node> {
    const id = ref.fileId
    if (id?.startsWith('site:')) return { kind: 'site', site: id.slice(5) }
    if (id?.startsWith('group:')) return { kind: 'drives', owner: `/groups/${encodeURIComponent(id.slice(6))}` }
    const resolved = id === undefined ? undefined : decodeId(id)
    if (resolved) {
      const node: Node = { kind: 'item', ...resolved }
      if (ref.type !== 'file') this.remember(ref.path, node)
      return node
    }
    const { node, rest } = await this.#descend(ref.path, signal)
    return rest.length ? { kind: 'item', ...(await this.fetch(ref.path, signal)).resolved } : node
  }

  /** Like `open` for operations that need a real file or folder. */
  async resolve(ref: PathRef, signal?: AbortSignal): Promise<Resolved> {
    const node = await this.open(ref, signal)
    if (node.kind !== 'item') throw new BackendError('unsupported', `${ref.path} is a virtual folder of the server`, { path: ref.path })
    return node
  }

  /** Current metadata of the item at `path`. `again` permits another attempt without the remembered folder. */
  async fetch(path: string, signal?: AbortSignal, again = true): Promise<{ json: DriveItem; resolved: Resolved }> {
    const { node, at, rest } = await this.#descend(path, signal)
    if (node.kind !== 'item') throw new BackendError('unsupported', `${path} is a virtual folder of the server`, { path })
    const { target } = node
    const get = (names: string[], select = SELECT) => this.#graph.json<DriveItem>({
      url: itemUrl(target) + (names.length ? `:/${names.map(n => encodeRfc3986(mapName(n))).join('/')}:` : ''), query: { $select: select }, ...(signal && { signal }),
    })
    try {
      const json = await get(rest)
      const resolved = rest.length ? resolvedOf(json, target.drive) : { own: node.own, target }
      if (rest.length && isFolderItem(json)) this.remember(path, { kind: 'item', ...resolved })
      return { json, resolved }
    } catch (e) {
      if (!isNotFound(e)) throw e
    }
    if (again && (rest.length ? !await this.#confirm(at, target, signal) : this.forget(at))) return this.fetch(path, signal, false)
    // One of the parents may be a shortcut to a folder in another drive.
    for (let n = rest.length - 1; n > 0; n--) {
      const parent = await get(rest.slice(0, n)).catch(e => { if (isNotFound(e)) return undefined; throw e })
      if (!parent) continue
      if (!parent.remoteItem) break
      this.remember(join([...split(at), ...rest.slice(0, n)]), { kind: 'item', ...resolvedOf(parent, target.drive) })
      return this.fetch(path, signal, again)
    }
    throw notFound(path)
  }

  /** Runs `fn` with the folder that contains `path`, once more when a remembered folder turns out to be gone. */
  async inFolder<T>(path: string, fn: (folder: DriveRef) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const parent: PathRef = { path: dirname(path), type: 'directory' }
    if (!this.volume(parent.path)) throw new BackendError('unsupported', 'Files and folders can only be created inside of a drive', { path })
    const folder = await this.resolve(parent, signal)
    try {
      return await fn(folder.target)
    } catch (e) {
      if (!isNotFound(e) || this.volume(parent.path) === parent.path || !this.forget(parent.path)) throw e
      return fn((await this.resolve(parent, signal)).target)
    }
  }

  /** Moves do not accept the alias `root` as the new parent. */
  async realId({ drive, item }: DriveRef, signal?: AbortSignal): Promise<string> {
    if (item !== 'root') return item
    let id = this.#roots.get(drive)
    if (id === undefined) {
      id = (await this.#graph.json<DriveItem>({ url: `/drives/${encodeURIComponent(drive)}/root`, query: { $select: 'id' }, ...(signal && { signal }) })).id
      this.#roots.set(drive, id)
    }
    return id
  }

  /** Children of a virtual folder. */
  async children(node: Container, path: string, signal?: AbortSignal): Promise<RemoteItem[]> {
    const at = (name: string) => joinPath(path, name)
    const options = signal ? { signal } : {}
    const add = (item: RemoteItem, child: Node): RemoteItem => { this.remember(item.path, child); return item }
    switch (node.kind) {
      case 'root':
        if (this.#kind === 'sharepoint') return [DEFAULT, ...(this.#groups ? [GROUPS] : []), SITES].map(name => toVolume(at(name), {}))
        return [toDriveItem(this.drive!, at(MY_FILES))]
      case 'groups': {
        // Only Microsoft 365 groups have document libraries.
        const names = uniqueSegments((await this.groups(signal)).filter(g => g.groupTypes?.includes('Unified')), g => g.displayName || g.id, g => g.id)
        return [...names].map(([name, g]) => add(toVolume(at(name), {}, `group:${g.id}`), { kind: 'drives', owner: `/groups/${encodeURIComponent(g.id)}` }))
      }
      case 'sites': {
        const sites = node.site === undefined
          ? topSites(await this.#graph.all<Site>({ url: '/sites', query: { search: '*', $select: SITE_SELECT }, ...options }))
          : await this.#graph.all<Site>({ url: `${siteUrl(node.site)}/sites`, query: { $select: SITE_SELECT }, ...options })
        const names = uniqueSegments(sites.filter(s => !s.isPersonalSite), s => s.name || s.displayName || s.id, s => s.webUrl?.replace(/^https?:\/\//, '') ?? s.id)
        return [...names].map(([name, s]) => add(toVolume(at(name), s, `site:${s.id}`), { kind: 'site', site: s.id }))
      }
      case 'site': return [DRIVES, SITES].map(name => toVolume(at(name), {}))
      case 'drives': {
        const drives = await this.#graph.all<Drive>({ url: `${node.owner}/drives`, query: { $select: DRIVE_SELECT }, ...options })
        const names = uniqueSegments(drives, d => d.name || d.id, d => d.webUrl ? decodeURIComponent(basename(d.webUrl)) : d.id)
        return [...names].map(([name, d]) => {
          const root = { drive: d.id, item: 'root' }
          return add(toDriveItem(d, at(name)), { kind: 'item', own: root, target: root })
        })
      }
    }
  }

  /** Without the permission the service refuses the request, or lists the groups with nothing but their id. */
  async groups(signal?: AbortSignal): Promise<Group[]> {
    const missing = (cause?: unknown) => new BackendError('access-denied', GROUPS_HINT, { path: `/${GROUPS}`, cause })
    const groups = await this.#graph.all<Group>({ ...MEMBERSHIPS, ...(signal && { signal }) }).catch((e: unknown) => { throw isDenied(e) ? missing(e) : e })
    if (groups.some(group => !group.groupTypes)) throw missing()
    return groups
  }

  #recall(path: string): Node | undefined {
    const entry = this.#remembered.get(path)
    if (!entry) return undefined
    if (Date.now() - entry.at < (isOrdinary(entry.node) ? TRUST : TTL)) return entry.node
    this.#remembered.delete(path)
    return undefined
  }

  /** Whether the remembered folder still exists, so that a missing child is really missing. */
  async #confirm(path: string, target: DriveRef, signal?: AbortSignal): Promise<boolean> {
    const entry = this.#remembered.get(path)
    if (!entry || target.item === 'root' || Date.now() - entry.at < TRUST) return true
    try {
      await this.#graph.json({ url: itemUrl(target), query: { $select: 'id' }, ...(signal && { signal }) })
      entry.at = Date.now()
      return true
    } catch (e) {
      if (!isNotFound(e)) throw e
      this.forget(path)
      return false
    }
  }

  /** Goes from the nearest known folder through the virtual folders. `rest` is the remaining path inside of the drive. */
  async #descend(path: string, signal?: AbortSignal): Promise<{ node: Node; at: string; rest: string[] }> {
    const segments = split(path)
    let i = segments.length
    let node: Node | undefined
    for (; i > 0 && !(node = this.#recall(join(segments.slice(0, i)))); i--) { /* try the parent */ }
    if (!node) ({ node, i } = await this.#root(segments, signal))
    for (; node.kind !== 'item' && i < segments.length; i++) {
      const next: Node | undefined = await this.#child(node, join(segments.slice(0, i)), segments[i]!, signal)
      if (!next) throw notFound(path)
      node = next
    }
    return { node, at: join(segments.slice(0, i)), rest: segments.slice(i) }
  }

  async #root(segments: string[], signal?: AbortSignal): Promise<{ node: Node; i: number }> {
    if (this.#kind !== 'sharepoint-site') return { node: { kind: 'root' }, i: 0 }
    const i = sitePrefix(segments)
    const prefix = join(segments.slice(0, i))
    const site = await this.site(prefix, signal)
    const node: Node = { kind: 'site', site: site.id }
    this.remember(prefix, node)
    return { node, i }
  }

  /** Site with the given server-relative URL on the host of the bookmark. */
  site(prefix: string, signal?: AbortSignal): Promise<Site> {
    const path = prefix === '/' ? '' : ':' + prefix.split('/').map(encodeRfc3986).join('/')
    return this.#graph.json<Site>({ url: `/sites/${this.#siteHost}${path}`, query: { $select: SITE_SELECT }, ...(signal && { signal }) })
  }

  async #child(node: Container, path: string, name: string, signal?: AbortSignal): Promise<Node | undefined> {
    if (node.kind === 'root') {
      if (this.#kind === 'onedrive') {
        const root = { drive: this.drive!.id, item: 'root' }
        return name === MY_FILES ? { kind: 'item', own: root, target: root } : undefined
      }
      return name === DEFAULT ? { kind: 'site', site: 'root' } : name === GROUPS && this.#groups ? { kind: 'groups' } : name === SITES ? { kind: 'sites' } : undefined
    }
    if (node.kind === 'site') return name === DRIVES ? { kind: 'drives', owner: siteUrl(node.site) } : name === SITES ? { kind: 'sites', site: node.site } : undefined
    const items = await this.children(node, path, signal)
    const item = items.find(i => i.name === name) ?? items.find(i => i.name.toLowerCase() === name.toLowerCase())
    return item && this.#recall(item.path)
  }
}

/** The search returns subsites next to their parents. They are listed below the parent when it is visible, too. */
function topSites(sites: Site[]): Site[] {
  const urls = new Set(sites.map(s => s.webUrl))
  return sites.filter(site => {
    if (!site.webUrl) return true
    const url = new URL(site.webUrl)
    const collection = site.id.split(',')[1]
    for (let path = dirname(url.pathname); ; path = dirname(path)) {
      const parent = path === '/' ? url.origin : url.origin + path
      if (parent !== site.webUrl && urls.has(parent) && sites.some(s => s.webUrl === parent && s.id.split(',')[1] === collection)) return false
      if (path === '/') return true
    }
  })
}
