import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import type { PathRef, RemoteItem, Session, UploadedPart, WriteOptions } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { mapLimit, throwIfAborted } from '../core/util/async.ts'
import { basename, isFolder, joinPath, refOf } from '../core/util/paths.ts'
import { bufferStream, chunked } from '../core/util/streams.ts'

/** Access to a server for one task. Every step borrows a connection of its own, so that other tasks can go on in between. */
export interface Remote {
  readonly signal: AbortSignal
  /** Steps worth running at the same time. */
  readonly parallel: number
  /** Folder for files that pass through this computer. */
  readonly temp: string
  /** `retries: 0` for steps that must not be repeated after the connection was lost. */
  use<T>(fn: (session: Session) => Promise<T>, options?: { retries?: number }): Promise<T>
  status(text: string): void
}

const DELETE_BATCH = 1000

export function statItem(remote: Remote, ref: PathRef): Promise<RemoteItem> {
  return remote.use(s => s.features.stat(ref, { signal: remote.signal }))
}

export async function findItem(remote: Remote, ref: PathRef): Promise<RemoteItem | undefined> {
  try { return await statItem(remote, ref) } catch (e) {
    if (toBackendError(e).code === 'not-found') return undefined
    throw e
  }
}

export function listFolder(remote: Remote, folder: PathRef, options: { versions?: boolean; onChunk?: (items: RemoteItem[]) => void } = {}): Promise<RemoteItem[]> {
  return remote.use(async s => {
    const items: RemoteItem[] = []
    for await (const chunk of s.features.list(folder, { signal: remote.signal, ...(options.versions && { versions: true }) })) {
      throwIfAborted(remote.signal)
      for (const item of chunk) items.push(item)
      options.onChunk?.(chunk)
    }
    return items
  })
}

/** Passes everything below `folders` to `visit`, one listing at a time, in no particular order. Links are not followed. */
export async function walk(remote: Remote, folders: PathRef[], visit: (items: RemoteItem[], folder: PathRef) => void | Promise<void>): Promise<void> {
  const queue = [...folders]
  const running = new Set<Promise<void>>()
  const step = async (folder: PathRef) => {
    const items = await listFolder(remote, folder)
    for (const item of items) if (isFolder(item)) queue.push(refOf(item))
    await visit(items, folder)
  }
  try {
    while (queue.length || running.size) {
      throwIfAborted(remote.signal)
      while (queue.length && running.size < remote.parallel) {
        const task = step(queue.shift()!)
        running.add(task)
        task.then(() => running.delete(task), () => undefined)
      }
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

async function* childrenFirst(remote: Remote, item: PathRef): AsyncGenerator<PathRef> {
  if (isFolder(item) && !item.versionId) for (const child of await listFolder(remote, item)) yield* childrenFirst(remote, child)
  yield refOf(item)
}

/** Deletes files and folders with their contents. */
export async function deleteTree(remote: Remote, items: PathRef[], trash = false): Promise<void> {
  const onDeleted = (item: PathRef) => remote.status(`Deleting ${basename(item.path)}`)
  const run = (batch: PathRef[]) => remote.use(async s => {
    const feature = s.features.delete
    if (!feature) throw new BackendError('unsupported', 'Files cannot be deleted on this server')
    const o = { signal: remote.signal, onDeleted }
    await (trash && feature.trash ? feature.trash(batch, o) : feature.run(batch, o))
  })
  const whole = await remote.use(async s => Boolean(s.features.delete?.recursive || (trash && s.features.delete?.trash)))
  if (whole) return run(items)
  let batch: PathRef[] = []
  for (const item of items) {
    for await (const ref of childrenFirst(remote, item)) {
      batch.push(ref)
      if (batch.length === DELETE_BATCH) { await run(batch); batch = [] }
    }
  }
  if (batch.length) await run(batch)
}

async function ensureFolder(remote: Remote, target: PathRef): Promise<void> {
  try {
    await remote.use(async s => {
      if (!s.features.mkdir) throw new BackendError('unsupported', 'Folders cannot be created on this server')
      await s.features.mkdir(target, { signal: remote.signal })
    })
  } catch (e) {
    const existing = await findItem(remote, target).catch(() => undefined)
    if (!existing || !isFolder(existing)) throw e
  }
}

const childOf = (target: PathRef, child: RemoteItem): PathRef => ({ path: joinPath(target.path, child.name), type: child.type })

/** Copies on the server when it can, otherwise through this computer. Existing files are replaced, folders are merged. */
export async function copyTree(remote: Remote, source: RemoteItem, target: PathRef, overwrite = false): Promise<void> {
  remote.status(`Copying ${source.name}`)
  const folder = isFolder(source)
  const done = await remote.use(async s => {
    const { copy } = s.features
    if (!copy?.supported(source, target) || (folder && !copy.recursive)) return false
    await copy.run(source, target, { signal: remote.signal, overwrite })
    return true
  })
  if (done) return
  if (folder) {
    await ensureFolder(remote, target)
    await mapLimit(await listFolder(remote, source), remote.parallel, child => copyTree(remote, child, childOf(target, child), true))
  } else if (source.type !== 'symlink' || !await copyLink(remote, source, target)) await streamFile(remote, source, target, overwrite)
}

async function copyLink(remote: Remote, source: RemoteItem, target: PathRef): Promise<boolean> {
  return remote.use(async s => {
    if (!s.features.symlink || source.linkTarget === undefined) return false
    await s.features.symlink(target, source.linkTarget, { signal: remote.signal })
    return true
  })
}

async function streamFile(remote: Remote, source: RemoteItem, target: PathRef, exists: boolean): Promise<void> {
  const { signal } = remote
  const { size, modified, mode, contentType, metadata } = source.attributes
  const attributes: WriteOptions = {
    exists, signal, ...(modified !== undefined && { modified }), ...(mode !== undefined && { mode }), ...(contentType !== undefined && { contentType }), ...(metadata && { metadata }),
  }
  const direct = await remote.use(async s => {
    if (!s.features.write) throw new BackendError('unsupported', 'The connection is read-only')
    if (!s.concurrent) return false
    const content = await s.features.read(source, { signal })
    try { await writeStream(s, { ...target, type: 'file' }, content, { ...attributes, ...(size !== undefined && { size }) }) } finally { content.destroy() }
    return true
  })
  if (direct) return
  // One connection cannot read and write at the same time.
  const file = join(remote.temp, `copy-${randomUUID()}`)
  await mkdir(remote.temp, { recursive: true })
  try {
    await remote.use(async s => pipeline(await s.features.read(source, { signal }), createWriteStream(file), { signal }))
    const bytes = (await stat(file)).size
    await remote.use(async s => {
      const content = createReadStream(file)
      try { await writeStream(s, { ...target, type: 'file' }, content, { ...attributes, size: bytes }) } finally { content.destroy() }
    })
  } finally {
    await rm(file, { force: true }).catch(() => undefined)
  }
}

/** Large files have to be sent in parts to many object stores. */
async function writeStream(session: Session, target: PathRef, content: Readable, options: WriteOptions): Promise<void> {
  const { multipart, write } = session.features
  const { size, signal } = options
  if (!multipart || size === undefined || size < multipart.threshold) return void await write!(target, content, options)
  const o = signal ? { signal } : {}
  const upload = await multipart.create(target, options)
  try {
    const parts: UploadedPart[] = []
    let offset = 0
    for await (const data of chunked(content, multipart.partSize(size))) {
      parts.push(await multipart.uploadPart(upload, parts.length + 1, bufferStream(data), { offset, size: data.length, ...o }))
      offset += data.length
    }
    await multipart.complete(upload, parts, o)
  } catch (e) {
    await multipart.abort(upload).catch(() => undefined)
    throw e
  }
}

/** Whether `moveTree` or `copyTree` hands the whole folder to the server instead of going through its files. */
export function isServerSide(remote: Remote, how: 'move' | 'copy', source: PathRef, target: PathRef): Promise<boolean> {
  return remote.use(async s => {
    const { move, copy } = s.features
    if (how === 'move' && move?.supported(source, target)) return move.recursive
    return copy?.supported(source, target) === true && copy.recursive
  })
}

/** Moves on the server when it can, otherwise copies and deletes. */
export async function moveTree(remote: Remote, source: RemoteItem, target: PathRef, overwrite = false): Promise<void> {
  remote.status(`Moving ${source.name}`)
  const folder = isFolder(source)
  const how = await remote.use(async s => {
    const { move } = s.features
    if (!move?.supported(source, target)) return 'copy'
    if (folder && !move.recursive) return 'children'
    await move.run(source, target, { signal: remote.signal, overwrite })
    return 'done'
  })
  if (how === 'done') return
  if (how === 'copy') {
    await copyTree(remote, source, target, overwrite)
    // Nothing is deleted unless everything has been copied.
    return deleteTree(remote, [refOf(source)])
  }
  await ensureFolder(remote, target)
  await mapLimit(await listFolder(remote, source), remote.parallel, child => moveTree(remote, child, childOf(target, child), true))
  await deleteTree(remote, [refOf(source)])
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
