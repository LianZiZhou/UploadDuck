import { realpath } from 'node:fs/promises'
import { dirname as localDirname, join, relative, resolve, sep } from 'node:path'
import type { Checksum, ListOptions, PathRef, RemoteItem, Session } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { dirname, isDescendant, isFolder, joinPath, normalizePath, refOf } from '../util/paths.ts'
import type { Connection } from './connections.ts'
import { isFatal, isMissing } from './errors.ts'
import type { LocalEntry } from './files.ts'
import { listLocal, statLocal } from './files.ts'
import { DigestSet } from './journal.ts'
import type { Facts, Unit } from './model.ts'
import { begunKey, factsOf, inFolder, nameOf } from './model.ts'
import { numbered, sanitizeLocalName } from './names.ts'
import type { Run } from './run.ts'
import { attempt } from './run.ts'

type Emit = (unit: Unit) => void

/** Lists one folder and hands over its files and folders. */
export async function walk(run: Run, folder: Unit, emit: Emit): Promise<void> {
  const settings = folder.way === 'down' ? run.down : run.up
  if (!settings.priority) return listers[folder.way](run, folder, emit)
  const first: Unit[] = [], rest: Unit[] = []
  await listers[folder.way](run, folder, unit => (!unit.folder && settings.priority!.test(nameOf(unit)) ? first : rest).push(unit))
  for (const unit of [...first, ...rest]) emit(unit)
}

const listers = { down: walkDownload, up: walkUpload, copy: walkCopy }

// ---- names

const foldsCase = process.platform === 'win32' || process.platform === 'darwin'

/** Chooses local names for the files of one folder: valid, and distinct where the file system ignores case. */
export class LocalNames {
  readonly #used = new DigestSet()
  static key(name: string): string { const n = name.normalize('NFC'); return foldsCase ? n.toLowerCase() : n }
  choose(name: string): string {
    const clean = sanitizeLocalName(name)
    let choice = clean
    for (let n = 2; !this.#used.add(LocalNames.key(choice)); n++) choice = numbered(clean, n)
    return choice
  }
}

/**
 * Distinct names on the target server, even if the source has several files with the same one. Names that differ only in the
 * form of their accents are one for some servers, and the user could not tell them apart on the others.
 */
class RemoteNames {
  readonly #used = new DigestSet()
  readonly #sensitive: boolean
  constructor(connection: Connection) { this.#sensitive = connection.pool.descriptor.caseSensitive }
  choose(name: string): string {
    const key = (choice: string) => this.#sensitive ? choice.normalize('NFC') : choice.normalize('NFC').toLowerCase()
    // A name from another server must not lead out of the folder.
    const clean = name === '.' || name === '..' ? '_'.repeat(name.length) : name.replaceAll('/', '_')
    let choice = clean
    for (let n = 2; !this.#used.add(key(choice)); n++) choice = numbered(clean, n)
    return choice
  }
}

/** macOS may return decomposed names, which other systems treat as different ones. */
export function remoteName(local: string): string { return process.platform === 'darwin' ? local.normalize('NFC') : local }

// ---- remote folders

/**
 * All current files of a remote folder with an identifier that is unique in it and does not depend on the order, because some
 * providers allow several files with the same name. A repeated listing after a failure does not repeat files. Links come
 * last, since looking at their targets needs the session. Without `onUnreadable` the listing fails when the folder contains
 * files that cannot be shown.
 */
export async function listRemote(run: Run, connection: Connection, directory: PathRef, onItem: (item: RemoteItem, key: string, session: Session) => void | Promise<void>, onUnreadable?: ListOptions['onUnreadable']): Promise<void> {
  const seen = new DigestSet()
  const unreadable = onUnreadable && { onUnreadable: (entry: { path: string; reason: string }) => { if (seen.add('/unreadable ' + entry.path)) onUnreadable(entry) } }
  await attempt(run, () => connection.use(run.signal, async session => {
    const links: RemoteItem[] = []
    for await (const chunk of session.features.list(directory, { signal: run.signal, ...unreadable })) {
      for (const item of chunk) {
        const { previousVersion, deleteMarker, incompleteUpload, trashed } = item.attributes
        if (previousVersion || deleteMarker || incompleteUpload || trashed || item.name === '') continue
        if (item.type === 'symlink') { links.push(item); continue }
        // `/` cannot be part of a name. In object stores a file and a folder can have the same one.
        const file = item.name, folder = item.name + '/', [own, other] = isFolder(item) ? [folder, file] : [file, folder]
        if (!seen.add(item.fileId === undefined ? own : folder + item.fileId)) continue
        const suffix = item.fileId !== undefined ? encodeURIComponent(item.fileId) : seen.has(other) ? item.type : undefined
        await onItem(item, suffix === undefined ? item.name : `${item.name}#${suffix}`, session)
      }
    }
    for (const item of links) {
      if (seen.has(item.name)) continue
      await onItem(item, item.name, session)
      seen.add(item.name)
    }
  }))
}

export interface RemoteEntry { ref: PathRef; facts: Facts }
function entryOf(item: RemoteItem): RemoteEntry {
  return { ref: refOf(item), facts: factsOf(item, isFolder(item) || item.linkTargetType === 'directory') }
}

/** Undefined when nothing exists there. */
export async function findRemote(run: Run, connection: Connection, file: PathRef): Promise<RemoteEntry | undefined> {
  if (file.path === '/') return { ref: file, facts: { folder: true } }
  return attempt(run, () => connection.use(run.signal, async ({ features }) => {
    const o = { signal: run.signal }
    try { return entryOf(await features.stat(file, o)) } catch (e) { if (!isMissing(e)) throw e }
    if (!isFolder(file)) return undefined
    // Object stores have folders that exist only because of the files in them.
    try { for await (const chunk of features.list(file, o)) if (chunk.length) return { ref: file, facts: { folder: true } } } catch (e) { if (!isMissing(e)) throw e }
    return undefined
  }))
}

/** Checksum that the server calculates or remembers. Comparing works without it, so failures only matter when nothing else would work. */
export function storedChecksum(run: Run, connection: Connection, file: PathRef): () => Promise<Checksum | undefined> {
  return async () => {
    try { return await attempt(run, () => connection.use(run.signal, async ({ features }) => features.checksum?.(file, undefined, { signal: run.signal }))) } catch (e) {
      if (run.signal.aborted || isFatal(toBackendError(e))) throw e
      return undefined
    }
  }
}

/** What exists in the target folder, or undefined when the folder does not exist yet. */
async function targetNames(run: Run, connection: Connection, folder: Unit, directory: PathRef): Promise<((name: string, folder: boolean) => RemoteEntry | undefined) | undefined> {
  if (folder.existing === null) return undefined
  const fold = (name: string) => connection.pool.descriptor.caseSensitive ? name.normalize('NFC') : name.normalize('NFC').toLowerCase()
  const names = new Map<string, (RemoteEntry & { name: string })[]>()
  try {
    await listRemote(run, connection, directory, item => {
      const key = fold(item.name), entry = { ...entryOf(item), name: item.name }, same = names.get(key)
      if (same) same.push(entry); else names.set(key, [entry])
    })
  } catch (e) {
    if (isMissing(e)) return undefined
    throw e
  }
  // Several entries may have the name: the exact spelling counts first, then the kind, then the date.
  return (name, folder) => {
    const rank = (e: { name: string; facts: Facts }) => (e.name === name ? 2 : 0) + (e.facts.folder === folder ? 1 : 0)
    return names.get(fold(name))?.reduce((a, b) => (rank(b) - rank(a) || (b.facts.modified ?? 0) - (a.facts.modified ?? 0) || (b.ref.fileId ?? '').localeCompare(a.ref.fileId ?? '')) > 0 ? b : a)
  }
}

// ---- symbolic links

type Followed = Pick<Unit, 'folder' | 'real' | 'trail'>
/** Contents to transfer, a link to create, or undefined for a link that leads nowhere or in circles. */
type Resolved = { followed: Followed } | { link: string; followed: Followed } | undefined

/** Following a link again that leads to a folder above would never end. */
function follow(folder: Unit, parent: string, real: string, isAbove: (child: string, folder: string) => boolean): Followed | undefined {
  const trail = [...folder.trail ?? [], parent]
  return trail.some(t => t === real || isAbove(t, real)) ? undefined : { folder: true, real, trail }
}

async function resolveRemoteLink(run: Run, session: Session, folder: Unit, item: RemoteItem): Promise<Resolved> {
  const parent = folder.real ?? folder.remote.path
  const real = normalizePath(item.linkTarget?.startsWith('/') ? item.linkTarget : `${parent}/${item.linkTarget ?? item.name}`)
  let type = item.linkTargetType
  if (!type) {
    try { type = isFolder(await session.features.stat({ path: real, type: 'file' }, { signal: run.signal })) ? 'directory' : 'file' } catch (e) {
      if (!isMissing(e)) throw e
      return undefined
    }
  }
  const followed = type === 'file' ? { folder: false } : follow(folder, parent, real, isDescendant)
  const inside = run.request.roots.some(r => r.remote.path === real || isDescendant(real, r.remote.path))
  if (!run.down.followLinks && inside) return { link: real, followed: followed ?? { folder: true } }
  return followed && { followed }
}

const isBelow = (child: string, folder: string) => child.startsWith(folder.endsWith(sep) ? folder : folder + sep)

async function resolveLocalLink(run: Run, folder: Unit, entry: LocalEntry): Promise<{ link?: string; followed: Followed; facts: Facts } | undefined> {
  const facts = await statLocal(entry.path).catch(() => undefined)
  if (!facts) return undefined
  const real = await realpath(entry.path)
  const followed = facts.folder ? follow(folder, folder.real ?? await realpath(folder.local!), real, isBelow) : { folder: false }
  if (!run.up.followLinks) {
    for (const root of run.request.roots) {
      const base = root.local && await realpath(root.local).catch(() => undefined)
      if (base && (real === base || isBelow(real, base))) return { link: joinPath(root.remote.path, relative(base, real).split(sep).join('/')), followed: followed ?? { folder: true }, facts }
    }
  }
  return followed && { followed, facts }
}

/** Link text that leads from the folder of `from` to `to`; both are absolute remote paths. */
export function relativeLink(from: string, to: string): string {
  const a = dirname(from).split('/').filter(Boolean), b = normalizePath(to).split('/').filter(Boolean)
  let common = 0
  while (common < a.length && common < b.length && a[common] === b[common]) common++
  return [...a.slice(common).map(() => '..'), ...b.slice(common)].join('/') || '.'
}

/** Local counterpart of a remote path below one of the roots. */
function localCounterpart(run: Run, path: string): string | undefined {
  for (const root of run.request.roots) {
    if (root.local === undefined || (path !== root.remote.path && !isDescendant(path, root.remote.path))) continue
    return join(root.local, ...path.slice(root.remote.path.length).split('/').filter(Boolean).map(n => sanitizeLocalName(n)))
  }
  return undefined
}

function skipLink(run: Run, path: string): void {
  run.deps.log.info('Skipped a symbolic link without a usable target', { path })
  run.progress.skipped()
}

/** Addresses the file or folder behind a link. Its size and date are looked up when it is its turn. */
function followLink(unit: Unit, followed: Followed): void {
  Object.assign(unit, followed)
  unit.remote = { ...unit.remote, type: followed.folder ? 'directory' : 'file' }
  unit.source = { ...unit.source, folder: followed.folder }
  delete unit.source.size
  if (!followed.folder) unit.behind = true
}

/** Location behind followed links, passed on to the children. */
function inherit(folder: Unit, name: string, append: (parent: string, name: string) => string): Partial<Unit> {
  return folder.real === undefined ? {} : { real: append(folder.real, name), trail: folder.trail ?? [] }
}

/** A file that exists, but whose name cannot be decrypted. */
function countUnreadable(run: Run): ListOptions['onUnreadable'] {
  return ({ path, reason }) => { run.progress.failed(); run.report(new BackendError('vault-failure', reason, { path })) }
}

// ---- directions

async function walkDownload(run: Run, folder: Unit, emit: Emit): Promise<void> {
  const names = new LocalNames()
  await listRemote(run, run.source, folder.remote, async (item, key, session) => {
    if (!run.down.accept(item.name, isFolder(item))) return
    const unit: Unit = {
      id: `${folder.id}/${key}`, way: 'down', folder: isFolder(item), remote: refOf(item), source: factsOf(item),
      local: join(folder.local!, names.choose(item.name)), ...inherit(folder, item.name, joinPath),
    }
    if (item.type === 'symlink') {
      const link = await resolveRemoteLink(run, session, folder, item)
      if (!link) return skipLink(run, item.path)
      followLink(unit, link.followed)
      const target = 'link' in link ? localCounterpart(run, link.link) : undefined
      if (target !== undefined) unit.link = relative(localDirname(unit.local!), target) || '.'
      else if (link.followed.folder && !link.followed.real) return skipLink(run, item.path)
    }
    emit(unit)
  }, countUnreadable(run))
}

async function walkUpload(run: Run, folder: Unit, emit: Emit): Promise<void> {
  const find = await targetNames(run, run.source, folder, folder.remote), names = new RemoteNames(run.source), seen = Date.now()
  for await (const batch of listLocal(folder.local!)) {
    for (const entry of batch) {
      if (run.signal.aborted) return
      const name = remoteName(entry.name)
      if (!run.up.accept(name, entry.facts.folder)) continue
      const link = entry.link ? await resolveLocalLink(run, folder, entry) : undefined
      if (entry.link && !link) { skipLink(run, entry.path); continue }
      const facts = link?.facts ?? entry.facts
      const chosen = names.choose(name), path = joinPath(folder.remote.path, chosen)
      const existing = find?.(chosen, facts.folder)
      const unit: Unit = {
        id: `${folder.id}/${entry.name}`, way: 'up', folder: facts.folder, local: entry.path, source: facts,
        remote: existing?.ref ?? inFolder(folder.remote, { path, type: facts.folder ? 'directory' : 'file' }), existing: existing?.facts ?? null, ...(find && { seen }),
        ...inherit(folder, entry.name, (parent, child) => resolve(parent, child)), ...link?.followed,
      }
      if (link?.link !== undefined) unit.link = relativeLink(path, link.link)
      emit(unit)
    }
  }
}

async function walkCopy(run: Run, folder: Unit, emit: Emit): Promise<void> {
  const find = await targetNames(run, run.target, folder, folder.target!), names = new RemoteNames(run.target), seen = Date.now()
  const partial = folder.partial || run.journal.has(begunKey(folder, folder.target!.path))
  await listRemote(run, run.source, folder.remote, async (item, key, session) => {
    const chosen = names.choose(item.name), path = joinPath(folder.target!.path, chosen)
    const existing = find?.(chosen, isFolder(item) || item.linkTargetType === 'directory')
    const unit: Unit = {
      id: `${folder.id}/${key}`, way: 'copy', folder: isFolder(item), remote: refOf(item), source: factsOf(item),
      target: existing?.ref ?? inFolder(folder.target, { path, type: isFolder(item) ? 'directory' : 'file' }), existing: existing?.facts ?? null, ...(find && { seen }), ...(partial && { partial }),
      ...inherit(folder, item.name, joinPath),
    }
    if (item.type === 'symlink') {
      const link = await resolveRemoteLink(run, session, folder, item)
      if (!link || (!('link' in link) && link.followed.folder && !link.followed.real)) return skipLink(run, item.path)
      followLink(unit, link.followed)
      if (!existing) unit.target = inFolder(folder.target, { path, type: unit.folder ? 'directory' : 'file' })
      const root = 'link' in link ? run.request.roots.find(r => r.remote.path === link.link || isDescendant(link.link, r.remote.path)) : undefined
      if (root?.target && 'link' in link) unit.link = relativeLink(path, normalizePath(root.target.path + '/' + link.link.slice(root.remote.path.length)))
    }
    emit(unit)
  }, countUnreadable(run))
}
