import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open } from 'node:fs/promises'
import { basename as localBasename, dirname as localDirname } from 'node:path'
import { Readable } from 'node:stream'
import mime from 'mime'
import type { Checksum, ChecksumAlgorithm, MultipartFeature, PathRef, ResumeRecord, Session, UploadSource, UploadedPart, WriteOptions, WriteResult } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { createHasher } from '../util/checksum.ts'
import { basename, dirname, joinPath, refOf } from '../util/paths.ts'
import { hashFile, sameHash } from './checksum.ts'
import { isMissing, localError } from './errors.ts'
import { JsonFile, statLocal } from './files.ts'
import type { Facts, Unit } from './model.ts'
import { sibling } from './model.ts'
import { temporaryName } from './names.ts'
import type { FileProgress } from './progress.ts'
import type { Run } from './run.ts'
import { RESUMABLE, attempt, sourceKey, uploadRecordPath } from './run.ts'
import { defaultAttributes } from './settings.ts'
import { meter } from './streams.ts'

const CHUNK = 256 * 1024

/** Where the data comes from, and the session that stores it. */
export interface Origin {
  use<T>(signal: AbortSignal, fn: (session: Session, source: UploadSource) => Promise<T>): Promise<T>
  /** The data as a local file. */
  local?: string
}

/** Persisted state of an unfinished upload. */
interface UploadState extends Partial<ResumeRecord> {
  /** The file that was read, see `sourceKey`. */
  source: string
  size: number
  modified?: number
  /** Remote path that receives the data; differs from the target for temporary names. */
  path: string
  partSize?: number
  /** What was at the target before the upload; null when nothing was. */
  before: Pick<Facts, 'size' | 'modified'> | null
  /** The previous version was moved away. */
  archived?: boolean
  savedAt: number
}

export function localSource(path: string, size: number): UploadSource {
  async function* read(offset: number, length: number) {
    const file = await open(path, 'r').catch(e => { throw localError(e, path) })
    try {
      for (let position = offset, left = length; left > 0;) {
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK, left))
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
        if (!bytesRead) throw new BackendError('local-io', 'The file became shorter while it was uploaded', { path })
        position += bytesRead; left -= bytesRead
        yield buffer.subarray(0, bytesRead)
      }
    } catch (e) { throw localError(e, path) } finally { await file.close() }
  }
  return { size, open: (offset, length) => Readable.from(read(offset, length), { objectMode: false, highWaterMark: CHUNK }) }
}

/** State of storing one file that survives repeated attempts. */
interface Job {
  run: Run
  unit: Unit
  file: FileProgress
  origin: Origin
  target: PathRef
  size: number | undefined
  record: JsonFile<UploadState>
  saved: UploadState | undefined
  /** Receives the data: the target itself or a temporary name. */
  written: PathRef | undefined
  /** The previous version was moved away. */
  archived: boolean
  /** Checksum calculated while sending. */
  hash: Checksum | undefined
}

/** Uploads one file: in parts when the server offers that, otherwise as one stream that is continued after failures. */
export async function store(run: Run, unit: Unit, file: FileProgress, origin: Origin): Promise<void> {
  for (let again = false; ; again = true) {
    try { return await storeVersion(run, unit, file, origin) } catch (e) {
      const now = unit.way === 'up' && !run.signal.aborted ? await statLocal(unit.local!) : undefined
      if (!now || (now.size === unit.source.size && now.modified === unit.source.modified)) throw e
      if (again || now.folder) throw new BackendError('local-io', 'The file has changed during the upload', { path: unit.local!, cause: e })
      unit.source = now
      // What the first round has stored belongs to the old version.
      if (unit.decision === 'append') unit.decision = 'replace'
      file.reset()
    }
  }
}

async function storeVersion(run: Run, unit: Unit, file: FileProgress, origin: Origin): Promise<void> {
  const target = unit.target ?? unit.remote, { size, modified } = unit.source
  const record = new JsonFile<UploadState>(uploadRecordPath(run, target.path), run.deps.log)
  const found = unit.decision === 'append' || (size !== undefined && size >= RESUMABLE) ? await record.read() : undefined
  const own = found?.source === sourceKey(run, unit)
  const valid = found && own && !run.fresh && found.size === size && found.modified === modified
  // The file on the server is known to be the beginning of another version.
  if (found && !valid && unit.decision === 'append') unit.decision = 'replace'
  const job: Job = { run, unit, file, origin, target, size, record, saved: valid ? found : undefined, written: undefined, archived: !!valid && (!found.before || !!found.archived), hash: undefined }
  if (found?.upload && own && !valid) await abandon(job, found.upload)
  try {
    const stored = await writeStream(job) ?? await writeParts(job)
    await complete(job, stored)
  } catch (e) {
    // Small files are sent again as a whole, but a later transfer has to know that the one on the server is incomplete.
    if (job.written && size !== undefined && size < RESUMABLE) await remember(job, {})
    throw e
  }
  if (found || size === undefined || size >= RESUMABLE || run.uploads.has(localBasename(record.path))) await forget(job)
}

/** Upload states can contain signed addresses, so they do not stay longer than needed. */
async function forget({ run, record }: Job): Promise<void> {
  await record.remove()
  run.uploads.delete(localBasename(record.path))
}

async function abandon({ run, origin }: Job, upload: NonNullable<UploadState['upload']>): Promise<void> {
  await origin.use(run.signal, async s => s.features.multipart?.abort(upload, { signal: run.signal }))
    .catch(e => { run.deps.log.info('Cannot delete an outdated upload', { path: upload.file.path, error: String(e) }) })
}

/** The multipart feature when this file has to use it. */
function multipartFor(session: Session, { origin, size, target }: Job): MultipartFeature | undefined {
  const feature = session.features.multipart
  if (!feature || size === undefined || size < feature.threshold || size === 0 || feature.supported?.(target) === false) return undefined
  return feature.checksum && !origin.local ? undefined : feature
}

async function remember(job: Job, change: Partial<UploadState>): Promise<void> {
  if (!job.saved) {
    await mkdir(localDirname(job.record.path), { recursive: true })
    job.run.uploads.add(localBasename(job.record.path))
  }
  const { existing, source: { modified } } = job.unit
  const before = existing ? { size: existing.size, modified: existing.modified } : null
  job.saved = { source: sourceKey(job.run, job.unit), size: job.size!, ...(modified !== undefined && { modified }), path: job.written!.path, before, ...job.saved, ...(job.archived && { archived: true }), ...change, savedAt: Date.now() }
  await job.record.save(() => job.saved!)
}

/** Chooses the name to write to. */
function destination(job: Job, session: Session, append: boolean): PathRef {
  if (job.written) return job.written
  const { run, target } = job, { move } = session.features
  if (append || run.bulk || !run.options.getBoolean('queue.upload.file.temporary', false)) return job.written = target
  const format = run.options.getString('queue.upload.file.temporary.format', '{0}-{1}')
  const temporary = sibling(target, job.saved?.path ?? joinPath(dirname(target.path), temporaryName(basename(target.path), format, randomUUID())), 'file')
  return job.written = temporary.path !== target.path && move?.supported(temporary, target) ? temporary : target
}

/** Keeps the previous version of a file that is about to be replaced. */
async function archive(job: Job, session: Session): Promise<void> {
  const { run, target, unit } = job
  if (!unit.existing || job.archived || !run.deps.versioning.enabled(session, target)) return
  await run.deps.versioning.save(session, target, run.signal)
  unit.existing = null
  job.archived = true
}

async function writeOptions(job: Job, session: Session): Promise<WriteOptions> {
  const { run, unit, size, target } = job, { source } = unit
  const defaults = defaultAttributes(run.options, session.descriptor.id, session.features)
  const contentType = source.contentType ?? mime.getType(basename(target.path)) ?? undefined
  const metadata = { ...defaults.metadata, ...source.metadata }
  const mode = wantedMode(job)
  const times = run.up.timestamps || run.request.kind === 'sync'
  const checksum = await announcedChecksum(job, session)
  return {
    ...defaults, ...(contentType && { contentType }), ...(Object.keys(metadata).length && { metadata }), ...(mode !== undefined && { mode }),
    ...(times && source.modified !== undefined && { modified: source.modified }), ...(times && source.created !== undefined && { created: source.created }),
    ...(size !== undefined && { size }), ...(checksum && { checksum }), signal: run.signal,
  }
}

function wantedMode({ run, unit, origin }: Job): number | undefined {
  const { file, preserve } = run.up.permissions
  if (file !== undefined) return file
  if (!preserve) return undefined
  // Windows has no permission bits that would mean anything on a server.
  const own = unit.way === 'up' && origin.local && process.platform === 'win32' ? undefined : unit.source.mode
  return own ?? unit.existing?.mode
}

/** Checksum of the complete file that the server compares with what it received. */
async function announcedChecksum(job: Job, session: Session): Promise<Checksum | undefined> {
  const { run, unit, origin } = job, algorithm = session.features.checksumAlgorithm
  if (!run.up.checksum || !algorithm) return undefined
  if (unit.source.checksum?.algorithm === algorithm) return unit.source.checksum
  if (!origin.local) return undefined
  return job.hash = job.hash?.algorithm === algorithm ? job.hash : await hashLocal(job, algorithm)
}

async function hashLocal({ run, origin }: Job, algorithm: ChecksumAlgorithm): Promise<Checksum> {
  run.message('Calculating checksum of {0}')
  try { return await hashFile(origin.local!, algorithm, run.signal) } finally { run.message('Uploading {0}') }
}

async function sizeOf(session: Session, file: PathRef, signal: AbortSignal): Promise<number | undefined> {
  try { return (await session.features.stat(file, { signal })).attributes.size } catch (e) { if (isMissing(e)) return undefined; throw e }
}

/** How much of the file an interrupted attempt has stored. */
async function storedBytes(job: Job, session: Session, written: PathRef): Promise<number> {
  const { run, unit, target, saved } = job
  let now
  try { now = (await session.features.stat(written, { signal: run.signal })).attributes } catch (e) { if (isMissing(e)) return 0; throw e }
  const before = saved ? saved.before : unit.existing
  // The attempt may have failed before it touched the previous version, which must not become the beginning of the new one.
  if (written === target && before && !job.archived && unit.decision !== 'append' && now.size === before.size && (now.modified === undefined || now.modified === before.modified)) return 0
  return now.size ?? 0
}

// ---- one stream

interface Stored { result: WriteResult; /** Written to the final name. */ final: boolean }

/** Undefined when the file has to be uploaded in parts. */
async function writeStream(job: Job): Promise<Stored | undefined> {
  const { run, unit, file, origin, target, size } = job
  const append = unit.decision === 'append' && !job.saved
  let result: WriteResult | undefined
  // Set after the server refused to append.
  let refused = false
  let durable = 0
  return attempt(run, n => origin.use(run.signal, async (session, source) => {
    const { features } = session
    if (!features.write) throw new BackendError('unsupported', 'The server does not allow uploads', { path: target.path })
    if (!result && multipartFor(session, job)) return undefined
    const resumable = size !== undefined && size >= RESUMABLE && run.deps.resumeSupported(session.host.protocol)
    const written = destination(job, session, append && resumable)
    let demanded: number | undefined
    while (!result) {
      let start = demanded ?? (resumable && !refused && (append || n || job.saved) ? await storedBytes(job, session, written) : 0)
      if (start > (size ?? 0)) start = 0
      durable = Math.max(durable, start)
      file.reset(start)
      const options = await writeOptions(job, session)
      if (resumable) await remember(job, {})
      if (start && start === size) {
        const item = await features.stat(written, { signal: run.signal })
        result = { ref: refOf(item), attributes: item.attributes }
        break
      }
      const algorithm = run.up.checksum && !start && !job.hash ? features.checksumAlgorithm ?? unit.source.checksum?.algorithm ?? 'md5' : undefined
      const hasher = algorithm && createHasher(algorithm)
      const data = meter(source.open(start, size === undefined ? Infinity : size - start), file, { signal: run.signal, throttle: () => run.throttle.up, ...(hasher && { onData: d => hasher.update(d) }) })
      try {
        await data.ready()
        if (!start && written === target) await archive(job, session)
        const exists = start > 0 || (written === target && !!unit.existing && !job.archived)
        result = await features.write(written, data.stream, { ...options, exists, ...(start && { append: true, offset: start, size: size! - start }) })
        if (hasher) job.hash = { algorithm, hash: hasher.digest() }
      } catch (e) {
        const next = continuation(toBackendError(e), start)
        if (next === undefined || next === start) throw e
        demanded = next
        refused ||= next === 0
      } finally { data.close() }
    }
    return { result: await publish(job, session, result, n), final: true }
  }), { position: () => durable })
}

/** Other offset to try after a refusal: servers may not support appending, vaults only at the end of an encrypted chunk. */
function continuation(e: BackendError, start: number): number | undefined {
  if (!start) return undefined
  const demanded = e.code === 'conflict' ? /^resume:(\d+)$/.exec(String(e.status))?.[1] : undefined
  if (demanded !== undefined) return Number(demanded)
  return e.code === 'unsupported' || e.code === 'invalid-argument' ? 0 : undefined
}

/** Gives a file with a temporary name its final one. */
async function publish(job: Job, session: Session, result: WriteResult, n: number): Promise<WriteResult> {
  const { run, target, written, size } = job
  if (written === target) return result
  await archive(job, session)
  try {
    const item = await session.features.move!.run(result.ref, target, { overwrite: true, signal: run.signal })
    return { ref: refOf(item), attributes: { ...result.attributes, ...item.attributes } }
  } catch (e) {
    // The answer to an earlier attempt may have been lost although the server had renamed the file.
    if (!n || !isMissing(e) || await sizeOf(session, target, run.signal) !== size) throw e
    return { ref: target, attributes: result.attributes }
  }
}

// ---- parts

async function writeParts(job: Job): Promise<Stored> {
  for (let again = false; ; again = true) {
    try { return await uploadParts(job) } catch (e) {
      // The server has dropped the unfinished upload.
      if (again || !job.saved?.upload || !isMissing(e) || job.run.signal.aborted) throw e
      delete job.saved.upload; delete job.saved.parts; delete job.saved.partSize
    }
  }
}

async function uploadParts(job: Job): Promise<Stored> {
  const { run, file, origin } = job, size = job.size!
  const plan = await attempt(run, () => origin.use(run.signal, async session => {
    const feature = session.features.multipart
    if (!feature) throw new BackendError('unsupported', 'The server does not allow uploads in parts', { path: job.target.path })
    destination(job, session, false)
    const state = await resumeParts(job, feature) ?? await createParts(job, session, feature)
    return { ...state, parallel: state.upload.parallel ?? feature.parallel }
  }))
  const { upload, partSize, parallel } = plan
  const done = new Map(plan.parts.map(p => [p.number, p]))
  const length = (number: number) => Math.min(partSize, size - (number - 1) * partSize)
  file.reset([...done.keys()].reduce((sum, number) => sum + length(number), 0))
  const missing = Array.from({ length: Math.ceil(size / partSize) }, (_, i) => i + 1).filter(number => !done.has(number))
  await run.workers.split(missing, (number, signal) => attempt(run, () => origin.use(signal, async (session, source) => {
    const offset = (number - 1) * partSize, feature = session.features
    const checksum = run.up.checksum && feature.checksumAlgorithm && origin.local ? await hashFile(origin.local, feature.checksumAlgorithm, signal, offset, length(number)) : undefined
    const data = meter(source.open(offset, length(number)), file, { signal, throttle: () => run.throttle.up })
    try {
      await data.ready()
      done.set(number, await feature.multipart!.uploadPart(upload, number, data.stream, { offset, size: length(number), signal, ...(checksum && { checksum }) }))
      data.close()
    } catch (e) { data.close(); file.move(-data.sent); throw e }
    void remember(job, { parts: [...done.values()] })
  }), { signal }), parallel)
  const parts = [...done.values()].sort((a, b) => a.number - b.number)
  const result = await attempt(run, n => origin.use(run.signal, async session => {
    if (job.written === job.target) await archive(job, session)
    try { return await session.features.multipart!.complete(upload, parts, { signal: run.signal }) } catch (e) {
      // The answer to an earlier attempt may have been lost although the file is complete.
      if (!n || !isMissing(e)) throw e
      const item = await session.features.stat(job.written!, { signal: run.signal }).catch(() => undefined)
      if (item?.attributes.size !== size) throw e
      return { ref: refOf(item), attributes: item.attributes }
    }
  }))
  return { result, final: job.written === job.target }
}

interface Parts { upload: ResumeRecord['upload']; parts: UploadedPart[]; partSize: number }

/** Finds the unfinished upload of an earlier run and what the server has of it. */
async function resumeParts(job: Job, feature: MultipartFeature): Promise<Parts | undefined> {
  const { run, saved } = job, size = job.size!, { modified } = job.unit.source, o = { signal: run.signal }
  // Uploads of other programs are only continued when the user wants to resume.
  const upload = saved?.upload ?? (run.action === 'resume' && !run.fresh && job.written === job.target ? (await feature.pending?.(job.written, { ...o, size, ...(modified !== undefined && { modified }) }))?.[0] : undefined)
  if (!upload) return undefined
  let parts = saved?.parts ?? []
  if (feature.listParts) {
    try { parts = await feature.listParts(upload, o) } catch (e) {
      if (!isMissing(e)) throw e
      return undefined
    }
  }
  const partSize = saved?.partSize ?? upload.partSize ?? parts.find(p => p.number === 1)?.size ?? feature.partSize(size, job.written)
  const count = Math.ceil(size / partSize)
  const usable = parts.filter(p => p.number <= count && p.size === Math.min(partSize, size - (p.number - 1) * partSize))
  if (usable.length !== parts.length || !await sameParts(job, usable, partSize)) {
    // Parts of another version of the file, or of another file with the same name.
    if (saved?.upload) await feature.abort(upload, o).catch(e => { run.deps.log.info('Cannot delete an outdated upload', { path: upload.file.path, error: String(e) }) })
    return undefined
  }
  await remember(job, { upload, partSize, parts: usable })
  return { upload, parts: usable, partSize }
}

/** Compares parts on the server with the local file, except those that this program has sent according to its own record. */
async function sameParts({ run, origin, saved }: Job, parts: UploadedPart[], partSize: number): Promise<boolean> {
  for (const { number, size, checksum, etag } of parts) {
    const own = saved?.parts?.find(p => p.number === number && p.size === size)
    if (own && (own.etag !== undefined && etag !== undefined ? own.etag === etag : !checksum || !own.checksum || sameHash(own.checksum, checksum))) continue
    // Only our own record or a checksum proves what a part contains.
    if (!checksum || !origin.local) return false
    if (!sameHash(await hashFile(origin.local, checksum.algorithm, run.signal, (number - 1) * partSize, size), checksum)) return false
  }
  return true
}

async function createParts(job: Job, session: Session, feature: MultipartFeature): Promise<Parts> {
  const options = await writeOptions(job, session)
  if (feature.checksum && options.checksum?.algorithm !== feature.checksum) options.checksum = await hashLocal(job, feature.checksum)
  const upload = await feature.create(job.written!, options)
  const partSize = upload.partSize ?? feature.partSize(job.size!, job.written)
  await remember(job, { upload, partSize, parts: [] })
  return { upload, parts: [], partSize }
}

// ---- afterwards

async function complete(job: Job, stored: Stored): Promise<void> {
  const { run, unit, size, origin, target } = job
  const { ref, attributes } = await attempt(run, n => origin.use(run.signal, async session => {
    const result = stored.final ? stored.result : await publish(job, session, stored.result, n)
    const { permissions, timestamps, acl } = session.features, mode = wantedMode(job), { modified } = unit.source
    const quietly = async (what: string, action: Promise<void> | undefined) => {
      try { await action } catch (e) {
        const error = toBackendError(e)
        if (run.signal.aborted || error.retriable) throw error
        run.deps.log.info(`Cannot set the ${what} of an uploaded file`, { path: target.path, error: error.message })
      }
    }
    if (mode !== undefined && result.attributes.mode !== mode) await quietly('permissions', permissions?.set(result.ref, mode, { signal: run.signal }))
    const canned = !permissions && acl && !defaultAttributes(run.options, session.descriptor.id, session.features).acl ? cannedAcl(run.up.permissions.file) : undefined
    if (canned) await quietly('access control list', acl!.set(result.ref, { entries: [], canned }, { signal: run.signal }))
    if (modified !== undefined && (run.up.timestamps || run.request.kind === 'sync') && !(Math.abs((result.attributes.modified ?? 0) - modified) < 1000)) {
      await quietly('modification date', timestamps?.set(result.ref, { modified }, { signal: run.signal }))
    }
    return result
  }))
  if (size !== undefined && attributes.size !== undefined && attributes.size !== size) {
    await forget(job)
    throw new BackendError('interoperability', `The server stored ${attributes.size} of ${size} bytes`, { path: ref.path })
  }
  if (run.up.checksum && attributes.checksum && !await matches(job, attributes.checksum)) {
    await forget(job)
    throw new BackendError('checksum-mismatch', 'The checksum of the uploaded file does not match the checksum on the server', { path: ref.path })
  }
}

/**
 * Servers with access control lists instead of modes: what everybody may do. Only for permissions that the user has chosen in
 * the preferences; taking over the mode of a local file would publish most of them.
 */
function cannedAcl(mode: number | undefined): string | undefined {
  return mode === undefined ? undefined : (mode & 0o006) === 0o006 ? 'public-read-write' : mode & 0o004 ? 'public-read' : 'private'
}

async function matches(job: Job, reported: Checksum): Promise<boolean> {
  const { hash, unit, origin } = job
  for (const known of [hash, unit.way === 'copy' ? unit.source.checksum : undefined]) if (known?.algorithm === reported.algorithm) return sameHash(known, reported)
  return !origin.local || sameHash(await hashLocal(job, reported.algorithm), reported)
}

/** Short stable name for the temporary copy of a file. */
export function scratchName(id: string): string { return createHash('sha256').update(id).digest('hex').slice(0, 32) }
