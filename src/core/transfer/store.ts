import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { basename as localBasename, dirname as localDirname } from 'node:path'
import mime from 'mime'
import type { Checksum, ChecksumAlgorithm, MultipartFeature, PathRef, RemoteItem, ResumeRecord, Session, UploadSource, UploadedPart, WriteOptions, WriteResult } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { createHasher } from '../util/checksum.ts'
import { basename, dirname, joinPath, refOf } from '../util/paths.ts'
import { hashFile, sameHash } from './checksum.ts'
import { isMissing } from './errors.ts'
import { JsonFile } from './files.ts'
import type { Facts, Unit } from './model.ts'
import { attemptKey, factsOf, sibling } from './model.ts'
import { PARTIAL, temporaryName } from './names.ts'
import type { Origin } from './origins.ts'
import type { FileProgress } from './progress.ts'
import type { Run } from './run.ts'
import { RESUMABLE, attempt, sourceKey, uploadRecordPath } from './run.ts'
import { SAMPLE, Samples } from './samples.ts'
import { defaultAttributes } from './settings.ts'
import { meter } from './streams.ts'

/** Persisted state of an unfinished upload. */
export interface UploadState extends Partial<ResumeRecord> {
  /** The file that was read, see `sourceKey`. */
  source: string
  size: number
  modified?: number
  target: string
  /** Remote path that receives the data; differs from the target for temporary names. */
  path: string
  partSize?: number
  /** What was at the target before the upload; null when nothing was. */
  before: Pick<Facts, 'size' | 'modified'> | null
  /** The previous version was moved away. */
  archived?: boolean
  /** Where the file was continued last. Everything in front of this position is stored. */
  intact?: number
  /** Parts in which gaps may have been when the file was continued. */
  seams?: [number, number][]
  /** The file is complete under its temporary name, and it is not known whether the server has renamed it. */
  publishing?: boolean
  savedAt: number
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
  /** What is replaced. */
  before: Facts | null
  /** Receives the data: the target itself or a temporary name. */
  written: PathRef | undefined
  /** Something may be stored under this name. */
  begun: boolean
  /** All data came from the file as it was opened once. */
  atOnce: boolean
  /** The previous version was moved away. */
  archived: boolean
  /** The server stores files, but does not let the user rename them. */
  refused: boolean
  /** Checksum calculated while sending. */
  hash: Checksum | undefined
  /** What was compared with the stored part of the file. */
  samples: Samples | undefined
  /** See `UploadState`. */
  intact: number
  seams: [number, number][]
  /** Number of the attempt, for the temporary name. */
  number: number
  /** Temporary names of earlier attempts, which must not be used again. */
  older: string[]
  /** The answer to renaming was lost. The server may still do it. */
  publishing: boolean
}

/** Uploads one file: in parts when the server offers that, otherwise as one stream that is continued after failures. */
export async function store(run: Run, unit: Unit, file: FileProgress, origin: Origin): Promise<void> {
  for (let last = false; ;) {
    const job = await prepare(run, unit, file, origin)
    try { return await storeVersion(job, last) } catch (e) {
      if (run.signal.aborted) throw e
      if (job.refused) {
        file.reset()
        unit.direct = true
        // The others need not try when this is a matter of permissions.
        if (['access-denied', 'unsupported'].includes(toBackendError(e).code)) run.direct = true
        continue
      }
      const now = await origin.changed?.().catch(() => undefined)
      if (!now) throw e
      if (last || now.folder) throw changedError(unit, e)
      last = true
      file.reset()
      unit.source = now
      // What the first round has stored belongs to the old version.
      if (unit.decision === 'append') unit.decision = 'replace'
    }
  }
}

function changedError({ way, local, remote }: Unit, cause?: unknown): BackendError {
  return way === 'up' ? new BackendError('local-io', 'The file has changed during the upload', { path: local!, cause })
    : new BackendError('checksum-mismatch', 'The file was changed on the server while it was downloaded', { path: remote.path, cause })
}

/** A state that another version of the program has written is none. */
export async function readState(record: JsonFile<UploadState>): Promise<UploadState | undefined> {
  const state = await record.read()
  return state && [state.source, state.target, state.path].every(v => typeof v === 'string') && (state.parts === undefined || Array.isArray(state.parts))
    && (state.seams === undefined || Array.isArray(state.seams)) ? state : undefined
}

async function prepare(run: Run, unit: Unit, file: FileProgress, origin: Origin): Promise<Job> {
  const target = unit.target ?? unit.remote, { size, modified } = unit.source
  const record = new JsonFile<UploadState>(uploadRecordPath(run, target.path), run.deps.log)
  const found = unit.decision === 'append' || (size !== undefined && size >= RESUMABLE) ? await readState(record) : undefined
  const own = found?.source === sourceKey(run, unit)
  const valid = found && own && !run.fresh && found.size === size && found.modified === modified
  // The file on the server is known to be the beginning of another version.
  if (found && !valid && unit.decision === 'append') unit.decision = 'replace'
  const job: Job = {
    run, unit, file, origin, target, size, record, saved: valid ? found : undefined, before: unit.existing ?? null, written: undefined, begun: false, atOnce: false,
    archived: !!valid && (!found.before || !!found.archived), refused: false, hash: undefined, samples: undefined,
    intact: (valid && found.intact) || 0, seams: (valid && found.seams) || [], publishing: false,
    number: 0, older: found && !valid && found.path !== found.target ? [found.path] : [],
  }
  // Attempts of earlier runs are in the journal, those of this one are counted.
  while (run.journal.has(attemptKey(unit, job.number))) job.number++
  unit.attempts = (unit.attempts ?? 0) + 1
  job.number += unit.attempts - 1
  if (found) run.uploads.add(localBasename(record.path))
  if (found?.upload && own && !valid) await abandon(job, found.upload)
  return job
}

async function storeVersion(job: Job, last: boolean): Promise<void> {
  const { run, target, size, record } = job
  try {
    const stored = await storedBefore(job) ?? await writeStream(job) ?? await writeParts(job)
    try {
      await verify(job, stored, last)
      await complete(job, stored)
    } catch (e) {
      // Wrong data must not be continued, but everything is there when only the connection is missing.
      if (!run.signal.aborted && !toBackendError(e).retriable) await forget(job)
      throw e
    }
  } catch (e) {
    if (job.written && job.written !== target) { if (job.begun && !job.publishing && !run.uploads.has(localBasename(record.path))) await dropTemporary(job) }
    // Small files are sent again as a whole, but a later transfer has to know that the one on the server is incomplete.
    else if (job.begun && size !== undefined && size < RESUMABLE) await remember(job, {})
    throw e
  }
  if (size === undefined || size >= RESUMABLE || run.uploads.has(localBasename(record.path))) await forget(job)
}

/** A file that was complete before the answer to renaming it was lost. Writing to it again could end up under the final name. */
async function storedBefore(job: Job): Promise<WriteResult | undefined> {
  const { run, target, size, saved } = job
  if (!saved?.publishing) return undefined
  const temporary = sibling(target, saved.path, 'file'), item = await attempt(run, () => run.target.use(run.signal, s => look(s, temporary, run.signal)))
  if (item?.attributes.size === size) { job.written = temporary; job.begun = true; return { ref: refOf(item!), attributes: item!.attributes } }
  Object.assign(job, { saved: undefined, intact: 0, seams: [] })
  return undefined
}

/** Also after the transfer was stopped, but not for long. */
async function dropTemporary({ run, written }: Job): Promise<void> {
  const signal = AbortSignal.timeout(2000)
  await run.target.use(signal, async s => s.features.delete?.run([written!], { signal }))
    .catch(e => { run.deps.log.info('Cannot delete a temporary file', { path: written!.path, error: String(e) }) })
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
  job.saved = { source: sourceKey(job.run, job.unit), size: job.size!, ...(modified !== undefined && { modified }), target: job.target.path, path: job.written!.path, before, ...job.saved, ...(job.archived && { archived: true }), ...change, savedAt: Date.now() }
  await job.record.save(() => job.saved!)
}

/**
 * Each attempt has a name of its own: servers can carry out a request whose answer was lost much later, and it must not hit
 * the file of the next attempt. The names can be calculated, so that what a crash has left is found again.
 */
export function attemptId(run: Run, unit: Unit, attempt: number): string {
  return createHash('sha256').update(JSON.stringify([run.id, unit.id, (unit.target ?? unit.remote).path, attempt])).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')
}

/** Chooses the name to write to. */
async function destination(job: Job, session: Session, append: boolean): Promise<PathRef> {
  if (job.written) return job.written
  const { run, unit, target } = job, { move } = session.features
  const chosen = run.options.getBoolean('queue.upload.file.temporary', false)
  // An incomplete file on the server is newer than the complete one here, so that the next synchronisation would download it.
  const needed = run.request.kind === 'sync' && !session.features.marksIncomplete && !run.direct && !unit.direct && run.deps.resumeSupported(session.host.protocol)
  const begun = job.saved && job.saved.path !== target.path ? job.saved.path : undefined
  if (append || run.bulk || !(chosen || needed || begun)) return job.written = target
  const format = chosen ? run.options.getString('queue.upload.file.temporary.format', '{0}-{1}') : '{0}-{1}' + PARTIAL
  const named = (attempt: number) => joinPath(dirname(target.path), temporaryName(basename(target.path), format, attemptId(run, unit, attempt)))
  const temporary = sibling(target, begun ?? named(job.number), 'file')
  if (temporary.path === target.path || !move?.supported(temporary, target)) return job.written = target
  if (!begun) {
    for (let n = 0; n < job.number; n++) job.older.push(named(n))
    await run.journal.begin(attemptKey(unit, job.number))
  }
  return job.written = temporary
}

/** Keeps the previous version of a file that is about to be replaced. */
async function archive(job: Job, session: Session): Promise<void> {
  const { run, target, unit } = job
  if (!unit.existing || job.archived || !run.deps.versioning.enabled(session, target)) return
  // There is nothing to keep when the file has disappeared, for example because an earlier attempt has moved it.
  try { await run.deps.versioning.save(session, target, run.signal) } catch (e) { if (!isMissing(e)) throw e }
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

function wantedMode({ run, unit, origin, before, written, target }: Job): number | undefined {
  const { file, preserve } = run.up.permissions
  // A synchronisation is about contents: a script that is replaced stays executable.
  if (run.request.kind === 'sync' && before?.mode !== undefined) return before.mode
  if (file !== undefined) return file
  // Renaming would replace the permissions together with the file.
  if (!preserve) return written && written.path !== target.path ? before?.mode : undefined
  // Windows has no permission bits that would mean anything on a server.
  const own = unit.way === 'up' && origin.local && process.platform === 'win32' ? undefined : unit.source.mode
  return own ?? before?.mode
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

async function look(session: Session, file: PathRef, signal: AbortSignal): Promise<RemoteItem | undefined> {
  try { return await session.features.stat(file, { signal }) } catch (e) { if (isMissing(e)) return undefined; throw e }
}

/** The stored file after an answer was lost, or undefined when what is there may still be the previous one. */
async function storedFile(job: Job, session: Session, file: PathRef): Promise<WriteResult | undefined> {
  const { before, archived, target, size, run } = job, now = await look(session, file, run.signal)
  if (!now || now.attributes.size !== size) return undefined
  const replaced = file === target && !archived ? before : null, facts = factsOf(now)
  if (replaced && replaced.size === size && (replaced.etag !== undefined && facts.etag !== undefined ? replaced.etag === facts.etag : replaced.modified === undefined || replaced.modified === facts.modified)) return undefined
  return { ref: refOf(now), attributes: now.attributes }
}

/**
 * Where a file that an interrupted attempt or another program has begun can be continued. Servers that store blocks in any
 * order may have left gaps in front of the end, which neither the size nor the last bytes show.
 */
async function resumeAt(job: Job, session: Session, source: UploadSource, written: PathRef): Promise<number> {
  const { run, unit, target, saved, size } = job, now = (await look(session, written, run.signal))?.attributes
  const before = saved ? saved.before : unit.existing
  if (!now?.size || now.size > size!) return 0
  // The attempt may have failed before it touched the previous version, which must not become the beginning of the new one.
  if (written === target && before && !job.archived && unit.decision !== 'append' && now.size === before.size && (now.modified === undefined || now.modified === before.modified)) return 0
  const window = session.features.writeWindow ?? 0
  // Going back again and again would lose ground when the connection always breaks early.
  const length = Math.max(0, now.size - window, job.intact <= now.size ? job.intact : 0)
  job.samples ??= new Samples(written, source, run.signal)
  job.samples.forgetEnds()
  const start = await job.samples.beginning(session, length)
  if (start && window) {
    const end = Math.min(size!, now.size + SAMPLE), last = job.seams.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end); else job.seams.push([start, end])
  }
  job.intact = start
  return start
}

/** Whether the places at which the file was continued are right now. Requests of a broken connection can arrive late and damage them. */
async function seamsHold({ run, seams, samples }: Job, session: Session): Promise<boolean> {
  for (const [from, to] of seams) if (await samples!.same(session, from, to) !== true) return false
  return true
}

// ---- one stream

/** Undefined when the file has to be uploaded in parts. */
async function writeStream(job: Job): Promise<WriteResult | undefined> {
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
    const written = await destination(job, session, append && resumable)
    let demanded: number | undefined
    while (!result || !await seamsHold(job, session)) {
      if (result) {
        run.deps.log.warn('A continued upload was damaged on the server and starts over', { path: target.path })
        result = undefined
        refused = true
      }
      let start = demanded ?? (resumable && !refused && (append || n || job.saved) ? await resumeAt(job, session, source, written) : 0)
      if (start > (size ?? 0)) start = 0
      if (!start) { job.intact = 0; job.seams = [] }
      durable = Math.max(durable, start)
      file.reset(start)
      const options = await writeOptions(job, session)
      if (resumable) await remember(job, { intact: start, seams: job.seams })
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
        job.begun = true
        const exists = start > 0 || (written === target && !!unit.existing && !job.archived)
        result = await features.write(written, data.stream, { ...options, exists, ...(start && { append: true, offset: start, size: size! - start }) })
        job.atOnce = !start
        if (hasher) job.hash = { algorithm, hash: hasher.digest() }
      } catch (e) {
        const next = continuation(toBackendError(e), start, !!session.features.writeWindow)
        if (next === undefined || next === start) throw e
        demanded = next
        refused ||= next === 0
      } finally { data.close() }
    }
    return result
  }), { position: () => durable })
}

/**
 * Other offset to try after a refusal: servers may not support appending, or not `within` the present file, and vaults only
 * at the end of an encrypted chunk.
 */
function continuation(e: BackendError, start: number, within: boolean): number | undefined {
  if (!start) return undefined
  const demanded = e.code === 'conflict' ? /^resume:(\d+)$/.exec(String(e.status))?.[1] : undefined
  // Behind the position that was asked for there may be gaps.
  if (demanded !== undefined) return Number(demanded) <= start ? Number(demanded) : 0
  return ['unsupported', 'invalid-argument', ...within ? ['conflict', 'access-denied', 'interoperability'] : []].includes(e.code) ? 0 : undefined
}

// ---- parts

async function writeParts(job: Job): Promise<WriteResult> {
  for (let again = false; ; again = true) {
    try { return await uploadParts(job) } catch (e) {
      // The server has dropped the unfinished upload.
      if (again || !job.saved?.upload || !isMissing(e) || job.run.signal.aborted) throw e
      delete job.saved.upload; delete job.saved.parts; delete job.saved.partSize
    }
  }
}

async function uploadParts(job: Job): Promise<WriteResult> {
  const { run, file, origin } = job, size = job.size!
  const plan = await attempt(run, () => origin.use(run.signal, async session => {
    const feature = session.features.multipart
    if (!feature) throw new BackendError('unsupported', 'The server does not allow uploads in parts', { path: job.target.path })
    await destination(job, session, false)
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
  return attempt(run, n => origin.use(run.signal, async session => {
    if (job.written === job.target) await archive(job, session)
    job.begun = true
    try { return await session.features.multipart!.complete(upload, parts, { signal: run.signal }) } catch (e) {
      // The answer to an earlier attempt may have been lost although the file is complete.
      if (!n || !isMissing(e)) throw e
      const found = await storedFile(job, session, job.written!)
      if (!found) throw e
      return found
    }
  }))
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

/** Rejects unless the stored data is the file. A temporary name has not replaced anything yet. */
async function verify(job: Job, { ref, attributes }: WriteResult, last: boolean): Promise<void> {
  const { run, unit, size, origin } = job
  if (size !== undefined && attributes.size !== undefined && attributes.size !== size) throw new BackendError('interoperability', `The server stored ${attributes.size} of ${size} bytes`, { path: ref.path })
  const now = await origin.changed?.()
  // The beginning of a file that keeps growing is all there is to get.
  if (now && !(last && job.atOnce && size !== undefined && (now.size ?? 0) > size)) throw changedError(unit)
  if (run.up.checksum && attributes.checksum && !await matches(job, attributes.checksum)) throw new BackendError('checksum-mismatch', 'The checksum of the uploaded file does not match the checksum on the server', { path: ref.path })
}

/** Attributes are set before the file gets its final name, so that others never see it half-finished. */
async function complete(job: Job, stored: WriteResult): Promise<void> {
  const { run, unit, origin, target } = job
  await attempt(run, n => origin.use(run.signal, async session => {
    const { permissions, timestamps } = session.features, mode = wantedMode(job), { modified } = unit.source
    const quietly = async (what: string, action: Promise<void> | undefined) => {
      try { await action } catch (e) {
        const error = toBackendError(e)
        if (run.signal.aborted || error.retriable) throw error
        run.deps.log.info(`Cannot set the ${what} of an uploaded file`, { path: target.path, error: error.message })
      }
    }
    // Renaming makes the file a new one, which belongs to whoever is logged in.
    let accounts = false
    for (const [kind, change] of job.written !== target ? [['owner', permissions?.setOwner], ['group', permissions?.setGroup]] as const : []) {
      const name = job.before?.[kind]
      if (name === undefined || !change || name === stored.attributes[kind]) continue
      accounts = true
      await quietly(kind, change.call(permissions, stored.ref, name, { signal: run.signal }))
    }
    // Changing the owner can remove some of the permissions.
    if (mode !== undefined && (accounts || stored.attributes.mode !== mode)) await quietly('permissions', permissions?.set(stored.ref, mode, { signal: run.signal }))
    if (modified !== undefined && (run.up.timestamps || run.request.kind === 'sync') && !(Math.abs((stored.attributes.modified ?? 0) - modified) < 1000)) {
      await quietly('modification date', timestamps?.set(stored.ref, { modified }, { signal: run.signal }))
    }
    if (job.written !== target) await publish(job, session, stored.ref, n)
  }))
}

/** Gives a file with a temporary name its final one. */
async function publish(job: Job, session: Session, from: PathRef, n: number): Promise<void> {
  const { run, target } = job
  // The answer to an earlier attempt may have been lost although the server had renamed the file.
  if (n && !await look(session, from, run.signal)) {
    if (await storedFile(job, session, target)) return
    throw new BackendError('not-found', 'The uploaded file has disappeared before it could be renamed', { path: from.path })
  }
  // Otherwise the server could still rename the file of an earlier attempt, perhaps an older version, over this one.
  for (const path of job.older.splice(0)) await removeOlder(job, session, path)
  await archive(job, session)
  job.publishing = true
  if (run.uploads.has(localBasename(job.record.path))) await remember(job, { publishing: true })
  try { await session.features.move!.run(from, target, { overwrite: true, signal: run.signal }) } catch (e) {
    if (run.signal.aborted || toBackendError(e).retriable) throw e
    if (n && isMissing(e) && await storedFile(job, session, target)) return
    job.publishing = false
    job.refused = !run.options.getBoolean('queue.upload.file.temporary', false)
    throw e
  }
}

async function removeOlder({ run, target }: Job, session: Session, path: string): Promise<void> {
  const left = await look(session, sibling(target, path, 'file'), run.signal)
  if (left) await session.features.delete?.run([refOf(left)], { signal: run.signal }).catch(e => { if (run.signal.aborted || toBackendError(e).retriable) throw e })
}

async function matches(job: Job, reported: Checksum): Promise<boolean> {
  const { hash, unit, origin } = job
  for (const known of [hash, unit.way === 'copy' ? unit.source.checksum : undefined]) if (known?.algorithm === reported.algorithm) return sameHash(known, reported)
  return !origin.local || sameHash(await hashLocal(job, reported.algorithm), reported)
}

/** Whether the existing target is what an interrupted upload of this very file has left there. */
export async function isUnfinished(run: Run, unit: Unit, origin: Origin): Promise<boolean> {
  const target = unit.target ?? unit.remote, { size, modified } = unit.source, stored = unit.existing?.size
  // The full size proves nothing: the record is deleted when a file is complete.
  if (size === undefined || !unit.existing || (stored !== undefined && stored > size)) return false
  const state = await readState(new JsonFile<UploadState>(uploadRecordPath(run, target.path), run.deps.log))
  if (state?.path !== target.path || state.source !== sourceKey(run, unit) || state.size !== size || state.modified !== modified) return false
  // Servers that mark incomplete files show no size.
  if (stored === undefined) return true
  // Somebody may have replaced the file since.
  let samples: Samples | undefined
  return !stored || attempt(run, () => origin.use(run.signal, async (session, source) => {
    const intact = stored - (session.features.writeWindow ?? 0)
    samples ??= new Samples(target, source, run.signal)
    return intact > 0 ? await samples.beginning(session, intact) > 0 : await samples.same(session, 0, stored, true) === true
  }))
}

/** Short stable name for the temporary copy of a file. */
export function scratchName(id: string): string { return createHash('sha256').update(id).digest('hex').slice(0, 32) }
