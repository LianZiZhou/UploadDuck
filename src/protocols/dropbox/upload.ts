import { Transform, pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, OpOptions, PathRef, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { createHasher } from '../../core/util/checksum.ts'
import type { Hasher } from '../../core/util/checksum.ts'
import { abortable, chunked } from '../../core/util/streams.ts'
import type { CallOptions, DropboxApi } from './api.ts'
import { DropboxError } from './errors.ts'
import { fileAttributes, formatTimestamp } from './model.ts'
import type { FileMetadata, Metadata } from './model.ts'

const MIB = 1024 * 1024
/** Dropbox stores and hashes files in blocks of this size. */
const BLOCK_SIZE = 4 * MIB
/** Largest content of one request. */
const MAX_REQUEST = 150 * MIB
/** Contents up to this size are held in memory, so that a rejected request can be repeated. */
const BUFFER_SIZE = 2 * BLOCK_SIZE
const MIN_PART = 4 * BLOCK_SIZE
/** Largest multiple of the block size that fits into one request. */
const MAX_PART = Math.floor(MAX_REQUEST / BLOCK_SIZE) * BLOCK_SIZE
/** Documented limit of upload sessions. */
const MAX_FILE = 2 ** 41 - 2 ** 22
/** Storing a large file takes the server longer than other requests. */
const FINISH_TIMEOUT = 180_000

function commitInfo(path: string, modified: number | undefined): Record<string, unknown> {
  return { path, mode: 'overwrite', autorename: false, ...(modified !== undefined && { client_modified: formatTimestamp(modified) }) }
}

function result(file: PathRef, metadata: FileMetadata, expected: string | undefined): WriteResult {
  if (expected !== undefined && metadata.content_hash !== undefined && metadata.content_hash !== expected) {
    throw new BackendError('checksum-mismatch', 'The content stored by Dropbox differs from the local file', { path: file.path })
  }
  return { ref: { path: file.path, type: 'file', fileId: metadata.id }, attributes: fileAttributes(metadata) }
}

const expectedHash = (options: Pick<WriteOptions, 'checksum'>) => options.checksum?.algorithm === 'dropbox' ? options.checksum.hash : undefined

async function start(api: DropboxApi, options: CallOptions): Promise<string> {
  return (await api.upload<{ session_id: string }>('files/upload_session/start', { close: false }, undefined, options)).session_id
}

/** `hash` is the content hash of the complete file, if it is known. */
async function finish(api: DropboxApi, session: string, size: number, commit: Record<string, unknown>, hash: string | undefined, options: CallOptions): Promise<FileMetadata> {
  try {
    // Only the hash tells after a lost reply whether the file was stored. Otherwise the caller has to find out.
    return await api.upload<FileMetadata>('files/upload_session/finish', { cursor: { session_id: session, offset: size }, commit }, undefined, { ...options, timeout: FINISH_TIMEOUT, once: hash === undefined })
  } catch (e) {
    const error = expired(e, options.path)
    if (error === e || hash === undefined) throw error
    const stored = await api.rpc<Metadata>('files/get_metadata', { path: commit['path'] }, options).catch(() => undefined)
    if (stored?.['.tag'] !== 'file' || stored.content_hash !== hash) throw error
    return stored
  }
}

/** These refer to the session and not to the file. It is gone, or lacks data that was sent earlier. */
const UNUSABLE = ['not_found', 'closed', 'incorrect_offset']

function expired(e: unknown, path: string | undefined): unknown {
  if (!(e instanceof DropboxError) || !UNUSABLE.includes(e.tags.at(-1)!)) return e
  return new BackendError('not-found', 'The upload session is no longer available. The upload has to be started again', { cause: e, ...(path !== undefined && { path }) })
}

function contentHash(data: Buffer): string {
  const hash = createHasher('dropbox')
  hash.update(data)
  return hash.digest()
}

/** `hash` is the content hash of `body`, if it is known. */
async function append(api: DropboxApi, session: string, offset: number, body: Buffer | Readable, size: number, hash: string | undefined, options: CallOptions): Promise<void> {
  try {
    await api.upload('files/upload_session/append_v2', { cursor: { session_id: session, offset }, close: false, ...(hash !== undefined && { content_hash: hash }) }, body, { ...options, size })
  } catch (e) {
    // The server has this data already when the reply to an earlier attempt got lost.
    if (!(e instanceof DropboxError) || !(Number(e.union['correct_offset']) >= offset + size)) throw expired(e, options.path)
  }
}

/**
 * Passes on exactly `size` bytes. The last chunk is held back until the source has ended, because the server stores the
 * content as soon as the announced number of bytes has arrived.
 */
function exactly(size: number, hash?: Hasher): Transform {
  let seen = 0
  let last: Buffer | undefined
  const wrong = (what: string) => new BackendError('interoperability', `Expected ${size} bytes, but the source has ${what}`)
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length
      if (seen > size) return callback(wrong('more'))
      hash?.update(chunk)
      const ready = last
      last = chunk
      callback(null, ready)
    },
    flush(callback) { if (seen < size) callback(wrong('fewer')); else callback(null, last) },
  })
}

/** Sends one request while the source is being read. */
async function writeStream(api: DropboxApi, source: Readable, size: number, commit: Record<string, unknown>, expected: string | undefined, options: CallOptions): Promise<Written> {
  const hash = createHasher('dropbox')
  const body = pipeline(source, exactly(size, hash), () => { /* surfaced by the request */ })
  let metadata: FileMetadata | undefined
  let session: unknown
  try {
    metadata = await api.upload<FileMetadata>('files/upload', { ...commit, ...(expected !== undefined && { content_hash: expected }) }, body, { ...options, size })
  } catch (e) {
    // The content has arrived and only storing the file failed. That can be repeated without sending it again.
    session = e instanceof DropboxError && e.retriable ? e.union['upload_session_id'] : undefined
    if (typeof session !== 'string') throw e
  }
  const actual = hash.digest()
  return { hash: actual, metadata: metadata ?? await finish(api, session as string, size, commit, actual, options) }
}

/** A stored file and the hash of what was sent. */
interface Written { metadata: FileMetadata; hash: string }

/** Reads block by block: one request for small files, a sequential upload session otherwise. */
async function writeBlocks(api: DropboxApi, source: Readable, size: number | undefined, commit: Record<string, unknown>, expected: string | undefined, options: CallOptions): Promise<Written> {
  const place = options.path === undefined ? {} : { path: options.path }
  const hash = createHasher('dropbox')
  let session: string | undefined
  let offset = 0
  let pending: Buffer = Buffer.alloc(0)
  for await (const block of chunked(source, BUFFER_SIZE)) {
    hash.update(block)
    if (pending.length) {
      session ??= await start(api, options)
      await append(api, session, offset, pending, pending.length, contentHash(pending), options)
      offset += pending.length
    }
    pending = block
  }
  const total = offset + pending.length
  if (size !== undefined && total !== size) throw new BackendError('interoperability', `Expected ${size} bytes, got ${total}`, place)
  const actual = hash.digest()
  if (expected !== undefined && actual !== expected) throw new BackendError('checksum-mismatch', 'The file has changed while it was being uploaded', place)
  if (session === undefined) return { hash: actual, metadata: await api.upload<FileMetadata>('files/upload', { ...commit, content_hash: actual }, pending, options) }
  await append(api, session, offset, pending, pending.length, contentHash(pending), options)
  return { hash: actual, metadata: await finish(api, session, total, commit, actual, options) }
}

export async function write(api: DropboxApi, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { size, signal } = options
  const call = { signal, path: file.path }
  const commit = commitInfo(file.path, options.modified)
  const expected = expectedHash(options)
  const input = abortable(source, signal)
  try {
    const { metadata, hash } = size !== undefined && size > BUFFER_SIZE && size <= MAX_REQUEST
      ? await writeStream(api, input, size, commit, expected, call)
      : await writeBlocks(api, input, size, commit, expected, call)
    return result(file, metadata, hash)
  } catch (e) {
    input.destroy()
    throw signal?.aborted ? new BackendError('canceled') : toBackendError(e, { path: file.path })
  }
}

/**
 * Upload sessions take parts of any size in order. Concurrent sessions would accept them in any order except for the last
 * one, which has to be the final request and usually is the smallest and fastest.
 */
export function multipart(api: DropboxApi): MultipartFeature {
  return {
    threshold: 48 * MIB,
    minPartSize: BLOCK_SIZE,
    maxParts: Math.ceil(MAX_FILE / MAX_PART),
    parallel: false,
    // Some teams have a monthly limit on the number of upload requests, hence the generous parts.
    partSize: size => Math.min(MAX_PART, Math.max(MIN_PART, Math.ceil(size / 1000 / BLOCK_SIZE) * BLOCK_SIZE)),
    async create(file, options) {
      if (options.size === undefined) throw new BackendError('invalid-argument', 'The size of the file has to be known', { path: file.path })
      const id = await start(api, { signal: options.signal, path: file.path })
      const hash = expectedHash(options)
      return {
        id, file, createdAt: Date.now(),
        state: { size: String(options.size), ...(options.modified !== undefined && { modified: String(options.modified) }), ...(hash !== undefined && { hash }) },
      }
    },
    async uploadPart(upload, number, source, part) {
      const body = pipeline(source, exactly(part.size), () => { /* surfaced by the request */ })
      try {
        await append(api, upload.id, part.offset, body, part.size, expectedHash(part), { signal: part.signal, path: upload.file.path })
      } finally {
        source.destroy()
      }
      return { number, size: part.size, ...(part.checksum && { checksum: part.checksum }) }
    },
    async complete(upload, _parts, options: OpOptions = {}) {
      const { modified, hash } = upload.state ?? {}
      const commit = commitInfo(upload.file.path, modified === undefined ? undefined : Number(modified))
      return result(upload.file, await finish(api, upload.id, sizeOf(upload), commit, hash, { signal: options.signal, path: upload.file.path }), hash)
    },
    // There is no request to cancel a session. Dropbox discards it after seven days.
    abort: async () => undefined,
  }
}

function sizeOf(upload: MultipartUpload): number {
  return Number(upload.state?.['size'])
}
