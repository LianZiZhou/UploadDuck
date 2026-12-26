import { randomBytes } from 'node:crypto'
import type { CopyFeature, DeleteFeature, MoveFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import { mapLimit, runOnce, throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isDescendant, joinPath, makeItem } from '../../core/util/paths.ts'
import type { Env } from './content.ts'
import { isNotFound } from './errors.ts'
import { SELECT, decodeId, encodeId, isFolderItem, itemUrl, resolvedOf, sameItem, toItem, toVersion, toVolume } from './items.ts'
import type { DriveRef, Resolved } from './items.ts'
import { mapName, toServerName } from './names.ts'
import type { DriveItem, DriveItemVersion } from './types.ts'

const PAGE_SIZE = 1000
/** Deletions per `$batch` request. */
const BATCH = 20

const withSignal = (signal?: AbortSignal) => signal ? { signal } : {}
/** Names are compared without case. */
const comparable = (path: string) => path.normalize('NFC').toLowerCase()

export async function* list(env: Env, directory: PathRef, signal?: AbortSignal, again = true): AsyncGenerator<RemoteItem[]> {
  const { graph, tree } = env
  const node = await tree.open(directory, signal)
  if (node.kind !== 'item') { yield await tree.children(node, directory.path, signal); return }
  let started = false
  try {
    for await (const page of graph.pages<DriveItem>({ url: `${itemUrl(node.target)}/children`, query: { $top: PAGE_SIZE, $select: SELECT }, ...withSignal(signal) })) {
      started = true
      yield page.filter(json => json.name).map(json => {
        const resolved = resolvedOf(json, node.target.drive)
        const path = joinPath(directory.path, json.name!)
        if (isFolderItem(json)) tree.remember(path, { kind: 'item', ...resolved })
        return toItem(json, path, resolved)
      })
    }
  } catch (e) {
    // The id may belong to a folder that was replaced by another one with the same name.
    const known = tree.forget(directory.path) || directory.fileId !== undefined
    if (!again || started || !known || !isNotFound(e)) throw e
    yield* list(env, { path: directory.path, type: directory.type }, signal, false)
  }
}

export async function stat({ graph, tree }: Env, ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
  const { path } = ref
  if (path === '/') { await tree.open(ref, signal); return makeItem('/', 'directory') }
  const volume = tree.volume(path)
  if (!volume) {
    const node = await tree.open(ref, signal)
    return toVolume(path, {}, ref.fileId ?? (node.kind === 'site' ? `site:${node.site}` : undefined))
  }
  if (ref.versionId !== undefined) {
    const resolved = await tree.resolve(ref, signal)
    return toVersion(await graph.json<DriveItemVersion>({ url: `${itemUrl(resolved.target)}/versions/${encodeURIComponent(ref.versionId)}`, ...withSignal(signal) }), path, encodeId(resolved))
  }
  const known = ref.fileId === undefined ? undefined : decodeId(ref.fileId)
  const byId = known && await graph.json<DriveItem>({ url: itemUrl(known.target), query: { $select: SELECT }, ...withSignal(signal) })
    .then(json => ({ json, resolved: known }), e => { if (isNotFound(e)) return undefined; throw e })
  const { json, resolved } = byId ?? await tree.fetch(path, signal)
  if (volume === path && json.root) return toVolume(path, json, encodeId(resolved))
  return toItem(json, path, resolved)
}

export async function mkdir({ graph, tree }: Env, directory: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
  if (tree.isFixed(directory.path)) throw new BackendError('unsupported', 'Folders can only be created inside of a drive', { path: directory.path })
  const name = toServerName(basename(directory.path))
  return tree.inFolder(directory.path, async folder => {
    const json = await graph.json<DriveItem>({
      method: 'POST', url: `${itemUrl(folder)}/children`, json: { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }, ...withSignal(signal),
    })
    const path = joinPath(dirname(directory.path), json.name ?? name)
    const resolved = resolvedOf(json, folder.drive)
    tree.remember(path, { kind: 'item', ...resolved })
    return toItem(json, path, resolved)
  }, signal)
}

/** The entry itself, for operations that must not touch the target of a shortcut. */
async function ownEntry({ tree }: Env, ref: PathRef, signal?: AbortSignal): Promise<Resolved> {
  const resolved = tree.isFixed(ref.path) ? undefined : await tree.resolve(ref, signal)
  if (!resolved || resolved.own.item === 'root') throw new BackendError('unsupported', `${ref.path} cannot be moved or deleted`, { path: ref.path })
  return resolved
}

/** Renames or moves an item within its drive. `parent` is the id of the new folder. */
function rename({ graph }: Env, item: DriveRef, name: string, parent?: string, options: { signal?: AbortSignal; pauseSignal?: AbortSignal } = {}): Promise<DriveItem> {
  return runOnce(() => graph.json<DriveItem>({ method: 'PATCH', url: itemUrl(item), json: { name, ...(parent !== undefined && { parentReference: { id: parent } }) }, ...options }), async () => {
    const json = await graph.json<DriveItem>({ url: itemUrl(item), query: { $select: SELECT }, ...options })
    return json.name === name && (parent === undefined || json.parentReference?.id === parent) ? json : undefined
    // Repetitions are up to the caller: the item is addressed by its id, so that they do no harm.
  }, { retries: 0, ...withSignal(options.signal) })
}

/**
 * Runs `attempt`. When something is in its way that may be replaced, that steps aside for a second attempt and is moved
 * to the recycle bin only after this one has succeeded. The recycle bin of work accounts cannot be restored from here.
 */
async function overwriting<T>(env: Env, source: string, entry: DriveRef, target: string, overwrite: boolean, attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const { graph, tree } = env
  try {
    return await attempt()
  } catch (e) {
    // Replacing a parent folder of the source would delete the source as well.
    if (!overwrite || !(e instanceof BackendError) || e.code !== 'conflict' || isDescendant(comparable(source), comparable(target))) throw e
    const { json, resolved: { own, target: content } } = await tree.fetch(target, signal)
    if (own.item === 'root' || sameItem(own, entry)) throw e
    // A shortcut may be described by the item it leads to, which has a name of its own.
    const name = sameItem(own, content) && json.name ? json.name : mapName(basename(target))
    // Names have at most 255 characters.
    const aside = `${name.slice(0, 240).toWellFormed()}.${randomBytes(4).toString('hex')}`
    let result: T
    let moved = false
    try {
      // A cancelled request may take effect nevertheless, and nobody would give the item its name back.
      await rename(env, own, aside, undefined, signal && { pauseSignal: signal })
      moved = true
      tree.forget(target)
      throwIfAborted(signal)
      result = await attempt()
    } catch (failure) {
      if (!moved && isCanceled(failure)) throw failure
      await rename(env, own, name).catch(() => {
        throw new BackendError('conflict', `The operation failed, and ${target} could not be put back. Its previous contents are in “${aside}”`, { path: target, cause: failure })
      })
      throw failure
    }
    await graph.send({ method: 'DELETE', url: itemUrl(own) }).catch((failure: unknown) => {
      if (isNotFound(failure)) return
      // Not the original error, which may ask for a repetition of the complete operation.
      throw new BackendError('conflict', `${target} was replaced, but its previous contents could not be deleted. They are in “${aside}”`, { path: target, cause: failure })
    })
    return result
  }
}

export function move(env: Env): MoveFeature {
  const { graph, tree } = env
  return {
    recursive: true,
    // Items cannot be moved to another drive.
    supported: (source, target) => source.versionId === undefined && !tree.isFixed(source.path) && !tree.isFixed(target.path) && tree.volume(source.path) === tree.volume(target.path),
    async run(source, target, { overwrite = false, signal } = {}) {
      const entry = await ownEntry(env, source, signal)
      if (tree.isFixed(target.path)) throw new BackendError('unsupported', 'Items can only be moved to a folder inside of a drive', { path: target.path })
      const name = toServerName(basename(target.path))
      const moved = await tree.inFolder(target.path, async folder => {
        // A shortcut on the way leads to another drive.
        if (folder.drive !== entry.own.drive) return undefined
        const parent = dirname(source.path) === dirname(target.path) ? undefined : await tree.realId(folder, signal)
        const json = await overwriting(env, source.path, entry.own, target.path, overwrite, () => rename(env, entry.own, name, parent, withSignal(signal)), signal)
        const resolved = encodeId(entry).includes('>') ? entry : resolvedOf(json, folder.drive)
        return toItem(json, joinPath(dirname(target.path), json.name ?? name), resolved)
      }, signal)
      if (moved) {
        tree.forget(source.path)
        tree.forget(target.path)
        return moved
      }
      const copied = await copy(env).run(source, target, { overwrite, ...withSignal(signal) })
      await graph.send({ method: 'DELETE', url: itemUrl(entry.own), ...withSignal(signal) })
      tree.forget(source.path)
      return copied
    },
  }
}

export function copy(env: Env): CopyFeature {
  const { graph, tree } = env
  return {
    recursive: true,
    supported: (source, target) => source.versionId === undefined && !tree.isFixed(source.path) && !tree.isFixed(target.path)
      && (!env.personal || tree.volume(source.path) === tree.volume(target.path)),
    async run(source, target, { overwrite = false, signal } = {}) {
      // The service would delete the file to replace it by itself.
      if (comparable(source.path) === comparable(target.path)) throw new BackendError('conflict', 'The source and target of the copy are the same', { path: target.path })
      const { target: content } = await tree.resolve(source, signal)
      if (tree.isFixed(target.path)) throw new BackendError('unsupported', 'Items can only be copied to a folder inside of a drive', { path: target.path })
      const name = toServerName(basename(target.path))
      const json = await tree.inFolder(target.path, async folder => {
        const parentReference = { driveId: folder.drive, id: await tree.realId(folder, signal) }
        // OneDrive for home does not support a conflict behaviour, and folders can never be replaced.
        const query = env.personal ? {} : { '@microsoft.graph.conflictBehavior': overwrite && source.type === 'file' ? 'replace' : 'fail' }
        const id = await overwriting(env, source.path, content, target.path, overwrite, async () => {
          const response = await graph.send({ method: 'POST', url: `${itemUrl(content)}/copy`, query, json: { parentReference, name }, ...withSignal(signal) })
          const monitor = response.header('location')
          if (!monitor) throw new BackendError('interoperability', 'The server did not return an address to monitor the copy', { path: source.path })
          return graph.monitor(new URL(monitor, response.url).href, signal)
        }, signal)
        tree.forget(target.path)
        if (id === undefined) return undefined
        return graph.json<DriveItem>({ url: itemUrl({ drive: folder.drive, item: id }), query: { $select: SELECT }, ...withSignal(signal) })
      }, signal)
      if (json) return toItem(json, joinPath(dirname(target.path), json.name ?? name), resolvedOf(json, ''))
      const found = await tree.fetch(target.path, signal)
      return toItem(found.json, joinPath(dirname(target.path), found.json.name ?? name), found.resolved)
    },
  }
}

/** Permanent deletion is a separate action; DELETE moves to the recycle bin. */
async function remove(env: Env, items: PathRef[], permanent: boolean, { signal, onDeleted }: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
  const { graph, tree } = env
  const version = items.find(i => i.versionId !== undefined)
  if (version) throw new BackendError('unsupported', 'Single versions cannot be deleted', { path: version.path })
  // Folders are deleted with their contents, so that items below them must not be requested again.
  const paths = new Set(items.map(i => i.path))
  const topOf = (path: string): string => {
    let top = path
    for (let p = dirname(path); p !== '/'; p = dirname(p)) if (paths.has(p)) top = p
    return top
  }
  const groups = Map.groupBy(items, i => topOf(i.path))
  const tops = items.filter(i => topOf(i.path) === i.path)
  for (let start = 0; start < tops.length; start += BATCH) {
    const chunk = tops.slice(start, start + BATCH)
    const entries = await mapLimit(chunk, 4, item => ownEntry(env, item, signal))
    const request = (entry: (typeof entries)[number], purge: boolean) => purge && !encodeId(entry).includes('>')
      ? { method: 'POST', url: `${itemUrl(entry.own)}/permanentDelete` }
      : { method: 'DELETE', url: itemUrl(entry.own) }
    const send = async (indexes: number[], purge: boolean): Promise<(BackendError | undefined)[]> => {
      const requests = indexes.map(i => request(entries[i]!, purge))
      if (requests.length > 1) return (await graph.batch(requests, signal)).map(r => r.error)
      return Promise.all(requests.map(r => graph.send({ ...r, ...withSignal(signal) }).then(() => undefined, e => { if (e instanceof BackendError && e.code !== 'canceled') return e; throw e })))
    }
    const run = async (indexes: number[], purge: boolean, retries = env.options.getNumber('connection.retry', 1)): Promise<(BackendError | undefined)[]> => {
      const errors = await send(indexes, purge).catch((e: unknown) => {
        if (!(e instanceof BackendError) || !e.retriable) throw e
        return indexes.map(() => e)
      })
      // Long pauses are left to the caller.
      const open = indexes.filter((_, n) => errors[n]?.retriable && errors[n].retryAfter === undefined)
      if (!open.length || retries <= 0) return errors
      await graph.sleep(1000, signal)
      const second = await run(open, purge, retries - 1)
      // Whatever cannot be found any more was deleted by the first request, whose reply was lost.
      open.forEach((i, n) => { errors[indexes.indexOf(i)] = isNotFound(second[n]) ? undefined : second[n] })
      return errors
    }
    const all = chunk.map((_, i) => i)
    const errors = await run(all, permanent)
    // Not every library offers permanent deletion. The recycle bin is the next best thing.
    const refused = permanent ? all.filter(i => errors[i]?.code === 'unsupported') : []
    if (refused.length) (await run(refused, false)).forEach((error, i) => { errors[refused[i]!] = error })
    chunk.forEach((item, i) => {
      if (errors[i]) return
      tree.forget(item.path)
      for (const deleted of groups.get(item.path)!) onDeleted?.(deleted)
    })
    const failed = errors.findIndex(e => e !== undefined)
    if (failed >= 0) {
      const { code, message, status, retryAfter } = errors[failed]!
      throw new BackendError(code, message, { path: chunk[failed]!.path, ...(status !== undefined && { status }), ...(retryAfter !== undefined && { retryAfter }) })
    }
  }
}

export function deletion(env: Env): DeleteFeature {
  return {
    recursive: true,
    // OneDrive for home only has the recycle bin, although the reference claims otherwise.
    run: (items, options) => remove(env, items, !env.personal, options),
    trash: (items, options) => remove(env, items, false, options),
  }
}
