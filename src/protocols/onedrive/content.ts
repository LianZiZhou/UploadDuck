import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat as statLocal } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Transform, pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import { pipeline as pipelineAsync } from 'node:stream/promises'
import type { MultipartFeature, MultipartUpload, OptionReader, PathRef, ReadOptions, WriteAttributes, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { createHasher } from '../../core/util/checksum.ts'
import type { Hasher } from '../../core/util/checksum.ts'
import { basename, dirname, encodeRfc3986, joinPath } from '../../core/util/paths.ts'
import { SliceStream, abortable, chunked, emptyStream } from '../../core/util/streams.ts'
import { isNotFound } from './errors.ts'
import { REDIRECTS } from './graph.ts'
import type { GraphClient } from './graph.ts'
import { SELECT, decodeId, encodeId, itemUrl, quickXorToHex, resolvedOf, toItem } from './items.ts'
import { toServerName } from './names.ts'
import type { Tree } from './tree.ts'
import type { DriveItem, UploadSession } from './types.ts'

/** What the operations of one session share. */
export interface Env { graph: GraphClient; tree: Tree; options: OptionReader; /** OneDrive for home instead of work or school. */ personal: boolean }

/** Every range of an upload session except the last one has to be a multiple of 320 KiB and shorter than 60 MiB. */
const UNIT = 320 * 1024
const MAX_PART = 191 * UNIT
/** Largest file of OneDrive and SharePoint. */
const MAX_FILE = 250 * 1024 ** 3
const MAX_ATTEMPTS = 5
/** The service answers the last range only after it has assembled the file. */
const COMMIT_TIMEOUT = 5 * 60_000

export async function read({ graph, tree }: Env, file: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
  const { target } = await tree.resolve(file, signal)
  if (length === 0) return emptyStream()
  const version = file.versionId === undefined ? '' : `/versions/${encodeURIComponent(file.versionId)}`
  const abort = signal ? { signal } : {}
  const response = await graph.request({ url: `${itemUrl(target)}${version}/content`, redirect: 'manual', allow: REDIRECTS, ...abort })
  const range = rangeHeader(offset, length)
  let content = response
  if (!response.ok) {
    await response.discard()
    const location = response.header('location')
    if (!location) throw new BackendError('interoperability', 'The server did not return a download address', { path: file.path })
    // The range belongs to the pre-authenticated address and not to the request for it.
    content = await graph.external({ url: new URL(location, response.url), headers: { range }, allow: [416], ...abort })
  }
  if (content.status === 416) { await content.discard(); return emptyStream() }
  // Servers may ignore the range and send everything.
  const out = !range || content.status === 206 ? new PassThrough() : new SliceStream(offset, length)
  const { body } = content
  body.once('error', e => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost', path: file.path })))
  out.once('close', () => body.destroy())
  return body.pipe(out)
}

function fileSystemInfo({ modified, created }: WriteAttributes): Record<string, string> | undefined {
  if (modified === undefined && created === undefined) return undefined
  return {
    ...(modified !== undefined && { lastModifiedDateTime: new Date(modified).toISOString() }),
    ...(created !== undefined && { createdDateTime: new Date(created).toISOString() }),
  }
}

export async function setTimestamps({ graph, tree }: Env, item: PathRef, times: { modified?: number; created?: number }, signal?: AbortSignal): Promise<DriveItem | undefined> {
  const info = fileSystemInfo(times)
  if (!info) return undefined
  const { target } = await tree.resolve(item, signal)
  return graph.json<DriveItem>({ method: 'PATCH', url: itemUrl(target), json: { fileSystemInfo: info }, ...(signal && { signal }) })
}

/** Runs `fn` with the URL of the file to create or replace. */
async function withFileUrl<T>({ tree }: Env, file: PathRef, exists: boolean, fn: (url: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (tree.isFixed(file.path) && file.fileId === undefined) throw new BackendError('unsupported', 'Files can only be stored inside of a drive', { path: file.path })
  // An existing file may be a shortcut to a file in another drive, which only its id leads to.
  if (file.fileId !== undefined || exists) {
    try {
      return await fn(itemUrl((await tree.resolve(file, signal)).target))
    } catch (e) {
      // Deleted in the meantime: create it again.
      if (!isNotFound(e)) throw e
    }
  }
  const name = encodeRfc3986(toServerName(basename(file.path)))
  return tree.inFolder(file.path, folder => fn(`${itemUrl(folder)}:/${name}:`), signal)
}

/** What was sent; `hash` is its quickXorHash, when it is known. */
interface Sent { size: number; hash?: string | undefined }

function writeResult(file: PathRef, json: DriveItem, sent: Sent): WriteResult {
  const stored = json.file?.hashes?.quickXorHash
  const changed = (json.size !== undefined && json.size !== sent.size) || (sent.hash !== undefined && stored !== undefined && quickXorToHex(stored) !== sent.hash)
  // SharePoint libraries write properties into Office documents, which changes the content.
  const library = json.parentReference?.driveType === 'documentLibrary'
  if (changed && !library) {
    throw new BackendError('checksum-mismatch', `The checksum of ${file.path} on the server differs from the uploaded content`, { path: file.path })
  }
  // The reply describes the target of a shortcut. The shortcut keeps its own name and id.
  const known = file.fileId === undefined ? undefined : decodeId(file.fileId)
  const shortcut = known && file.fileId!.includes('>') ? known : undefined
  const path = shortcut || !json.name ? file.path : joinPath(dirname(file.path), json.name)
  const { fileId, attributes } = toItem(json, path, shortcut ?? resolvedOf(json, ''))
  if (changed) {
    // Callers compare these with the local file and would report a damaged upload.
    delete attributes.size
    delete attributes.checksum
  }
  return { ref: { path, type: 'file', ...((shortcut ?? json.parentReference?.driveId) && fileId && { fileId }) }, attributes }
}

async function createSession(env: Env, file: PathRef, size: number, options: WriteOptions): Promise<string> {
  const { signal } = options
  if (size > MAX_FILE) throw new BackendError('quota-exceeded', 'OneDrive and SharePoint accept files of up to 250 GB', { path: file.path })
  const info = fileSystemInfo(options)
  const item = { '@microsoft.graph.conflictBehavior': 'replace', ...(info && { fileSystemInfo: info }), ...(env.personal && { fileSize: size }) }
  const session = await withFileUrl(env, file, options.exists === true, async url => {
    throwIfAborted(signal)
    const opening = env.graph.json<UploadSession>({ method: 'POST', url: `${url}/createUploadSession`, json: { item }, ...(signal && { pauseSignal: signal }) })
    try { return await untilAborted(opening, signal) } catch (e) {
      // Canceled in this moment, the session exists although its address has not arrived yet.
      if (signal?.aborted) opening.then(late => cancelSession(env.graph, late.uploadUrl!, AbortSignal.timeout(10_000))).catch(() => undefined)
      throw e
    }
  }, signal)
  if (!session?.uploadUrl) throw new BackendError('interoperability', 'The server did not return an upload address', { path: file.path })
  return session.uploadUrl
}

/** `next` is the first byte the server is missing, `item` the stored file after the last byte. */
interface Progress { next: number; item?: DriveItem; /** Hash of everything before `next`. */ hash?: Hasher }

function firstMissing(session: UploadSession | undefined, fallback: number): number {
  const start = Number.parseInt(session?.nextExpectedRanges?.[0] ?? '', 10)
  return Number.isNaN(start) ? fallback : start
}

const isExpired = (e: unknown) => e instanceof BackendError && e.status === 401

async function received(graph: GraphClient, url: string, total: number, signal?: AbortSignal): Promise<number> {
  try {
    const response = await graph.external({ url, ...(signal && { signal }) })
    return firstMissing(await response.json<UploadSession>(), total)
  } catch (e) {
    if (isNotFound(e) || isExpired(e)) throw new BackendError('not-found', 'The upload session has expired', { cause: e })
    throw e
  }
}

async function sendRange(graph: GraphClient, url: string, body: Buffer | Readable, offset: number, size: number, total: number, signal?: AbortSignal): Promise<Progress> {
  const response = await graph.external({
    method: 'PUT', url, body, contentLength: size, headers: { 'content-range': `bytes ${offset}-${offset + size - 1}/${total}` },
    allow: [416], ...(offset + size === total && { timeout: COMMIT_TIMEOUT }), ...(signal && { signal }),
  })
  // The server has the range already: the reply to an earlier attempt was lost.
  if (response.status === 416) { await response.discard(); return { next: await received(graph, url, total, signal) } }
  const json = await response.json<UploadSession & DriveItem>()
  return response.status === 202 ? { next: firstMissing(json, offset + size) } : { next: total, item: json }
}

/** Sends one range and continues after interruptions where the server left off. */
async function sendBuffer(graph: GraphClient, url: string, data: Buffer, offset: number, total: number, signal?: AbortSignal): Promise<Progress> {
  const end = offset + data.length
  let from = offset
  for (let attempt = 1; ; attempt++) {
    try {
      const progress = await sendRange(graph, url, data.subarray(from - offset), from, end - from, total, signal)
      if (progress.item || progress.next >= end) return progress
      from = progress.next
    } catch (e) {
      const error = toBackendError(e)
      if (isCanceled(error) || !error.retriable || attempt >= MAX_ATTEMPTS) throw error
      await graph.sleep(error.retryAfter ?? 1000 * 2 ** (attempt - 1), signal)
      try {
        from = await received(graph, url, total, signal)
      } catch (e) {
        // The session is gone after the last range: either it was completed, or it has expired. `recover` finds out.
        if (end === total && isNotFound(e)) return { next: total }
        throw e
      }
      if (from >= end) return { next: from }
    }
    if (from < offset || attempt >= MAX_ATTEMPTS) throw new BackendError('interoperability', 'The server lost parts of the upload')
  }
}

async function cancelSession(graph: GraphClient, url: string, signal?: AbortSignal): Promise<void> {
  const response = await graph.external({ method: 'DELETE', url, allow: [401, 404], ...(signal && { signal }) })
  await response.discard()
}

/** The total has to be known before the first range is sent, so content of unknown length is collected on disk. */
async function spool(source: Readable, signal?: AbortSignal): Promise<{ size: number; source: Readable; dispose(): Promise<void> }> {
  const folder = await mkdtemp(join(tmpdir(), 'uploadduck-onedrive-'))
  // Windows refuses to delete the file for a moment after it was closed.
  const dispose = () => rm(folder, { recursive: true, force: true, maxRetries: 10 })
  try {
    const path = join(folder, 'content')
    await pipelineAsync(source, createWriteStream(path, { mode: 0o600 }), signal ? { signal } : {})
    return { size: (await statLocal(path)).size, source: createReadStream(path), dispose }
  } catch (e) {
    await dispose()
    throw toBackendError(e, { fallback: 'local-io' })
  }
}

/** Buffers of `partSize`; fails before the last one when the source does not yield exactly `size` bytes. */
async function* parts(source: Readable, partSize: number, size: number): AsyncGenerator<Buffer> {
  const buffers = chunked(source, partSize)
  let total = 0
  for await (const part of buffers) {
    total += part.length
    // A short buffer before the end is not a valid range and must not be sent.
    if (total > size || (total < size && part.length < partSize)) break
    // The last range completes the file, so the source has to be at its end.
    if (total === size && !(await buffers.next()).done) { total++; break }
    yield part
  }
  if (total !== size) throw new BackendError('interoperability', `Expected ${size} bytes to upload, but the source has ${total < size ? 'fewer' : 'more'}`)
}

function preferredPart(options: OptionReader): number {
  const size = options.getNumber('onedrive.upload.multipart.size', 32 * UNIT)
  return Math.min(MAX_PART, Math.max(1, Math.round(size / UNIT)) * UNIT)
}

export async function write(env: Env, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  try {
    if (options.size !== undefined) return await store(env, file, source, options.size, options)
    const spooled = await spool(source, options.signal)
    try {
      return await store(env, file, spooled.source, spooled.size, options)
    } finally {
      await spooled.dispose()
    }
  } catch (e) {
    throw toBackendError(e)
  }
}

async function store(env: Env, file: PathRef, source: Readable, size: number, options: WriteOptions): Promise<WriteResult> {
  const { graph } = env
  const { signal } = options
  const partSize = preferredPart(env.options)
  const input = parts(abortable(source, signal), partSize, size)
  const hash = createHasher('quickxor')
  try {
    // Setting the dates afterwards would add a version to files in SharePoint. Only sessions take them along, but no empty files.
    const timed = options.modified !== undefined || options.created !== undefined
    if (size === 0 || (size <= partSize && !timed)) {
      const buffers: Buffer[] = []
      for await (const part of input) { hash.update(part); buffers.push(part) }
      const json = await withFileUrl(env, file, options.exists === true, url => graph.json<DriveItem>({
        method: 'PUT', url: `${url}/content`, body: buffers[0] ?? Buffer.alloc(0), headers: { 'content-type': options.contentType ?? 'application/octet-stream' },
        retries: env.options.getNumber('connection.retry', 1), ...(signal && { signal }),
      }), signal)
      const result = writeResult(file, json, { size, hash: hash.digest() })
      const dated = timed ? await setTimestamps(env, result.ref, options, signal) : undefined
      return dated ? writeResult(file, dated, { size }) : result
    }
    const url = await createSession(env, file, size, options)
    try {
      let progress: Progress = { next: 0 }
      let offset = 0
      for await (const part of input) {
        progress = await sendBuffer(graph, url, part, offset, size, signal)
        hash.update(part)
        offset += part.length
      }
      const digest = hash.digest()
      return writeResult(file, progress.item ?? await recover(env, file, digest, signal), { size, hash: digest })
    } catch (e) {
      // The original failure matters. An abandoned session would expire by itself after some days.
      await cancelSession(graph, url, AbortSignal.timeout(10_000)).catch(() => undefined)
      // Sessions that no longer exist cannot be continued: the whole upload has to start over.
      throw isNotFound(e) ? new BackendError('retriable', 'The upload session has expired', { path: file.path, cause: e }) : e
    }
  } finally {
    await input.return(undefined)
    source.destroy()
  }
}

/** The reply to the last range was lost: the upload is complete when the server has a file with the same content. */
async function recover({ tree }: Env, file: PathRef, hash: string, signal?: AbortSignal): Promise<DriveItem> {
  const { json } = await tree.fetch(file.path, signal)
  const stored = json.file?.hashes?.quickXorHash
  if (stored && quickXorToHex(stored) === hash) return json
  throw new BackendError('retriable', 'The connection was lost before the upload was complete', { path: file.path })
}

/** Passes data through and adds it to `hash`. */
function hashing(hash: Hasher): Transform {
  return new Transform({ transform(chunk: Buffer, _encoding, callback) { hash.update(chunk); callback(null, chunk) } })
}

export function multipart(env: Env): MultipartFeature {
  const { graph } = env
  const partSize = preferredPart(env.options)
  /** Uploads this session has worked on. Other sessions may have continued them since. */
  const known = new Map<string, Progress>()
  const sessionOf = ({ state }: MultipartUpload): { url: string; total: number } => {
    if (!state?.url || !state.size) throw new BackendError('invalid-argument', 'The upload has no session')
    return { url: state.url, total: Number(state.size) }
  }
  return {
    threshold: Math.max(1, env.options.getNumber('onedrive.upload.multipart.threshold', 32 * UNIT)),
    minPartSize: UNIT,
    maxParts: Math.ceil(MAX_FILE / UNIT),
    partMultiple: UNIT,
    parallel: false,
    partSize: () => partSize,

    async create(file, options) {
      if (!options.size) throw new BackendError('invalid-argument', 'Uploads in parts need the size of the file', { path: file.path })
      const url = await createSession(env, file, options.size, options)
      const upload: MultipartUpload = { id: randomUUID(), file, createdAt: Date.now(), partSize, state: { url, size: String(options.size) } }
      known.set(upload.id, { next: 0, hash: createHasher('quickxor') })
      return upload
    },

    async uploadPart(upload, number, source, { offset, size, signal }) {
      const { url, total } = sessionOf(upload)
      try {
        const progress = known.get(upload.id)
        // Until the reply arrives, only the server knows how much it has got.
        known.delete(upload.id)
        const end = offset + size
        const next = progress?.next === offset ? offset : await received(graph, url, total, signal)
        if (next < offset) throw new BackendError('interoperability', `The server expects the upload to continue at byte ${next}`, { path: upload.file.path })
        if (next >= end) return { number, size }
        const hash = progress?.next === offset ? progress.hash : undefined
        const transform = next > offset ? new SliceStream(next - offset) : hash && hashing(hash)
        const body = transform ? pipeline(source, transform, () => { /* surfaced by the result */ }) : source
        const reached = await sendRange(graph, url, abortable(body, signal), next, end - next, total, signal)
        known.set(upload.id, { ...reached, ...(hash && { hash }) })
        if (reached.next < end) throw new BackendError('retriable', 'The server received the part incompletely', { path: upload.file.path })
        // `complete` may run in another session, which finds the stored file with this id.
        return { number, size, ...(reached.item?.parentReference?.driveId && { etag: encodeId(resolvedOf(reached.item, '')) }) }
      } finally {
        source.destroy()
      }
    },

    async listParts(upload, { signal } = {}) {
      const { url, total } = sessionOf(upload)
      const next = await received(graph, url, total, signal)
      known.set(upload.id, { next })
      const size = upload.partSize ?? partSize
      return Array.from({ length: Math.floor(next / size) }, (_, i) => ({ number: i + 1, size }))
    },

    async complete(upload, parts, { signal } = {}) {
      const { item, hash } = known.get(upload.id) ?? {}
      known.delete(upload.id)
      // Without the item another session has sent the last part, and the hash covers only some of the content.
      const stored = decodeId(parts.at(-1)?.etag ?? '')
      if (!item && !stored) throw new BackendError('retriable', 'The upload is incomplete', { path: upload.file.path })
      const json = item ?? await graph.json<DriveItem>({ url: itemUrl(stored!.target), query: { $select: SELECT }, ...(signal && { signal }) })
      return writeResult(upload.file, json, { size: sessionOf(upload).total, hash: item && hash?.digest() })
    },

    async abort(upload, { signal } = {}) {
      known.delete(upload.id)
      await cancelSession(graph, sessionOf(upload).url, signal)
    },
  }
}
