import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { mapLimit, sleep } from '../../core/util/async.ts'
import { basename, dirname, joinPath } from '../../core/util/paths.ts'
import { chunked } from '../../core/util/streams.ts'
import { CreditShortage } from './connection.ts'
import type { ExchangeOptions, Operation, Reply } from './connection.ts'
import {
  Access, Attribute, close, create, Disposition, flush, Fsctl, HeaderFlag, ioctl, lock, LockFlag, Options, parseClose, parseCreate, parseDirectory, parseFileSystemSize, parseIoctl, parseRead, parseWrite,
  parseSecurity, queryDirectory, queryFileSystemSize, querySecurity, read, RELATED_FILE, setBasicInfo, setDeletion, setEndOfFile, setRename, setSecurity, Share, write,
} from './messages.ts'
import type { CreateParameters, DirectoryEntry, FileStatus } from './messages.ts'
import { isEntryName } from './names.ts'
import type { Place } from './namespace.ts'
import { DFS_LINK, isLink, parseReparsePoint } from './reparse.ts'
import { hasOwnPermissions } from './security.ts'
import { expectStatus, interruptible } from './server.ts'
import { hasStatus, SmbError, Status } from './status.ts'

export interface OpenFile {
  place: Place
  id: Buffer
  status: FileStatus
  snapshot: bigint | undefined
  /** Work after a failure that has to end before the file is closed. */
  ending?: Promise<void>
}
export type Parameters = Omit<CreateParameters, 'name'>
export interface Times { created?: number | undefined; modified?: number | undefined; attributes?: number }
export const hasTimes = (t: Times): boolean => t.created !== undefined || t.modified !== undefined

/** A copy request may name this many chunks of this size, unless the server reports lower limits. */
const COPY_LIMITS = { chunks: 16, chunkSize: 1024 * 1024, total: 16 * 1024 * 1024 }
/** Bytes of one transfer that may be in flight. */
const WINDOW = 16 * 1024 * 1024
const REPARSE_BUFFER = 16384
/** Attributes that clients may change ([MS-FSCC] 2.6). */
const SETTABLE = Attribute.READONLY | Attribute.HIDDEN | Attribute.SYSTEM | Attribute.ARCHIVE

/** Addresses an operation to the share. */
function on(place: Place, operation: Operation): Operation {
  return { ...operation, treeId: place.tree.id, encrypt: place.tree.encrypt }
}
function creation(place: Place, p: Parameters): Operation {
  const { server, tree, name } = place
  if (!tree.dfs) return on(place, create({ ...p, name }))
  return { ...on(place, create({ ...p, name: [server.host, tree.share, ...(name ? [name] : [])].join('\\') })), flags: HeaderFlag.DFS }
}
const call = async (file: OpenFile, operation: Operation, signal?: AbortSignal): Promise<Buffer> => file.place.server.call(on(file.place, operation), file.place.path, { signal })

/** Opens a file, runs one operation on it and closes it, all in one round trip. */
async function once(place: Place, p: Parameters, operation: Operation, signal?: AbortSignal): Promise<{ status: FileStatus; packet: Buffer }> {
  const [opened, done] = await closing(place, [creation(place, p), on(place, operation), on(place, close(RELATED_FILE))], signal)
  const { status } = parseCreate(expectStatus(opened!, place.path).packet)
  return { status, packet: expectStatus(done!, place.path).packet }
}

/** Closes what the first reply opened; for operations that were given up. */
const release = (place: Place) => async ([opened]: Reply[]): Promise<void> => {
  if (opened?.status === Status.SUCCESS) await place.server.chain([on(place, close(parseCreate(opened.packet).id))]).catch(() => undefined)
}

/** Sends a chain that opens a file with its first operation and closes it with the last one. */
async function closing(place: Place, operations: Operation[], signal?: AbortSignal): Promise<Reply[]> {
  // Servers may refuse everything behind a failure, including the end of the chain ([MS-SMB2] 3.3.5.2.7.2).
  const finish = async (replies: Reply[]) => { if (replies.at(-1)!.status !== Status.SUCCESS) await release(place)(replies) }
  const replies = await place.server.chain(operations, { signal, note: place.path, onLate: r => void finish(r) })
  await settle(finish(replies), signal)
  return replies
}

async function openAndClose(place: Place, p: Parameters, signal?: AbortSignal): Promise<FileStatus> {
  const [opened] = await closing(place, [creation(place, p), on(place, close(RELATED_FILE))], signal)
  return parseCreate(expectStatus(opened!, place.path).packet).status
}

function register(place: Place, reply: Reply, snapshot?: bigint): OpenFile {
  const file = { place, snapshot, ...parseCreate(expectStatus(reply, place.path).packet) }
  place.server.connection.opens.set(file.id.toString('hex'), { treeId: place.tree.id, encrypt: place.tree.encrypt })
  return file
}

export async function openFile(place: Place, p: Parameters, signal?: AbortSignal): Promise<OpenFile> {
  const [opened] = await place.server.chain([creation(place, p)], { signal, note: place.path, onLate: release(place) })
  return register(place, opened!, p.snapshot)
}

/** Reports the final attributes when the server supports it. */
export async function closeFile(file: OpenFile, signal?: AbortSignal): Promise<FileStatus | undefined> {
  file.place.server.connection.opens.delete(file.id.toString('hex'))
  return parseClose(await call(file, close(file.id, true), signal))
}
/** For use after a failure, or when the result does not matter. Always closes the file, but stops waiting for that on abort. */
export function abandon(file: OpenFile, signal?: AbortSignal): Promise<void> {
  return settle(closeFile(file), signal)
}
/** Waits for the end of a cleanup, whatever its result, unless the caller gives up. The server may have stalled. */
export function settle(cleanup: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  return interruptible(cleanup, signal).then(() => undefined, () => undefined)
}

/** Repeats an operation that adapts its size to the credits of the server. */
async function fitting<T>(attempt: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await attempt() } catch (e) { if (!(e instanceof CreditShortage) || i > 8) throw e }
  }
}

export interface Details extends FileStatus { reparseTag: number; target?: string }

/** Attributes of a file, folder or link; links are not followed. */
export async function getStatus(place: Place, signal?: AbortSignal, snapshot?: bigint): Promise<Details> {
  const p: Parameters = { access: Access.READ_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT, snapshot }
  const status = await openAndClose(place, p, signal)
  if (!(status.attributes & Attribute.REPARSE_POINT)) return { ...status, reparseTag: 0 }
  try {
    const { packet } = await once(place, p, ioctl(RELATED_FILE, Fsctl.GET_REPARSE_POINT, Buffer.alloc(0), REPARSE_BUFFER), signal)
    const { tag, target } = parseReparsePoint(parseIoctl(packet))
    return { ...status, reparseTag: tag, ...(target !== undefined && { target }) }
  } catch (e) {
    if (!(e instanceof SmbError)) throw e
    return { ...status, reparseTag: 0 }
  }
}

export interface Directory { file: OpenFile; first: DirectoryEntry[]; more: boolean }

/** Opens a folder and reads its first entries; small folders are complete after one round trip. */
export async function openDirectory(place: Place, signal?: AbortSignal, snapshot?: bigint): Promise<Directory> {
  const query = on(place, queryDirectory(RELATED_FILE, '*', 65536))
  const p: Parameters = { access: Access.READ_DATA | Access.READ_ATTRIBUTES, options: Options.DIRECTORY, snapshot }
  const [opened, ...pages] = await place.server.chain([creation(place, p), query, query], { signal, note: place.path, onLate: release(place) })
  const file = register(place, opened!)
  try {
    const first: DirectoryEntry[] = []
    let more = true
    for (const page of pages) more &&= collect(file, page, first)
    return { file, first, more }
  } catch (e) {
    await abandon(file, signal)
    throw e
  }
}

/** Returns false after the last page. */
function collect(file: OpenFile, reply: Reply, entries: DirectoryEntry[]): boolean {
  expectStatus(reply, file.place.path, Status.NO_MORE_FILES, Status.NO_SUCH_FILE)
  if (reply.status !== Status.SUCCESS) return false
  entries.push(...parseDirectory(reply.packet))
  return true
}

export async function* readDirectory({ file, first, more }: Directory, signal?: AbortSignal): AsyncGenerator<DirectoryEntry[]> {
  const { place } = file
  try {
    if (first.length) yield first
    while (more) {
      const entries: DirectoryEntry[] = []
      const [reply] = await fitting(() => place.server.chain([on(place, queryDirectory(file.id, '*', place.server.transactSize))], { signal }))
      more = collect(file, reply!, entries)
      if (entries.length) yield entries
    }
  } finally {
    await abandon(file, signal)
  }
}

/** Number of parallel requests. Grows while the server answers quickly, so that slow links are not flooded. */
class Pace {
  requests = 2
  readonly #limit: number
  constructor(size: number) { this.#limit = Math.max(2, Math.min(64, Math.floor(WINDOW / size))) }
  async measure<T>(request: Promise<T>): Promise<T> {
    const start = performance.now()
    const result = await request
    const elapsed = performance.now() - start
    if (elapsed < 500) this.requests = Math.min(this.#limit, this.requests + 1)
    else if (elapsed > 2000) this.requests = Math.max(1, this.requests - 1)
    return result
  }
}

const FIRST_READ = 65536

/** Opens a file together with its first bytes. `length` limits the range. */
export async function openContents(place: Place, offset: number, length: number, signal?: AbortSignal, snapshot?: bigint): Promise<Readable> {
  const p: Parameters = { access: Access.READ_DATA | Access.READ_ATTRIBUTES, options: Options.NON_DIRECTORY | Options.SEQUENTIAL_ONLY, snapshot }
  const wanted = Math.min(FIRST_READ, length)
  const [opened, reply] = await place.server.chain([creation(place, p), ...(wanted ? [on(place, read(RELATED_FILE, offset, wanted))] : [])], { signal, note: place.path, onLate: release(place) })
  const file = register(place, opened!)
  try {
    const first = !reply || expectStatus(reply, place.path, Status.END_OF_FILE).status === Status.END_OF_FILE ? Buffer.alloc(0) : parseRead(reply.packet)
    return readContents(file, first, offset + first.length, Math.min(file.status.size, offset + length), signal)
  } catch (e) {
    await abandon(file, signal)
    throw e
  }
}

/** Reads a range with several requests in flight and closes the file at the end. */
function readContents(file: OpenFile, first: Buffer, offset: number, end: number, signal?: AbortSignal): Readable {
  const stop = new AbortController()
  let started = false
  const stream = Readable.from((async function* () { started = true; yield* contents(file, first, offset, end, stop.signal) })(), { objectMode: false, highWaterMark: 1024 * 1024 })
  const destroy = stream._destroy
  stream._destroy = (e, callback) => {
    signal?.removeEventListener('abort', onAbort)
    // The generator can only end after its pending requests.
    stop.abort()
    if (!started) void abandon(file)
    destroy.call(stream, e, callback)
  }
  const onAbort = () => stream.destroy(new BackendError('canceled'))
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  return stream
}

/** `first` precedes `offset`. Closes the file at the end. */
async function* contents(file: OpenFile, first: Buffer, offset: number, end: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  try {
    if (first.length) yield first
    yield* ranges(file, offset, end, signal)
  } catch (e) {
    throw toBackendError(e, { fallback: 'interoperability', path: file.place.path })
  } finally {
    await abandon(file, signal)
  }
}

async function* ranges(file: OpenFile, offset: number, end: number, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const { server } = file.place
  const size = server.readSize
  const pace = new Pace(size)
  const queue: Promise<Buffer>[] = []
  const fill = () => {
    for (; offset < end && queue.length < pace.requests; offset += size) {
      const request = pace.measure(readRange(file, offset, Math.min(size, end - offset), signal))
      request.catch(() => undefined) // Reported when its turn comes.
      queue.push(request)
    }
  }
  fill()
  while (queue.length) {
    const data = await queue.shift()!
    fill()
    yield data
  }
}

/** Fails when the range is incomplete: whatever follows would take the place of the missing data. */
async function readRange(file: OpenFile, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  const parts: Buffer[] = []
  let done = 0
  while (done < length) {
    const { server } = file.place
    const [reply] = await fitting(() => server.chain([on(file.place, read(file.id, offset + done, Math.min(server.readSize, length - done)))], { signal }))
    const { status, packet } = expectStatus(reply!, file.place.path, Status.END_OF_FILE)
    if (status === Status.END_OF_FILE) break
    const data = parseRead(packet)
    if (!data.length) break
    parts.push(data)
    done += data.length
  }
  if (done < length) throw new BackendError('retriable', 'The file became shorter while it was read', { path: file.place.path })
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
}

/** Creates or replaces a small file in one round trip. Resolves with undefined when the server cannot take it at once. */
export async function writeSmall(place: Place, p: Parameters, data: Buffer, times: Times, signal?: AbortSignal): Promise<FileStatus | undefined> {
  if (data.length > place.server.writeSize) return undefined
  const operations = [creation(place, p)]
  if (data.length) operations.push(on(place, write(RELATED_FILE, 0, data)))
  if (hasTimes(times)) operations.push(on(place, setBasicInfo(RELATED_FILE, times)))
  operations.push(on(place, close(RELATED_FILE, true)))
  const replies = await closing(place, operations, signal)
  const closed = replies.map(r => expectStatus(r, place.path)).at(-1)!
  gaps.delete(keyOf(place))
  return data.length && parseWrite(replies[1]!.packet) !== data.length ? undefined : parseClose(closed.packet) ?? await getStatus(place, signal)
}

/**
 * Files of which a lost connection may have left later parts without earlier ones. Everything before the offset is there;
 * the size of the file says nothing.
 */
const gaps = new Map<string, number>()
const keyOf = ({ server, tree, name }: Place): string => `${server.address}/${tree.share}/${name}`.toLowerCase()
/** Up to where an unfinished upload can be continued. */
export const intactSize = (place: Place, size: number): number => Math.min(size, gaps.get(keyOf(place)) ?? size)

/**
 * Writes the stream from `offset` on and returns the number of bytes. After a failure the source is destroyed, and the file
 * is cut before the first byte that the server has not confirmed: the upload may be continued there.
 */
export async function writeContents(file: OpenFile, source: Readable, offset: number, signal?: AbortSignal): Promise<number> {
  const { server } = file.place
  const size = server.writeSize
  const pace = new Pace(size)
  const inFlight = new Set<Promise<void>>()
  /** Offsets in file order; those that failed stay. */
  const unconfirmed = new Set<number>()
  /** Requests that the server may still execute, even after an abort. */
  const arriving = new Set<Promise<unknown>>()
  const onSent = (replies: Promise<unknown>) => {
    const done: Promise<unknown> = replies.catch(() => undefined).finally(() => arriving.delete(done))
    arriving.add(done)
  }
  const start = offset
  let failure: BackendError | undefined
  const fail = (e: unknown) => { failure ??= toBackendError(e); source.destroy(failure) }
  const onAbort = () => fail(new BackendError('canceled'))
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  try {
    for await (const data of chunked(source, size)) {
      const at = offset
      unconfirmed.add(at)
      const request = pace.measure(writeRange(file, at, data, onSent, signal)).then(() => { unconfirmed.delete(at) }).catch(fail).finally(() => inFlight.delete(request))
      inFlight.add(request)
      offset += data.length
      while (inFlight.size >= pace.requests && !failure) await Promise.race(inFlight)
      if (failure) throw failure
    }
    await Promise.all(inFlight)
    if (failure) throw failure
    gaps.delete(keyOf(file.place))
    return offset - start
  } catch (e) {
    const cut = async () => {
      await Promise.all(inFlight)
      await Promise.all(arriving)
      const [end = offset] = unconfirmed
      await truncate(file, end).then(() => { gaps.delete(keyOf(file.place)) }, () => { gaps.set(keyOf(file.place), end) })
    }
    file.ending = cut()
    await settle(file.ending, signal)
    throw failure ?? toBackendError(e)
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

async function writeRange(file: OpenFile, offset: number, data: Buffer, onSent: ExchangeOptions['onSent'], signal?: AbortSignal): Promise<void> {
  while (data.length) {
    const { server, path } = file.place
    const written = parseWrite(await fitting(() => server.call(on(file.place, write(file.id, offset, data.subarray(0, server.writeSize))), path, { signal, onSent: onSent! })))
    if (!written || written > data.length) throw new BackendError('interoperability', 'The server did not store the data', { path: file.place.path })
    offset += written
    data = data.subarray(written)
  }
}

export async function truncate(file: OpenFile, size: number, signal?: AbortSignal): Promise<void> { await call(file, setEndOfFile(file.id, size), signal) }
export async function flushFile(file: OpenFile, signal?: AbortSignal): Promise<void> { await call(file, flush(file.id), signal) }
export async function setTimes(file: OpenFile, times: Times, signal?: AbortSignal): Promise<void> {
  await call(file, setBasicInfo(file.id, times), signal)
}

/** Creates an empty file or folder. */
export async function createEntry(place: Place, kind: 'file' | 'directory', signal?: AbortSignal): Promise<FileStatus> {
  const p: Parameters = {
    access: Access.READ_ATTRIBUTES | (kind === 'file' ? Access.WRITE_DATA : 0), disposition: Disposition.CREATE,
    options: kind === 'file' ? Options.NON_DIRECTORY : Options.DIRECTORY, attributes: kind === 'file' ? Attribute.NORMAL : Attribute.DIRECTORY,
  }
  return openAndClose(place, p, signal)
}

export async function setTimestamps(place: Place, times: Times, signal?: AbortSignal): Promise<void> {
  await once(place, { access: Access.WRITE_ATTRIBUTES | Access.READ_ATTRIBUTES }, setBasicInfo(RELATED_FILE, times), signal)
}

/** Checks that a folder exists, so that links on the way to it are resolved. */
export async function visit(place: Place, signal?: AbortSignal): Promise<void> {
  await openAndClose(place, { access: Access.READ_ATTRIBUTES, options: Options.DIRECTORY }, signal)
}

const refused = (place: Place) => new SmbError(Status.ACCESS_DENIED, { path: place.path, message: 'The server refuses the change. Another program may have the file, or one inside of the folder, in use' })
const writeProtected = (place: Place) => new SmbError(Status.ACCESS_DENIED, { path: place.path, message: 'The existing file is write-protected' })

/** With `replace`, resolves with false when the server could move the file but does not replace what is at the target. */
export async function rename(place: Place, target: Place, replace: boolean, signal?: AbortSignal): Promise<boolean> {
  const p: Parameters = { access: Access.DELETE | Access.READ_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT }
  const [opened, done] = await closing(place, [creation(place, p), on(place, setRename(RELATED_FILE, target.name, replace)), on(place, close(RELATED_FILE))], signal)
  expectStatus(opened!, place.path)
  if (replace && (done!.status === Status.ACCESS_DENIED || done!.status === Status.OBJECT_NAME_COLLISION)) return false
  if (done!.status === Status.ACCESS_DENIED) throw refused(place)
  expectStatus(done!, place.path)
  return true
}

/** New name in the folder of `place` for what is prepared or put aside there. */
const besides = (place: Place): Place => {
  const name = `.uduck-${randomUUID()}`
  return { ...place, name: [...place.name.split('\\').slice(0, -1), name].join('\\'), path: joinPath(dirname(place.path), name) }
}

/** Renames, and deletes what is at the target only when its replacement is in place. */
export async function replaceWith(place: Place, target: Place, signal?: AbortSignal): Promise<void> {
  if (await rename(place, target, true, signal)) return
  const existing = await getStatus(target, signal).catch(ignoreMissing)
  // The server does not replace folders.
  if (existing && existing.attributes & Attribute.DIRECTORY && place.name.toLowerCase() !== target.name.toLowerCase()) return replaceFolder(place, target, signal)
  if (existing && existing.attributes & Attribute.READONLY) throw writeProtected(target)
  // It does not replace open files either. Asking for exclusive access tells whether that is the reason.
  if (existing) await openAndClose(target, { access: Access.DELETE, share: Share.NONE, options: Options.OPEN_REPARSE_POINT }, signal)
  throw refused(target)
}

/** Puts the old folder aside and deletes it at the end. An abort ends the waiting, not the work: the folder must not stay under another name. */
function replaceFolder(place: Place, folder: Place, signal?: AbortSignal): Promise<void> {
  if (`${place.name}\\`.toLowerCase().startsWith(`${folder.name}\\`.toLowerCase())) throw new BackendError('conflict', 'A folder cannot be replaced by its own contents', { path: folder.path })
  const aside = besides(folder)
  const swap = async () => {
    await rename(folder, aside, false)
    try {
      await rename(place, folder, false)
    } catch (e) {
      const { code, message } = toBackendError(e)
      await rename(aside, folder, false).catch(() => { throw new BackendError(code, `${message}. The old folder is now called ${basename(aside.path)}`, { path: folder.path, cause: e }) })
      throw e
    }
    await removeTree(aside).catch(e => { throw new BackendError(toBackendError(e).code, 'The folder was replaced, but its old contents could not be deleted completely', { path: aside.path, cause: e }) })
  }
  return interruptible(swap(), signal)
}

/** Deletes a file, an empty folder or a link, including files with the read-only attribute. */
export async function remove(place: Place, signal?: AbortSignal): Promise<void> {
  const deletion = () => once(place, { access: Access.DELETE | Access.READ_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT }, setDeletion(RELATED_FILE), signal)
  try {
    await deletion()
  } catch (e) {
    if (!hasStatus(e, Status.CANNOT_DELETE)) throw e
    const { attributes } = await getStatus(place, signal)
    if (!(attributes & Attribute.READONLY)) throw e
    const setAttributes = (value: number, s?: AbortSignal) => once(place, { access: Access.WRITE_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT }, setBasicInfo(RELATED_FILE, { attributes: value }), s)
    const settable = attributes & SETTABLE
    await setAttributes(settable & ~Attribute.READONLY || Attribute.NORMAL, signal)
    try { await deletion() } catch (error) {
      await settle(setAttributes(settable), signal)
      throw error
    }
  }
}

/** Deletes a folder with its contents. Links inside are removed, not followed. */
export async function removeTree(place: Place, signal?: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await remove(place, signal)
    } catch (e) {
      if (!hasStatus(e, Status.DIRECTORY_NOT_EMPTY)) throw e
      // Deleted files stay visible while another program has them open.
      if (attempt > 3) throw e
      if (attempt > 0) await sleep(100 * 2 ** attempt, signal)
    }
    const children: DirectoryEntry[] = []
    for await (const page of readDirectory(await openDirectory(place, signal), signal)) children.push(...page)
    // Checked before anything is deleted, because the folder has to stay in these cases.
    for (const { name, reparseTag } of children) {
      const path = joinPath(place.path, name)
      if (!isEntryName(name)) throw new BackendError('invalid-filename', `The folder contains an entry with the invalid name ${JSON.stringify(name)}`, { path: place.path })
      if (reparseTag === DFS_LINK) throw new BackendError('unsupported', 'The folder contains a DFS link, which can only be deleted on the server', { path })
    }
    const isFolder = (child: DirectoryEntry) => (child.attributes & Attribute.DIRECTORY) !== 0 && !isLink(child.reparseTag)
    await mapLimit(children.filter(c => !isFolder(c)), 16, child => remove(childOf(place, child.name), signal).catch(ignoreMissing))
    for (const child of children.filter(isFolder)) await removeTree(childOf(place, child.name), signal).catch(ignoreMissing)
  }
}
const ignoreMissing = (e: unknown): undefined => { if (toBackendError(e).code !== 'not-found') throw e }
/** `name` is the one that the server knows. */
export const childOf = (parent: Place, name: string): Place => ({ ...parent, name: parent.name ? `${parent.name}\\${name}` : name, path: `${parent.path}/${name}` })

/**
 * Replaces an existing file by a copy of `from`, so that it has either the old or the new contents, whatever happens.
 * Permissions, attributes and date of creation stay the same. `p` allows reading and writing.
 */
export async function replaceContents(from: OpenFile, place: Place, p: Parameters, signal?: AbortSignal): Promise<void> {
  // A link is followed here, so that its target is replaced.
  const old = await openFile(place, { access: Access.READ_ATTRIBUTES | Access.READ_CONTROL, options: Options.NON_DIRECTORY }, signal)
  let security: Buffer | 'inherited' | 'unknown'
  try {
    if (old.status.attributes & Attribute.READONLY) throw writeProtected(place)
    security = await permissionsOf(old, signal)
  } finally {
    await abandon(old, signal)
  }
  const { modified } = from.status
  if (security === 'unknown') {
    // A new file could be open to more people than the old one, so this one is overwritten like by an upload.
    const file = await openFile(place, { ...p, disposition: Disposition.OPEN }, signal)
    try {
      await copyContents(from, file, signal)
      await truncate(file, from.status.size, signal)
      await setTimes(file, { modified }, signal)
      await closeFile(file, signal)
    } catch (e) {
      await abandon(file, signal)
      throw e
    }
    return
  }
  const own = security === 'inherited' ? undefined : security
  const temporary = besides(place)
  const file = await openFile(temporary, { ...p, access: p.access | (own ? Access.WRITE_DAC : 0), share: Share.NONE, disposition: Disposition.CREATE }, signal)
    .catch(e => { throw own && hasStatus(e, Status.ACCESS_DENIED) ? new SmbError(Status.ACCESS_DENIED, { path: place.path, cause: e, message: 'The existing file has its own permissions, which cannot be transferred to a new one' }) : e })
  try {
    if (own) await call(file, setSecurity(file.id, own), signal)
    await copyContents(from, file, signal)
    await setTimes(file, { modified, created: old.status.created, attributes: old.status.attributes & SETTABLE || Attribute.NORMAL }, signal)
    await closeFile(file, signal)
    await replaceWith(temporary, place, signal)
  } catch (e) {
    await settle(abandon(file).then(() => remove(temporary)), signal)
    throw e
  }
}

/** The access control list of a file, unless it merely has what every new file in the folder gets. */
async function permissionsOf(file: OpenFile, signal?: AbortSignal): Promise<Buffer | 'inherited' | 'unknown'> {
  try {
    const descriptor = Buffer.from(parseSecurity(await call(file, querySecurity(file.id), signal)))
    return hasOwnPermissions(descriptor) ? descriptor : 'inherited'
  } catch (e) {
    if (toBackendError(e).code === 'unsupported') return 'unknown'
    throw e
  }
}

/** Lets the server copy when it can; otherwise the data takes the way through this computer. */
export async function copyContents(from: OpenFile, to: OpenFile, signal?: AbortSignal): Promise<void> {
  if (from.place.server === to.place.server) {
    try {
      return await copyChunks(from, to, signal)
    } catch (e) {
      const { code } = toBackendError(e)
      // Some servers only copy inside of one share.
      if (code !== 'unsupported' && code !== 'access-denied' && code !== 'not-found' && code !== 'invalid-argument') throw e
    }
  }
  await writeContents(to, Readable.from(ranges(from, 0, from.status.size, signal), { objectMode: false }), 0, signal)
}

/** Copies inside of the server (FSCTL_SRV_COPYCHUNK). Rejects with `unsupported` when the server cannot do that. */
async function copyChunks(source: OpenFile, target: OpenFile, signal?: AbortSignal): Promise<void> {
  const { size } = source.status
  const key = parseIoctl(await call(source, ioctl(source.id, Fsctl.REQUEST_RESUME_KEY, Buffer.alloc(0), 32), signal)).subarray(0, 24)
  const limits = { ...COPY_LIMITS }
  let lowered = false
  for (let offset = 0; offset < size;) {
    const chunks: Buffer[] = []
    let total = 0
    while (chunks.length < limits.chunks && total < limits.total && offset + total < size) {
      const length = Math.min(limits.chunkSize, limits.total - total, size - offset - total)
      const chunk = Buffer.alloc(24)
      chunk.writeBigUInt64LE(BigInt(offset + total), 0)
      chunk.writeBigUInt64LE(BigInt(offset + total), 8)
      chunk.writeUInt32LE(length, 16)
      chunks.push(chunk)
      total += length
    }
    const head = Buffer.alloc(32)
    key.copy(head)
    head.writeUInt32LE(chunks.length, 24)
    const { server, tree, path } = target.place
    const [reply] = await server.chain([{ ...ioctl(target.id, Fsctl.COPYCHUNK, Buffer.concat([head, ...chunks]), 12), treeId: tree.id, encrypt: tree.encrypt }], { signal, note: path })
    // This error carries the limits of the server.
    if (reply!.status === Status.INVALID_PARAMETER && !lowered && reply!.packet.readUInt16LE(64) === 49) {
      const output = parseIoctl(reply!.packet)
      if (output.length >= 12) {
        limits.chunks = Math.min(limits.chunks, output.readUInt32LE(0))
        limits.chunkSize = Math.min(limits.chunkSize, output.readUInt32LE(4))
        limits.total = Math.min(limits.total, output.readUInt32LE(8))
        lowered = limits.chunks > 0 && limits.chunkSize > 0 && limits.total > 0
        if (lowered) continue
      }
    }
    const written = parseIoctl(expectStatus(reply!, path).packet).readUInt32LE(8)
    if (!written || written > total) throw new BackendError('interoperability', 'The server did not copy the data', { path })
    offset += written
  }
}

export async function getFreeSpace(place: Place, signal?: AbortSignal): Promise<{ total: number; available: number; free: number }> {
  return parseFileSystemSize((await once(place, { access: Access.READ_ATTRIBUTES }, queryFileSystemSize(RELATED_FILE), signal)).packet)
}

/** Tokens `@GMT-YYYY.MM.DD-HH.MM.SS` of the snapshots that contain the file. */
export async function listSnapshots(place: Place, signal?: AbortSignal): Promise<string[]> {
  const file = await openFile(place, { access: Access.READ_DATA | Access.READ_ATTRIBUTES }, signal)
  try {
    const query = async (length: number) => parseIoctl(await call(file, ioctl(file.id, Fsctl.ENUMERATE_SNAPSHOTS, Buffer.alloc(0), length), signal))
    let data = await query(65536)
    if (data.readUInt32LE(0) > data.readUInt32LE(4)) data = await query(12 + data.readUInt32LE(8))
    return data.toString('utf16le', 12).split('\0').filter(t => /^@GMT-\d{4}(\.\d\d){2}-\d\d(\.\d\d){2}$/.test(t))
  } finally {
    await abandon(file, signal)
  }
}

/** Denies writing to others; reading stays possible. The lock ends when the file is closed. */
export async function lockFile(place: Place, signal?: AbortSignal): Promise<OpenFile> {
  const file = await openFile(place, {
    access: Access.READ_DATA | Access.WRITE_DATA | Access.READ_ATTRIBUTES | Access.WRITE_ATTRIBUTES, share: Share.READ, options: Options.NON_DIRECTORY,
  }, signal)
  try {
    await setLock(file, true, signal)
    return file
  } catch (e) {
    await abandon(file, signal)
    throw e
  }
}
/** A shared lock also binds its owner, who has to suspend it for writing. The share mode keeps protecting the file. */
export async function setLock(file: OpenFile, locked: boolean, signal?: AbortSignal): Promise<void> {
  await call(file, lock(file.id, locked ? LockFlag.SHARED | LockFlag.FAIL_IMMEDIATELY : LockFlag.UNLOCK), signal)
}
