import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import type { Readable } from 'node:stream'
import type { ListOptions, PathRef, RemoteItem, Session, WriteOptions } from '../core/contracts/index.ts'
import { privateFolder } from '../core/editor/private-folder.ts'
import { currentRef } from '../core/editor/replace.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { numbered } from '../core/transfer/names.ts'
import { Slots } from '../core/transfer/slots.ts'
import { mapLimit, throwIfAborted } from '../core/util/async.ts'
import { basename, childRef, isFolder, refOf } from '../core/util/paths.ts'
import { CountingStream } from '../core/util/streams.ts'

/** Access to a server for one task. Every step borrows a connection of its own, so that other tasks can go on in between. */
export interface Remote {
  readonly signal: AbortSignal
  /** Steps worth running at the same time. */
  readonly parallel: number
  /** Folder for files that pass through this computer. */
  readonly temp: string
  /**
   * `retries: 0` for steps that must not be repeated after the connection was lost. `signal` for tidying up, which has to be done
   * although the task was cancelled or has failed; it takes the place of the signal of the task.
   */
  use<T>(fn: (session: Session) => Promise<T>, options?: { retries?: number; signal?: AbortSignal }): Promise<T>
  status(text: string): void
}

const DELETE_BATCH = 1000
/** Time to remove an incomplete copy, also after the user has cancelled. */
const CLEANUP_MS = 10_000
/** Files in the temporary folder start with this and the id of the process they belong to. */
export const COPY_PREFIX = 'copy-'

const codeOf = (e: unknown) => toBackendError(e).code
/** Without the ids of the file that is there now. */
const placeOf = ({ path, type, region, parentId }: PathRef): PathRef => ({ path, type, ...(region !== undefined && { region }), ...(parentId !== undefined && { parentId }) })

async function find(session: Session, ref: PathRef, signal: AbortSignal): Promise<RemoteItem | undefined> {
  try { return await session.features.stat(ref, { signal }) } catch (e) {
    if (codeOf(e) === 'not-found') return undefined
    throw e
  }
}
export function statItem(remote: Remote, ref: PathRef): Promise<RemoteItem> {
  return remote.use(s => s.features.stat(ref, { signal: remote.signal }))
}
export function findItem(remote: Remote, ref: PathRef): Promise<RemoteItem | undefined> {
  return remote.use(s => find(s, ref, remote.signal))
}

/** Rejects when entries of a vault cannot be read, unless `onUnreadable` takes note of them. Whoever deletes afterwards has to rely on that. */
export function listFolder(remote: Remote, folder: PathRef, options: Pick<ListOptions, 'versions' | 'onUnreadable'> & { onChunk?: (items: RemoteItem[]) => void } = {}): Promise<RemoteItem[]> {
  const { versions, onUnreadable, onChunk } = options
  return remote.use(async s => {
    const items: RemoteItem[] = []
    for await (const chunk of s.features.list(folder, { signal: remote.signal, ...(versions && { versions }), ...(onUnreadable && { onUnreadable }) })) {
      throwIfAborted(remote.signal)
      for (const item of chunk) items.push(item)
      onChunk?.(chunk)
    }
    return items
  })
}

/**
 * Keeps the steps of an operation on many files within the limit, however deep the folders are. After a failure no further
 * step begins, and the failure is reported when those under way have ended.
 */
export async function together<T>(remote: Remote, fn: (remote: Remote) => Promise<T>): Promise<T> {
  const slots = new Slots(remote.parallel)
  const running = new Set<Promise<unknown>>()
  let failed = false
  const step: Remote = {
    ...remote,
    use: (run, options) => {
      const work = options?.signal ? remote.use(run, options) : slots.use(remote.signal, () => { if (failed) throw new BackendError('canceled'); return remote.use(run, options) })
      const ended = work.catch(() => undefined).finally(() => running.delete(ended))
      running.add(ended)
      return work
    },
  }
  try { return await fn(step) } catch (e) {
    failed = true
    // A step that fails is followed by its tidying up.
    do { await Promise.all(running); await setImmediate() } while (running.size)
    throw e
  }
}

export interface WalkOptions {
  /** Decides whether to go on without a folder that cannot be listed. */
  skip?(folder: PathRef, error: BackendError): boolean
  /** See `ListOptions`. */
  onUnreadable?: ListOptions['onUnreadable']
}
/** Passes everything below `folders` to `visit`, one listing at a time, in no particular order. Links are not followed. */
export async function walk(remote: Remote, folders: PathRef[], visit: (items: RemoteItem[], folder: PathRef) => void | Promise<void>, options: WalkOptions = {}): Promise<void> {
  const { skip, onUnreadable } = options
  let queue = [...folders], next = 0
  const running = new Set<Promise<void>>()
  const step = async (folder: PathRef) => {
    let items: RemoteItem[]
    try { items = await listFolder(remote, folder, onUnreadable && { onUnreadable }) } catch (e) {
      if (!remote.signal.aborted && skip?.(folder, toBackendError(e))) return
      throw e
    }
    for (const item of items) if (isFolder(item)) queue.push(refOf(item))
    await visit(items, folder)
  }
  try {
    while (next < queue.length || running.size) {
      throwIfAborted(remote.signal)
      while (next < queue.length && running.size < remote.parallel) {
        const task = step(queue[next++]!)
        running.add(task)
        task.then(() => running.delete(task), () => undefined)
      }
      // Removing the first of many elements one by one would be slow.
      if (next > 1000) { queue = queue.slice(next); next = 0 }
      await Promise.race(running)
    }
  } catch (e) {
    await Promise.allSettled(running)
    throw e
  }
}

/** Runs `fn` for the items and, when `recursive`, for everything below the folders among them, except links, which lead elsewhere. */
export async function forEach(remote: Remote, items: RemoteItem[], recursive: boolean, fn: (item: RemoteItem) => Promise<void>): Promise<void> {
  await mapLimit(items, remote.parallel, fn)
  if (recursive) await walk(remote, items.filter(isFolder), async found => { await mapLimit(found.filter(i => i.type !== 'symlink'), remote.parallel, fn) })
}

// ---- single steps that can be repeated

/**
 * Runs a change that must not happen twice. When the connection breaks before the answer arrives, nobody knows whether the
 * server has done the work: the repetition asks `done` first, and its result, if any, counts.
 */
export function change<T>(remote: Remote, run: (session: Session, repeated: boolean) => Promise<T>, done?: (session: Session) => Promise<T | undefined>): Promise<T> {
  let repeated = false
  return remote.use(async s => {
    const result = repeated ? await done?.(s) : undefined
    if (result !== undefined) return result
    const again = repeated
    repeated = true
    return run(s, again)
  })
}

/** Creates something that did not exist before. Finding it after a lost answer means that it was created. */
export function create(remote: Remote, target: PathRef, run: (session: Session) => Promise<RemoteItem>): Promise<RemoteItem> {
  return change(remote, run, async s => {
    const item = await find(s, target, remote.signal)
    if (!item || isFolder(item) !== isFolder(target)) return undefined
    return target.type === 'file' && item.attributes.size ? undefined : item
  })
}

async function removeBatch(remote: Remote, batch: PathRef[], trash = false): Promise<void> {
  const gone = new Set<string>()
  const key = (i: PathRef) => JSON.stringify([i.path, i.versionId, i.fileId])
  const onDeleted = (item: PathRef) => { gone.add(key(item)); remote.status(`Deleting ${basename(item.path)}`) }
  let repeated = false
  await remote.use(async s => {
    const feature = s.features.delete
    if (!feature) throw new BackendError('unsupported', 'Files cannot be deleted on this server')
    const o = { signal: remote.signal, onDeleted }
    const run = (items: PathRef[]) => trash && feature.trash ? feature.trash(items, o) : feature.run(items, o)
    if (!repeated) { repeated = true; return run(batch) }
    // What the lost attempt has deleted is missing now. One such file must not keep the others.
    for (const item of batch) if (!gone.has(key(item))) await run([item]).catch(e => { if (codeOf(e) !== 'not-found') throw e })
  })
}

// ---- deletion

/** Children are named without their version: deleting it for good would bring the one before back. */
async function* childrenFirst(remote: Remote, item: PathRef): AsyncGenerator<PathRef> {
  if (isFolder(item) && !item.versionId) for (const child of await listFolder(remote, item)) yield* childrenFirst(remote, currentRef(child))
  yield refOf(item)
}

/** Deletes files and folders with their contents. */
export async function deleteTree(remote: Remote, items: PathRef[], trash = false): Promise<void> {
  const whole = await remote.use(async s => Boolean(s.features.delete?.recursive || (trash && s.features.delete?.trash)))
  if (whole) return removeBatch(remote, items, trash)
  let batch: PathRef[] = []
  for (const item of items) {
    // Somebody may have put a link in place of the folder since it was listed. What it leads to must not be deleted.
    const link = isFolder(item) && !item.versionId && (await findItem(remote, item))?.type === 'symlink'
    for await (const ref of childrenFirst(remote, link ? { ...item, type: 'symlink' } : item)) {
      batch.push(ref)
      if (batch.length === DELETE_BATCH) { await removeBatch(remote, batch); batch = [] }
    }
  }
  if (batch.length) await removeBatch(remote, batch)
}

/** Deletes a folder whose contents were moved, unless something has arrived in the meantime. */
async function removeEmptied(remote: Remote, folder: PathRef, kept: string[]): Promise<void> {
  try {
    if ((await listFolder(remote, folder)).length) { kept.push(folder.path); return }
    await removeBatch(remote, [currentRef(folder)])
  } catch (e) {
    // Object stores have folders that exist only because of the files in them.
    if (codeOf(e) !== 'not-found') throw e
  }
}
function reportKept(kept: string[]): void {
  if (kept.length) throw new BackendError('conflict', `New files have appeared in ${basename(kept[0]!)} while it was being moved. They are still there`, { path: kept[0]! })
}

// ---- copies

/** Creates a folder. `existed` says whether it was there already, as far as the server tells. */
async function ensureFolder(remote: Remote, target: PathRef): Promise<{ folder: PathRef; existed: boolean }> {
  try {
    const folder = await remote.use(async s => {
      if (!s.features.mkdir) throw new BackendError('unsupported', 'Folders cannot be created on this server')
      return s.features.mkdir(target, { signal: remote.signal })
    })
    return { folder, existed: false }
  } catch (e) {
    const existing = await findItem(remote, target).catch(() => undefined)
    if (!existing || !isFolder(existing)) throw e
    return { folder: existing, existed: true }
  }
}

interface Placed { child: RemoteItem; target: PathRef; overwrite: boolean }
/**
 * Creates the target folder and finds a place in it for every child of `source`. Only what was there before is replaced:
 * children can have the same name, because some providers allow it or because the target ignores case.
 */
async function placeChildren(remote: Remote, source: PathRef, target: PathRef, overwrite: boolean): Promise<Placed[]> {
  const { folder, existed } = await ensureFolder(remote, target)
  const children = await listFolder(remote, source)
  const caseSensitive = await remote.use(async s => s.descriptor.caseSensitive)
  const key = (name: string) => caseSensitive ? name : name.normalize('NFC').toLowerCase()
  const before = new Set(existed || overwrite ? (await listFolder(remote, folder, { onUnreadable: () => undefined })).map(i => key(i.name)) : [])
  const used = new Set<string>()
  return children.map(child => {
    let name = child.name
    for (let n = 2; used.has(key(name)) || (n > 2 && before.has(key(name))); n++) name = numbered(child.name, n)
    used.add(key(name))
    return { child, target: childRef({ ...target, ...(folder.fileId !== undefined && { fileId: folder.fileId }) }, name, child.type), overwrite: before.has(key(name)) }
  })
}

/** `moved` collects what was copied, folders before their contents, for a move that deletes it afterwards. */
async function copy(remote: Remote, source: RemoteItem, target: PathRef, overwrite: boolean, moved?: RemoteItem[]): Promise<void> {
  remote.status(`${moved ? 'Moving' : 'Copying'} ${source.name}`)
  const folder = isFolder(source)
  const done = await change(remote, async (s, repeated) => {
    const { copy: feature } = s.features
    // Only files that are known to be copied may be deleted, therefore a folder is moved file by file.
    if (!feature?.supported(source, target) || (folder && (moved || !feature.recursive))) return false
    await feature.run(source, target, { signal: remote.signal, overwrite: overwrite || repeated })
    return true
  })
  if (folder && !done) {
    const children = await placeChildren(remote, source, target, overwrite)
    moved?.push(source)
    await mapLimit(children, remote.parallel, c => copy(remote, c.child, c.target, c.overwrite, moved))
    return
  }
  if (!done && !(source.type === 'symlink' && await copyLink(remote, source, target))) await streamFile(remote, source, target, overwrite, moved !== undefined)
  moved?.push(source)
}

async function copyLink(remote: Remote, source: RemoteItem, target: PathRef): Promise<boolean> {
  const { linkTarget } = source
  if (linkTarget === undefined || !await remote.use(async s => s.features.symlink !== undefined)) return false
  await create(remote, target, s => s.features.symlink!(target, linkTarget, { signal: remote.signal }))
  return true
}

/** Copies through this computer. `verify` asks the server afterwards whether everything has arrived. */
async function streamFile(remote: Remote, source: RemoteItem, target: PathRef, exists: boolean, verify: boolean): Promise<void> {
  const { signal } = remote
  const file: PathRef = { ...target, type: 'file' }
  // Attributes of a link, such as its size, say nothing about the file it leads to.
  const { size, modified, mode, contentType, metadata }: RemoteItem['attributes'] = source.type === 'symlink' ? {} : source.attributes
  const attributes: WriteOptions = { signal, ...(modified !== undefined && { modified }), ...(mode !== undefined && { mode }), ...(contentType !== undefined && { contentType }), ...(metadata && { metadata }) }
  const complete = (bytes: number) => {
    if (size === undefined || bytes === size) return
    throw new BackendError('interoperability', bytes < size ? `Only ${bytes} of ${size} bytes of ${source.name} could be read` : `${source.name} has changed while it was being copied`, { path: source.path })
  }
  /** The last attempt has left a part of the file, which looks like a whole one. */
  let partial = false
  const remove = async (s: Session) => { await s.features.delete?.run([file], { signal: AbortSignal.timeout(CLEANUP_MS) }).catch(() => undefined) }
  const discard = async (e: unknown): Promise<never> => {
    if (partial) await remote.use(remove, { retries: 0, signal: AbortSignal.timeout(CLEANUP_MS) }).catch(() => undefined)
    throw e
  }
  /** Writes to `target`, which a lost attempt may have left behind incomplete. */
  const write = async (s: Session, repeated: boolean, content: Readable, length: number | undefined): Promise<void> => {
    const counter = new CountingStream()
    // A failure reaches the writer through `counter`.
    pipeline(content, counter, { signal }).catch(() => undefined)
    try {
      await s.features.write!(file, counter, { ...attributes, exists: exists || repeated, ...(length !== undefined && { size: length }) })
      complete(counter.bytes)
    } catch (e) {
      // With `conflict` it is the file of somebody else.
      partial = !exists && codeOf(e) !== 'conflict'
      // Not while another attempt may follow: the server can carry out a deletion late, and would hit what that one has stored.
      if (partial && (signal.aborted || !toBackendError(e).retriable)) { partial = false; await remove(s) }
      throw e
    } finally { counter.destroy() }
    if (!verify) return
    const stored = (await s.features.stat(file, { signal })).attributes.size
    if (stored === counter.bytes) return
    const problem = stored === undefined ? `The server does not tell the size of the copy of ${source.name}` : `The copy of ${source.name} has ${stored} instead of ${counter.bytes} bytes`
    throw new BackendError('interoperability', `${problem}\nThe original was kept`, { path: source.path })
  }
  const direct = await change(remote, async (s, repeated) => {
    if (!s.features.write) throw new BackendError('unsupported', 'The connection is read-only')
    if (!s.concurrent) return false
    await write(s, repeated, await s.features.read(source, { signal }), size)
    return true
  }).catch(discard)
  if (direct) return
  // One connection cannot read and write at the same time.
  const local = join(await privateFolder(remote.temp), `${COPY_PREFIX}${process.pid}-${randomUUID()}`)
  try {
    const bytes = await remote.use(async s => {
      const output = createWriteStream(local, { mode: 0o600 })
      await pipeline(await s.features.read(source, { signal }), output, { signal })
      return output.bytesWritten
    })
    complete(bytes)
    await change(remote, (s, repeated) => write(s, repeated, createReadStream(local), bytes)).catch(discard)
  } finally {
    await rm(local, { force: true }).catch(() => undefined)
  }
}

/** Copies on the server when it can, otherwise through this computer. Existing files are replaced, folders are merged. */
export function copyTree(remote: Remote, source: RemoteItem, target: PathRef, overwrite = false): Promise<void> {
  return together(remote, r => copy(r, source, target, overwrite))
}

/** Whether `moveTree` or `copyTree` hands the whole folder to the server instead of going through its files. */
export function isServerSide(remote: Remote, how: 'move' | 'copy', source: PathRef, target: PathRef): Promise<boolean> {
  return remote.use(async s => {
    const feature = how === 'move' ? s.features.move : s.features.copy
    return feature?.supported(source, target) === true && feature.recursive
  })
}

// ---- moves

export interface MoveOptions {
  overwrite?: boolean
  /** The server knows source and target as the same file, because it ignores case. */
  same?: boolean
}

function moveOnServer(remote: Remote, source: RemoteItem, target: PathRef, { overwrite = false, same = false }: MoveOptions): Promise<RemoteItem> {
  const o = { signal: remote.signal }
  return change(remote, async (s, repeated) => {
    // A folder at the target that was not there before holds a part of this one. Replacing it would destroy that part.
    if (repeated && isFolder(source) && !overwrite && !same && await find(s, placeOf(target), remote.signal)) {
      throw new BackendError('conflict', `The connection was lost while ${source.name} was being moved. Its contents may be in both places now`, { path: source.path })
    }
    return s.features.move!.run(source, target, { ...o, overwrite: overwrite || (repeated && !same && !isFolder(source)) })
  }, async s => {
    const there = await find(s, placeOf(target), remote.signal)
    if (!there || same) return undefined
    if (there.fileId !== undefined && there.fileId === source.fileId) return there
    return await find(s, placeOf(source), remote.signal) ? undefined : there
  })
}

/** Moves the contents one by one and collects the folders that could not be deleted. */
async function move(remote: Remote, source: RemoteItem, target: PathRef, options: MoveOptions, kept: string[]): Promise<void> {
  remote.status(`Moving ${source.name}`)
  const folder = isFolder(source)
  const how = await remote.use(async s => {
    const { move: feature } = s.features
    return !feature?.supported(source, target) ? 'copy' : folder && !feature.recursive ? 'children' : 'server'
  })
  if (how === 'server') { await moveOnServer(remote, source, target, options); return }
  if (options.same) throw new BackendError('unsupported', 'The server cannot change only the case of a name. Use a different name first', { path: source.path })
  if (how === 'children') {
    const children = await placeChildren(remote, source, target, options.overwrite ?? false)
    await mapLimit(children, remote.parallel, c => move(remote, c.child, c.target, { overwrite: c.overwrite }, kept))
    return removeEmptied(remote, source, kept)
  }
  const copied: RemoteItem[] = []
  await copy(remote, source, target, options.overwrite ?? false, copied)
  // Nothing is deleted unless everything has been copied, and nothing that has not.
  const files = copied.filter(i => !isFolder(i)).map(currentRef)
  for (let i = 0; i < files.length; i += DELETE_BATCH) await removeBatch(remote, files.slice(i, i + DELETE_BATCH))
  for (const item of copied.reverse()) if (isFolder(item)) await removeEmptied(remote, item, kept)
}

/** Moves on the server when it can, otherwise copies and deletes. */
export async function moveTree(remote: Remote, source: RemoteItem, target: PathRef, options: MoveOptions = {}): Promise<void> {
  const kept: string[] = []
  await together(remote, r => move(r, source, target, options, kept))
  reportKept(kept)
}

/** Number of files and bytes, including the contents of folders. */
export async function measure(remote: Remote, items: RemoteItem[]): Promise<{ size: number; files: number }> {
  const total = { size: 0, files: 0 }
  const add = (found: RemoteItem[]) => {
    for (const item of found) if (!isFolder(item)) { total.files++; total.size += item.attributes.size ?? 0 }
  }
  add(items)
  await walk(remote, items.filter(isFolder), (found, folder) => { add(found); remote.status(`Calculating size of ${basename(folder.path)}`) })
  return total
}
