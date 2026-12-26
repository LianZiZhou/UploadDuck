import { createHash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, open, rm, stat, truncate, utimes } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Session } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { createHasher } from '../util/checksum.ts'
import { refOf } from '../util/paths.ts'
import { hashFile, sameHash } from './checksum.ts'
import { sameVersion } from './compare.ts'
import { resolveConflict } from './conflicts.ts'
import { localError } from './errors.ts'
import { JsonFile, renameLocal, statLocal } from './files.ts'
import type { Unit } from './model.ts'
import { factsOf, parentId, targetPath } from './model.ts'
import { PARTIAL } from './names.ts'
import type { FileProgress } from './progress.ts'
import type { Run } from './run.ts'
import { RESUMABLE, attempt } from './run.ts'
import { Samples } from './samples.ts'
import { closed, localSource } from './streams.ts'

const BLOCK = 512 * 1024
const LARGEST_SEGMENT = 64 * 1024 * 1024
/** Milliseconds between two saves of the position. */
const SAVE = 2000

/** Stored next to a partial file. */
interface PartialState {
  /** The remote file the data belongs to. */
  identity: string
  /** Size of the segments and how many bytes of each are complete. Absent when the data is contiguous. */
  segment?: number
  done?: number[]
  /** How much of contiguous data was certainly on the disk. After a power failure the file can be longer and have gaps. */
  stored?: number
}

/** Unfinished downloads keep the data next to the target, so that the target never holds an incomplete file. */
export function partialPath(target: string): string {
  const name = basename(target)
  const short = Buffer.byteLength(name) <= 230 ? name : name.slice(0, 60) + '-' + createHash('sha256').update(name).digest('hex').slice(0, 16)
  return join(dirname(target), short + PARTIAL)
}

/** Collects small chunks and writes one block while the next one arrives. */
class BlockWriter {
  readonly #file: FileHandle
  readonly #path: string
  readonly #stored: (bytes: number) => void
  #position: number
  #chunks: Uint8Array[] = []
  #size = 0
  #writing: Promise<void> | undefined

  constructor(file: FileHandle, path: string, position: number, stored: (bytes: number) => void) { this.#file = file; this.#path = path; this.#position = position; this.#stored = stored }

  async add(chunk: Uint8Array): Promise<void> {
    this.#chunks.push(chunk)
    this.#size += chunk.length
    if (this.#size >= BLOCK) await this.#start()
  }

  async flush(): Promise<void> { if (this.#size) await this.#start(); await this.#writing }

  async #start(): Promise<void> {
    await this.#writing
    const data = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks)
    this.#chunks = []; this.#size = 0
    this.#writing = this.#write(data)
    // Reported by the next call.
    this.#writing.catch(() => undefined)
  }

  async #write(data: Uint8Array): Promise<void> {
    try {
      for (let done = 0; done < data.length;) {
        const { bytesWritten } = await this.#file.write(data, done, data.length - done, this.#position)
        done += bytesWritten; this.#position += bytesWritten
        this.#stored(bytesWritten)
      }
    } catch (e) { throw localError(e, this.#path) }
  }
}

/** Moves a stream into the file at the pace of the bandwidth limit. Data received before a failure is kept. */
async function receive(run: Run, stream: Readable, writer: BlockWriter, file: FileProgress, o: { signal: AbortSignal; limit?: number; hash?: (data: Uint8Array) => void }): Promise<void> {
  const abort = () => { stream.destroy(new BackendError('canceled')) }
  stream.on('error', () => undefined)
  if (o.signal.aborted) abort()
  o.signal.addEventListener('abort', abort, { once: true })
  let left = o.limit ?? Infinity
  try {
    for await (const data of stream as AsyncIterable<Buffer>) {
      for (let rest = data.subarray(0, left); rest.length;) {
        const piece = rest.subarray(0, run.throttle.down.piece)
        rest = rest.subarray(piece.length)
        await run.throttle.down.take(piece.length)
        if (o.signal.aborted) throw new BackendError('canceled')
        o.hash?.(piece)
        file.add(piece.length)
        left -= piece.length
        await writer.add(piece)
      }
      if (left <= 0) break
    }
  } finally {
    o.signal.removeEventListener('abort', abort)
    stream.destroy()
    await writer.flush()
    await closed(stream)
  }
}

/** Downloads one file, continuing with the data of an interrupted attempt where possible. False when the existing file stays after all. */
export async function download(run: Run, unit: Unit, file: FileProgress): Promise<boolean> {
  const target = unit.local!, partial = partialPath(target), { permissions } = run.down
  // The folder of a selected file may not exist yet, for example the download folder.
  if (parentId(unit.id) === undefined) await mkdir(dirname(target), { recursive: true }).catch(e => { throw localError(e, dirname(target)) })
  if (unit.decision === 'append' && !await isBeginning(run, unit)) unit.decision = 'replace'
  // It stays until the new file is complete.
  const append = unit.decision === 'append' && await copyBeginning(run, unit, target, partial)
  const mode = permissions.file ?? (permissions.preserve ? unit.source.mode : undefined)
  await obtain(run, unit, file, partial, { append, ...(mode !== undefined && { mode: (mode & 0o666) | 0o600 }) })
  // Somebody may have stored another file there in the meantime.
  while (!await isUndisturbed(unit)) {
    if (run.request.kind === 'sync') throw new BackendError('conflict', 'The file has changed since it was compared', { path: target })
    unit.existing = undefined
    delete unit.decision
    if (!await resolveConflict(run, unit)) { await dropPartial(partial); return false }
    if (unit.decision) unit.decision = 'replace'
    run.pending.set(unit.id, targetPath(unit))
  }
  await finish(run, unit, partial, mode)
  return true
}

/** Whether the target is as it was when it was decided what to do with it. */
export async function isUndisturbed({ local, existing }: Unit): Promise<boolean> {
  const now = await statLocal(local!)
  return existing ? !!now && now.folder === existing.folder && now.size === existing.size && now.modified === existing.modified : !now
}

/** Fetches a file until the data is complete and right. */
export async function obtain(run: Run, unit: Unit, file: FileProgress, partial: string, o: { append?: boolean; mode?: number }): Promise<void> {
  for (let first = true; ; first = false) {
    // One stream is the best way to read a file that changes all the time.
    const fetched = await fetch(run, unit, file, partial, { ...o, append: first && !!o.append, single: !first })
    const problem = fetched.replaced ? 'replaced' : await examine(run, unit, partial, fetched.hash)
    if (!problem) return
    await dropPartial(partial)
    // Another attempt helps when the file is a new one, or when data of an earlier attempt may have been the reason.
    if (!first || (problem === 'damaged' && !fetched.resumed)) {
      throw new BackendError('checksum-mismatch', problem === 'replaced' ? 'The file was changed on the server while it was downloaded' : 'The checksum of the downloaded file does not match the checksum on the server', { path: unit.remote.path })
    }
    file.reset()
    // The existing file is not the beginning of this one after all.
    if (unit.decision) unit.decision = 'replace'
  }
}

/** Encrypted files that only a complete read can check are never resumed or divided. */
export async function readsWhole(run: Run, session: Session, unit: Unit): Promise<boolean> {
  return unit.whole ??= await session.features.ranges?.(refOf(unit.remote), { signal: run.signal }) === false
}

const askWhole = (run: Run, unit: Unit) => attempt(run, () => run.source.use(run.signal, session => readsWhole(run, session, unit)))

/** Whether the existing file, which another program has written, is the beginning of this one. */
function isBeginning(run: Run, unit: Unit): Promise<boolean> {
  const { size = 0 } = unit.existing ?? {}, samples = new Samples(refOf(unit.remote), localSource(unit.local!, size), run.signal)
  return attempt(run, () => run.source.use(run.signal, async session => !await readsWhole(run, session, unit) && await samples.beginning(session, size) === size))
}

/** False when an interrupted download has more of the file already. */
async function copyBeginning(run: Run, unit: Unit, target: string, partial: string): Promise<boolean> {
  const saved = await new JsonFile<PartialState>(partial + '.json', run.deps.log).read()
  if (!run.fresh && saved?.identity === identityOf(unit) && await stat(partial).then(s => s.size >= (unit.existing?.size ?? 0), () => false)) return false
  await dropPartial(partial)
  try {
    // Instant where the file system can share the data.
    await copyFile(target, partial, constants.COPYFILE_FICLONE_FORCE).catch(() => pipeline(createReadStream(target), createWriteStream(partial), { signal: run.signal }))
  } catch (e) {
    await dropPartial(partial).catch(() => undefined)
    throw run.signal.aborted ? new BackendError('canceled') : localError(e, partial)
  }
  return true
}

function identityOf({ remote, source }: Unit): string { return JSON.stringify([refOf(remote), source.size, source.modified, source.etag, source.checksum?.hash]) }

async function dropPartial(partial: string): Promise<void> {
  for (const path of [partial, partial + '.json']) await rm(path, { force: true }).catch(e => { throw localError(e, path) })
}

/**
 * Compares the data with the checksum on the server. Listings can be wrong about it, since S3 does not tell there that an
 * ETag is not an MD5 sum, so the file itself is asked before a download is given up.
 */
async function examine(run: Run, unit: Unit, path: string, hash: string | undefined): Promise<'damaged' | 'replaced' | undefined> {
  const listed = unit.source.checksum
  if (!listed || await verify(run, unit, path, hash)) return undefined
  if (await attempt(run, () => run.source.use(run.signal, session => changed(run, session, unit)))) return 'replaced'
  const { checksum } = factsOf(await attempt(run, () => run.source.use(run.signal, s => s.features.stat(refOf(unit.remote), { signal: run.signal }))))
  if (checksum && sameHash(checksum, listed)) return 'damaged'
  if (checksum) unit.source.checksum = checksum; else delete unit.source.checksum
  return await verify(run, unit, path, undefined) ? undefined : 'damaged'
}

async function verify(run: Run, unit: Unit, path: string, hash: string | undefined): Promise<boolean> {
  const expected = unit.source.checksum
  if (!run.down.checksum || !expected) return true
  if (hash === undefined) run.message('Verifying checksum of {0}')
  const actual = hash ?? (await hashFile(path, expected.algorithm, run.signal)).hash
  if (actual.length !== expected.hash.length) {
    // Some servers label a checksum with the wrong algorithm.
    run.deps.log.warn('Ignored an invalid checksum', { path: unit.remote.path, algorithm: expected.algorithm })
    return true
  }
  return sameHash(expected, { algorithm: expected.algorithm, hash: actual })
}

/** Attributes are set before the file gets its final name, so that others never see it half-finished. */
async function finish(run: Run, unit: Unit, partial: string, mode: number | undefined): Promise<void> {
  const target = unit.local!, { timestamps } = run.down
  await run.marks.apply(partial, target, unit.remote.path, parentId(unit.id) === undefined)
  try {
    if (mode !== undefined && process.platform !== 'win32') await chmod(partial, mode & 0o777)
    if (unit.source.modified !== undefined && (timestamps || run.request.kind === 'sync')) await utimes(partial, new Date(), new Date(unit.source.modified))
  } catch (e) { run.deps.log.warn('Cannot set attributes of a downloaded file', { path: target, error: String(e) }) }
  if (unit.existing && unit.decision !== 'append' && run.deps.trash) {
    await run.deps.trash(target).catch(e => run.deps.log.warn('Cannot move the replaced file to the trash', { path: target, error: String(e) }))
  }
  await renameLocal(partial, target)
  await rm(partial + '.json', { force: true })
}

interface Fetched { /** Checksum calculated on the way. */ hash?: string; /** Contains data of an earlier attempt. */ resumed: boolean; /** Another file has taken its place meanwhile. */ replaced?: boolean }

/** The data has to be on the disk before a name or a state file vouches for it: after a power failure it could be missing. */
async function flush(handle: FileHandle, path: string): Promise<void> {
  // Some network drives do not offer it.
  await handle.sync().catch(e => { if (!['EINVAL', 'ENOTSUP', 'ENOSYS', 'EPERM'].includes(String((e as NodeJS.ErrnoException).code))) throw localError(e, path) })
}

/** Fetches the contents of `unit.remote` into the file `partial`. `single` uses one stream only. */
async function fetch(run: Run, unit: Unit, file: FileProgress, partial: string, { append, single, mode }: { append: boolean; single: boolean; mode?: number }): Promise<Fetched> {
  const { size } = unit.source
  let keep = size !== undefined && size >= RESUMABLE
  const state = new JsonFile<PartialState>(partial + '.json', run.deps.log)
  const identity = identityOf(unit)
  let have = append || (keep && !run.fresh) ? await stat(partial).then(s => s.size, () => 0) : 0
  const saved = have && !append ? await state.read() : undefined
  let start = append ? have : saved?.identity === identity ? saved.done ? have : Math.min(have, Number(saved.stored) || 0) : 0
  if (size !== undefined && have > size) start = 0
  let segments = !single && run.options.getBoolean('queue.download.segments', true) && run.workers.size > 1 && size !== undefined && size >= run.options.getNumber('queue.download.segments.threshold', 10_485_760)
  if (!append && (have || segments) && await askWhole(run, unit)) { keep = segments = false; have = start = 0 }
  let plan = start && !append && size !== undefined ? savedSegments(saved, size, start) : undefined
  if (start && !append) {
    const samples = new Samples(refOf(unit.remote), localSource(partial, have), run.signal)
    // Neither size nor date prove that the data on the disk belongs to this file.
    start = await attempt(run, () => run.source.use(run.signal, async session => {
      if (saved?.done) return plan && await sameSegments(session, plan, samples) ? start : 0
      return samples.beginning(session, start)
    }))
    if (!start) plan = undefined
  }
  let handle: FileHandle | undefined
  try {
    handle = await open(partial, start ? 'r+' : 'w+', mode).catch(e => { throw localError(e, partial) })
    const data = handle
    if (!plan) await data.truncate(start)
    if (size !== undefined && keep && (segments || plan)) {
      const parts = plan ?? divide(run, size, start)
      try {
        await fetchSegments(run, unit, file, partial, data, size, parts, async () => {
          const { segment } = parts, done = [...parts.done]
          await flush(data, partial)
          await state.save(() => ({ identity, segment, done }))
        })
        // Segments of two versions would make a file that never existed.
        return { resumed: start > 0, replaced: await attempt(run, () => run.source.use(run.signal, session => changed(run, session, unit))) }
      } catch (e) {
        // Not every server can read from the middle of a file.
        if (!['unsupported', 'invalid-argument'].includes(toBackendError(e).code)) throw e
        start = 0
        file.reset()
        await handle.truncate(0)
      }
    }
    const save = async (stored: number) => {
      if (!keep) return
      await flush(data, partial)
      await state.save(() => ({ identity, stored }))
    }
    const fetched = await fetchStream(run, unit, file, partial, data, start, save)
    if (!keep) await flush(data, partial)
    return fetched
  } catch (e) {
    await handle?.close().catch(() => undefined)
    handle = undefined
    if (!keep || unit.whole) await dropPartial(partial).catch(() => undefined)
    throw e
  } finally { await handle?.close() }
}

async function fetchStream(run: Run, unit: Unit, file: FileProgress, path: string, handle: FileHandle, start: number, save: (stored: number) => Promise<void>): Promise<Fetched> {
  const wanted = run.down.checksum ? unit.source.checksum?.algorithm : undefined
  let stored = start
  let hasher = wanted && !start ? createHasher(wanted) : undefined
  file.reset(start)
  await save(start)
  let savedAt = Date.now()
  const restart = async () => {
    stored = 0
    // The old position must not vouch for the new data.
    await save(0)
    hasher = wanted && createHasher(wanted)
    file.reset()
    await truncate(path, 0).catch(e => { throw localError(e, path) })
  }
  /** Reads from the current position to the end. */
  const read = async (session: Session): Promise<void> => {
    const offset = stored, { size } = unit.source
    if (offset && offset === size) return
    let stream: Readable
    try { stream = await session.features.read(refOf(unit.remote), { signal: run.signal, ...(offset && { offset }) }) } catch (e) {
      if (!offset || !['unsupported', 'invalid-argument'].includes(toBackendError(e).code)) throw e
      await restart()
      return read(session)
    }
    const writer = new BlockWriter(handle, path, offset, bytes => {
      stored += bytes
      if (Date.now() - savedAt > SAVE) { savedAt = Date.now(); save(stored).catch(() => undefined) }
    })
    await receive(run, stream, writer, file, { signal: run.signal, ...(hasher && { hash: (data: Uint8Array) => hasher!.update(data) }) })
    if (stored === size) return
    // The connection ended early, or the size of the file has changed since it was listed.
    const now = await session.features.stat(refOf(unit.remote), { signal: run.signal })
    if (size === undefined && now.attributes.size === undefined) return
    if (now.attributes.size !== stored) {
      if (stored < (size ?? now.attributes.size ?? 0)) throw new BackendError('connection-lost', 'The connection was closed before the file was complete', { path: unit.remote.path })
      // Too much data after an offset: the server has ignored it and sent the whole file.
      if (offset) { await restart(); return read(session) }
      // Otherwise the file is still growing, and this is its beginning.
    }
    unit.source = factsOf(now)
  }
  try { await attempt(run, async n => {
    if (n && unit.source.size === undefined) await restart()
    await run.source.use(run.signal, async session => {
      if (n && stored && (await readsWhole(run, session, unit) || await changed(run, session, unit))) await restart()
      await read(session)
    })
  }, { position: () => unit.source.size === undefined || unit.whole ? 0 : stored }) } finally { await save(stored) }
  // A file that is rewritten while it is read arrives as a mixture; one that has only grown does not.
  if (stored >= RESUMABLE && await attempt(run, () => run.source.use(run.signal, session => changed(run, session, unit, stored)))) return { resumed: false, replaced: true }
  return { resumed: start > 0, ...(hasher && unit.source.checksum && { hash: hasher.digest() }) }
}

/** Looks whether the file is still the same, except that it may have grown beyond `length`. */
async function changed(run: Run, session: Session, unit: Unit, length = Infinity): Promise<boolean> {
  const now = factsOf(await session.features.stat(refOf(unit.remote), { signal: run.signal }))
  if (sameVersion(now, unit.source) || (now.size !== undefined && now.size > length)) return false
  unit.source = now
  return true
}

interface Segments { segment: number; done: number[] }

/** Progress of an interrupted run, unless the state does not fit the file. What is not on the disk is fetched again. */
function savedSegments(saved: PartialState | undefined, size: number, have: number): Segments | undefined {
  const { segment = 0, done } = saved ?? {}
  if (!Array.isArray(done) || !Number.isInteger(segment) || segment < 1 || done.length !== Math.ceil(size / segment) || !done.every(Number.isInteger)) return undefined
  return { segment, done: done.map((bytes, i) => Math.max(0, Math.min(bytes, segment, size - i * segment, have - i * segment))) }
}

async function sameSegments(session: Session, { segment, done }: Segments, samples: Samples): Promise<boolean> {
  const begun = [...done.keys()].filter(i => done[i])
  for (const i of new Set([...begun.slice(0, 1), ...begun.slice(-1)])) if (!await samples.sameEnd(session, i * segment, i * segment + done[i]!)) return false
  return begun.length > 0
}

/** Whether the second segment begins like the first one, which it does when a server ignores where reading should start. */
async function repeats(handle: FileHandle, segment: number, size: number, path: string): Promise<boolean> {
  const length = Math.min(65_536, size - segment), [a, b] = [Buffer.alloc(length), Buffer.alloc(length, 1)]
  try { await handle.read(a, 0, length, 0); await handle.read(b, 0, length, segment) } catch (e) { throw localError(e, path) }
  return a.equals(b)
}

function divide(run: Run, size: number, start: number): Segments {
  const smallest = Math.max(1024 * 1024, run.options.getNumber('queue.download.segments.size', 5_242_880))
  const segment = Math.max(smallest, Math.min(LARGEST_SEGMENT, Math.ceil(size / 1000)))
  return { segment, done: Array.from({ length: Math.ceil(size / segment) }, (_, i) => Math.max(0, Math.min(segment, size - i * segment, start - i * segment))) }
}

async function fetchSegments(run: Run, unit: Unit, file: FileProgress, path: string, handle: FileHandle, size: number, plan: Segments, save: () => Promise<void>): Promise<void> {
  const { segment, done } = plan
  const length = (i: number) => Math.min(segment, size - i * segment)
  file.reset(done.reduce((a, b) => a + b, 0))
  await save()
  let savedAt = Date.now()
  try {
    await run.workers.split([...done.keys()].filter(i => done[i]! < length(i)), (i, signal) => attempt(run, () => run.source.use(signal, async session => {
      const from = done[i]!, limit = length(i) - from
      const stream = await session.features.read(refOf(unit.remote), { offset: i * segment + from, length: limit, signal })
      const writer = new BlockWriter(handle, path, i * segment + from, bytes => {
        done[i]! += bytes
        if (Date.now() - savedAt > SAVE) { savedAt = Date.now(); save().catch(() => undefined) }
      })
      await receive(run, stream, writer, file, { signal, limit })
      if (done[i]! < length(i)) throw new BackendError('connection-lost', 'The connection was closed before the file was complete', { path: unit.remote.path })
    }), { signal, position: () => done[i]! }))
  } finally { await save() }
  if (size > segment && await repeats(handle, segment, size, path)) throw new BackendError('unsupported', 'The server does not read from the middle of files', { path: unit.remote.path })
}
