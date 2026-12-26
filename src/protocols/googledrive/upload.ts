import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import mime from 'mime'
import type { MultipartFeature, MultipartUpload, PartOptions, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { sleep, throwIfAborted } from '../../core/util/async.ts'
import { basename } from '../../core/util/paths.ts'
import { abortable, chunked, SliceStream } from '../../core/util/streams.ts'
import { backoff, isNotFound, located, UPLOAD } from './api.ts'
import type { ApiRequest, DriveApi } from './api.ts'
import { toItem } from './items.ts'
import { toName } from './names.ts'
import { inTrash, isFixed, isSharedDrive, parentIdOf } from './tree.ts'
import type { DriveTree } from './tree.ts'
import { FILE_FIELDS, FOLDER, GOOGLE_TYPE } from './types.ts'
import type { DriveFile } from './types.ts'

const MIB = 1024 * 1024
/** All chunks of a resumable upload except the last have to be a multiple of this. */
const UNIT = 256 * 1024
/** Kept in memory to repeat it after a failure. */
const CHUNK = 8 * MIB
/** Largest file that a single request may carry. */
const DIRECT_LIMIT = 5_000_000
const MAX_PARTS = 10_000
const PART = 32 * MIB
const RESULT_FIELDS = `${FILE_FIELDS},sha1Checksum,sha256Checksum`

interface Target {
  method: 'POST' | 'PATCH'
  url: string
  metadata: Record<string, unknown>
  contentType: string
  ids: string[]
  /** Reserved id of a new file. */
  created?: string
  /** Shortcut through which an existing file is written. */
  link?: string
  /** Folder that contains the file or the shortcut, unless it is one of the collections of this client. */
  parentId?: string | undefined
}

/** Decides between a new file and new content for an existing one, which keeps its id, links and permissions. */
async function prepare(tree: DriveTree, ref: PathRef, options: WriteOptions): Promise<Target> {
  const { modified, created, metadata, contentType, signal } = options
  if (isFixed(ref.path) || isSharedDrive(ref.path) || inTrash(ref.path)) tree.checkWritable(ref)
  const occupant = await tree.occupant(ref, signal)
  const existing = occupant && await tree.follow(occupant, signal, true)
  if (existing?.trashed) throw new BackendError('not-found', 'The target of the shortcut is in the trash')
  if (existing?.mimeType === FOLDER) throw new BackendError('conflict', 'A folder with the same name already exists')
  if (existing && tree.viewOf(existing.mimeType)) throw new BackendError('unsupported', 'Google documents cannot be replaced by uploading a file')
  // A type of Google documents would convert the file.
  const type = contentType && /^[\x20-\x7e]+$/.test(contentType) && !contentType.startsWith(GOOGLE_TYPE) ? contentType : mime.getType(basename(ref.path)) ?? 'application/octet-stream'
  const shared = {
    mimeType: type, ...(modified !== undefined && { modifiedTime: new Date(modified).toISOString() }),
    ...(metadata && Object.keys(metadata).length && { properties: metadata }),
  }
  if (existing) return { method: 'PATCH', url: `${UPLOAD}/${encodeURIComponent(existing.id)}`, metadata: shared, contentType: type, ids: [existing.id], parentId: parentIdOf(ref.path, occupant!), ...(occupant !== existing && { link: occupant!.id }) }
  tree.checkWritable(ref)
  const parent = await tree.parent(ref, signal)
  const id = await tree.reserve(ref.path, parent.id, signal)
  return {
    method: 'POST', url: UPLOAD, contentType: type, ids: [parent.id], created: id, parentId: parent.id,
    metadata: { ...shared, id, name: toName(basename(ref.path)), parents: [parent.id], ...(created !== undefined && { createdTime: new Date(created).toISOString() }) },
  }
}

/** Metadata and content in one request. */
function sendAll(tree: DriveTree, target: Target, data: Buffer, signal?: AbortSignal): Promise<DriveFile> {
  const boundary = `uploadduck_${randomUUID()}`
  const send = () => tree.api.json<DriveFile>({
    method: target.method, url: target.url, ids: target.ids, query: { uploadType: 'multipart', supportsAllDrives: true, fields: RESULT_FIELDS },
    headers: { 'content-type': `multipart/related; boundary=${boundary}` },
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(target.metadata)}\r\n--${boundary}\r\nContent-Type: ${target.contentType}\r\n\r\n`),
      data, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    repeat: target.created === undefined ? 'always' : 'throttled', slow: true, ...(signal && { signal }),
  })
  return target.created === undefined ? send() : tree.create(target.created, send, signal, RESULT_FIELDS)
}

/** Opens an upload session and returns its URI, which is valid for a week and needs no further authorization. */
async function begin(api: DriveApi, target: Target, size: number | undefined, signal?: AbortSignal): Promise<string> {
  const response = await api.request({
    method: target.method, url: target.url, ids: target.ids, query: { uploadType: 'resumable', supportsAllDrives: true, fields: RESULT_FIELDS },
    headers: { 'x-upload-content-type': target.contentType, 'x-upload-content-length': size }, json: target.metadata, ...(signal && { signal }),
    // Canceled in this moment, the session exists although its URI has not arrived yet.
    late: async answer => discardSession(api, await sessionUri(answer)),
  })
  return sessionUri(response)
}

async function sessionUri(response: HttpResponse): Promise<string> {
  await response.discard()
  const session = response.header('location')
  if (!session) throw new BackendError('interoperability', 'Google Drive did not open an upload session')
  return session
}

/** The stored file after the last byte, or the number of bytes received so far. */
type Progress = { file: DriveFile; received?: undefined } | { file?: undefined; received: number }

async function progressOf(response: HttpResponse): Promise<Progress> {
  if (response.ok) return { file: await response.json<DriveFile>() }
  await response.discard()
  const last = /^bytes=0-(\d+)$/.exec(response.header('range') ?? '')?.[1]
  return { received: last === undefined ? 0 : Number(last) + 1 }
}

async function put(api: DriveApi, session: string, range: string, options: Pick<ApiRequest, 'body' | 'contentLength' | 'repeat' | 'signal'> = {}): Promise<Progress> {
  try {
    // 308 means here that the upload is incomplete.
    return await progressOf(await api.request({ method: 'PUT', url: session, headers: { 'content-range': `bytes ${range}` }, noAuth: true, redirect: 'manual', allow: [308], slow: true, ...options }))
  } catch (e) {
    const error = toBackendError(e)
    if (error.status !== 404 && error.status !== 410) throw error
    throw new BackendError('not-found', 'The upload session has expired. The upload has to be started again', { status: error.status, cause: e })
  }
}

/** Asks how much has arrived. */
const query = (api: DriveApi, session: string, total: number | undefined, signal?: AbortSignal): Promise<Progress> => put(api, session, `*/${total ?? '*'}`, signal && { signal })

/** Discards an unfinished upload. The server would do so after a week. */
async function discardSession(api: DriveApi, session: string, signal?: AbortSignal): Promise<void> {
  const response = await api.request({ method: 'DELETE', url: session, noAuth: true, allow: true, repeat: 'never', timeout: 10_000, ...(signal && { signal }) })
  await response.discard()
}

/** Sends a chunk that is held in memory. `total` is given with the last one, which results in the stored file. */
async function sendChunk(api: DriveApi, session: string, data: Buffer, offset: number, total: number | undefined, signal?: AbortSignal): Promise<DriveFile | undefined> {
  const end = offset + data.length
  let position = offset
  for (let attempt = 0; ;) {
    let progress: Progress
    try {
      progress = await put(api, session, `${position}-${end - 1}/${total ?? '*'}`, { body: data.subarray(position - offset), repeat: 'never', ...(signal && { signal }) })
    } catch (e) {
      const error = toBackendError(e)
      if (attempt >= api.retries(error)) throw error
      await sleep(error.retryAfter ?? backoff(attempt), signal)
      progress = await query(api, session, total, signal)
    }
    attempt++
    if (progress.file) return progress.file
    const { received } = progress
    if (received === end && total === undefined) return undefined
    if (received < offset || received >= end) throw new BackendError('interoperability', 'Google Drive reports an unexpected state of the upload')
    if (received > position) attempt = 0
    else if (attempt > 5) throw new BackendError('retriable', 'Google Drive does not accept more data')
    position = received
  }
}

function finish(tree: DriveTree, ref: PathRef, file: DriveFile, size: number, checksum: WriteOptions['checksum'], { link, parentId }: Pick<Target, 'link' | 'parentId'>): WriteResult {
  const hashes: Record<string, string | undefined> = { md5: file.md5Checksum, sha1: file.sha1Checksum, sha256: file.sha256Checksum }
  const hash = checksum && hashes[checksum.algorithm]
  if ((hash && hash.toLowerCase() !== checksum.hash.toLowerCase()) || (file.size !== undefined && Number(file.size) !== size)) {
    throw new BackendError('checksum-mismatch', 'The content stored by Google Drive differs from the file sent')
  }
  tree.checkStored(file, ref.path)
  tree.cache.keep(file)
  // At this path is the shortcut. With the id of its target, a deletion would hit the wrong file.
  const fileId = link ?? file.id
  tree.cache.remember(ref.path, fileId, parentId)
  return { ref: { path: ref.path, type: 'file', fileId, ...(parentId !== undefined && { parentId }) }, attributes: toItem(tree, ref.path, file).attributes }
}

/** Uploads to the same path wait for each other, since the second one has to find the file of the first. */
export function write(tree: DriveTree, ref: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  source.on('error', () => {})
  return tree.cache.exclusive(ref.path, () => store(tree, ref, source, options), options.signal)
}

async function store(tree: DriveTree, ref: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { size, checksum, signal } = options
  const { api } = tree
  let session: string | undefined
  // Unlike the source itself, this ends at once when the signal aborts while the source is stuck.
  const input = abortable(source, signal)
  // A failure of the source is noticed when it is read, not while the target is being looked up.
  input.on('error', () => {})
  try {
    throwIfAborted(signal)
    const target = await prepare(tree, ref, options)
    let offset = 0
    let pending: Buffer = Buffer.alloc(0)
    // One chunk is held back, since the last one has to be marked.
    for await (const chunk of chunked(input, CHUNK)) {
      if (pending.length) {
        session ??= await begin(api, target, size, signal)
        await sendChunk(api, session, pending, offset, undefined, signal)
        offset += pending.length
      }
      pending = chunk
    }
    if (pending.length > DIRECT_LIMIT) session ??= await begin(api, target, size, signal)
    const total = offset + pending.length
    if (size !== undefined && total !== size) throw new BackendError('interoperability', `Expected ${size} bytes, got ${total}`)
    const file = session === undefined ? await sendAll(tree, target, pending, signal) : (await sendChunk(api, session, pending, offset, total, signal))!
    session = undefined
    return finish(tree, ref, file, total, checksum, target)
  } catch (e) {
    input.destroy()
    source.destroy()
    if (session !== undefined) discardSession(api, session).catch(() => {})
    // Without its session the whole upload has to be repeated, which only the caller can do.
    const expired = session !== undefined && isNotFound(e)
    throw located(expired ? new BackendError('connection-lost', (e as Error).message, { cause: e }) : e, ref.path, signal)
  }
}

/** Large files as one upload session that survives a restart of the application. Only `state` contains its URI. */
export function multipart(tree: DriveTree): MultipartFeature {
  const { api } = tree
  /** Results of uploads whose last part has been sent by this connection. */
  const stored = new Map<string, DriveFile>()
  const sessionOf = (upload: MultipartUpload) => ({ session: upload.state?.['session'] ?? '', size: Number(upload.state?.['size']) })

  async function uploadPart(upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart> {
    const { offset, size, signal } = part
    const { session, size: total } = sessionOf(upload)
    const end = offset + size
    source.on('error', () => {})
    throwIfAborted(signal)
    // Other connections may have sent the previous parts, and a repeated part may have arrived in pieces.
    const before = await query(api, session, total, signal)
    if (before.file) stored.set(upload.id, before.file)
    const received = before.file ? total : before.received!
    if (received < offset) throw new BackendError('interoperability', 'Google Drive only accepts the parts of an upload in their order')
    if (received >= end) { source.destroy(); return { number, size } }
    const body = received === offset ? source : pipeline(source, new SliceStream(received - offset), () => { /* surfaces in the request */ })
    const after = await put(api, session, `${received}-${end - 1}/${total}`, { body, contentLength: end - received, repeat: 'never', ...(signal && { signal }) })
    if (after.file) stored.set(upload.id, after.file)
    else if (after.received !== end) throw new BackendError('retriable', 'Google Drive has stored a part incompletely')
    return { number, size }
  }

  return {
    threshold: 64 * MIB, minPartSize: UNIT, partMultiple: UNIT, maxParts: MAX_PARTS, parallel: false,
    partSize: size => Math.max(PART, Math.ceil(size / MAX_PARTS / UNIT) * UNIT),
    async create(file, options) {
      const { size, checksum, signal } = options
      try {
        throwIfAborted(signal)
        if (size === undefined) throw new BackendError('invalid-argument', 'The size of the file has to be known')
        const target = await prepare(tree, file, options)
        const session = await begin(api, target, size, signal)
        return { id: randomUUID(), file, createdAt: Date.now(), state: { session, size: String(size), ...(target.link !== undefined && { link: target.link }), ...(target.parentId !== undefined && { parentId: target.parentId }), ...(checksum && { [checksum.algorithm]: checksum.hash }) } }
      } catch (e) {
        throw located(e, file.path, signal)
      }
    },
    uploadPart: (upload, number, source, part) => uploadPart(upload, number, source, part).catch((e: unknown) => {
      source.destroy()
      throw located(e, upload.file.path, part.signal)
    }),
    async complete(upload, _parts, options = {}) {
      const { signal } = options
      const { session, size } = sessionOf(upload)
      try {
        throwIfAborted(signal)
        const file = stored.get(upload.id) ?? (await query(api, session, size, signal)).file
        if (!file) throw new BackendError('interoperability', 'The upload is incomplete')
        stored.delete(upload.id)
        const algorithm = (['md5', 'sha1', 'sha256'] as const).find(a => upload.state?.[a] !== undefined)
        return finish(tree, upload.file, file, size, algorithm && { algorithm, hash: upload.state![algorithm]! }, upload.state ?? {})
      } catch (e) {
        throw located(e, upload.file.path, signal)
      }
    },
    async abort(upload, options = {}) {
      stored.delete(upload.id)
      await discardSession(api, sessionOf(upload).session, options.signal).catch((e: unknown) => { throw located(e, upload.file.path, options.signal) })
    },
  }
}
