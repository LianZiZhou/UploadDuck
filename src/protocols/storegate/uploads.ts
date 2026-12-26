import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { MultipartFeature, PathRef, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename } from '../../core/util/paths.ts'
import { chunked, readAll } from '../../core/util/streams.ts'
import type { StoregateApi } from './api.ts'
import { withPath } from './shared.ts'
import { CONFLICT, LOCKED } from './types.ts'
import type { StoregateFile } from './types.ts'

/** Storegate's own client sends larger files in parts of exactly this size. Nothing is known about other sizes. */
export const PART_SIZE = 10 * 1024 * 1024
/** Largest file accepted by Storegate's own client: 50 GB. */
const MAX_PARTS = 5120

export interface UploadTarget {
  api: StoregateApi
  /** Id of the folder that contains `file`. */
  parentId(file: PathRef, signal?: AbortSignal): Promise<string>
  /** Id of the lock on `file`; empty when there is none. */
  lockId(file: PathRef, signal?: AbortSignal): Promise<string>
  /** Builds the result from the answer to the last part, or asks the server when there is none. */
  result(file: PathRef, stored: StoregateFile | undefined, signal?: AbortSignal): Promise<WriteResult>
}

/** Announces a file. The answer is the URL that takes its content. Existing files get a new version. */
async function createSession({ api, parentId, lockId }: UploadTarget, file: PathRef, size: number, options: WriteOptions): Promise<string> {
  const { signal, modified, created, lockToken } = options
  const url = await api.json<unknown>({
    method: 'POST', resource: 'upload/resumable', ...(signal && { signal }),
    json: {
      id: '', fileName: encodeURIComponent(basename(file.path)), parentId: await parentId(file, signal), fileSize: size,
      modified: new Date(modified ?? Date.now()).toISOString(), created: created === undefined ? null : new Date(created).toISOString(), accessed: null,
      attributes: 0, flags: 0, lockID: lockToken === LOCKED ? await lockId(file, signal) : lockToken ?? '', conflictHandling: CONFLICT.overwrite,
    },
  })
  if (typeof url !== 'string' || !URL.canParse(url)) throw new BackendError('interoperability', 'Storegate did not return an upload address', { path: file.path })
  return url
}

async function sendPart(api: StoregateApi, url: string, data: Buffer, offset: number, total: number, signal?: AbortSignal): Promise<StoregateFile | undefined> {
  const response = await api.request({
    method: 'PUT', resource: url, body: data, headers: { 'content-type': 'application/octet-stream' }, redirect: 'manual', allow: [308],
    query: { offset, total }, ...(signal && { signal }),
  })
  const text = await response.text()
  if (offset + data.length < total || !text.startsWith('{')) return undefined
  return JSON.parse(text) as StoregateFile
}

async function cancelSession(api: StoregateApi, url: string, signal: AbortSignal): Promise<void> {
  await api.send({ method: 'DELETE', resource: url, signal, allow: [404, 410] })
}

export async function upload(target: UploadTarget, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  try {
    if (options.size === undefined) return await withTemporaryFile(source, options.signal, (stream, size) => upload(target, file, stream, { ...options, size }))
    const { api } = target
    const { size, signal } = options
    const wrongSize = (actual: string) => new BackendError('interoperability', `Expected ${size} bytes, got ${actual}`)
    const url = await createSession(target, file, size, options)
    let stored: StoregateFile | undefined
    try {
      let offset = 0
      for await (const part of chunked(source, PART_SIZE)) {
        const end = offset + part.length
        if (end > size) throw wrongSize('more')
        // Only the last part may be short.
        if (part.length < PART_SIZE && end < size) throw wrongSize(String(end))
        stored = await sendPart(api, url, part, offset, size, signal)
        offset = end
      }
      if (offset < size) throw wrongSize(String(offset))
      if (size === 0) stored = await sendPart(api, url, Buffer.alloc(0), 0, 0, signal)
    } catch (e) {
      // Independent of `signal`, which may be the reason for getting here.
      await cancelSession(api, url, AbortSignal.timeout(10_000)).catch(() => undefined)
      throw e
    }
    return await target.result(file, stored, signal)
  } catch (e) {
    source.destroy()
    throw options.signal?.aborted ? new BackendError('canceled') : withPath(e, file.path)
  }
}

/** The size has to be announced first, so content of unknown length takes a detour over the disk. */
async function withTemporaryFile<T>(source: Readable, signal: AbortSignal | undefined, use: (stream: Readable, size: number) => Promise<T>): Promise<T> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'uploadduck-'))
  try {
    const file = path.join(folder, 'content')
    await pipeline(source, createWriteStream(file, { mode: 0o600 }), signal ? { signal } : {})
    return await use(createReadStream(file), (await fs.stat(file)).size)
  } finally { await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }) }
}

export function multipartFeature(target: UploadTarget): MultipartFeature {
  const { api } = target
  const sizeOf = (state: Record<string, string> | undefined) => Number(state?.size)
  return {
    threshold: PART_SIZE, minPartSize: PART_SIZE, maxParts: MAX_PARTS, partMultiple: 'equal', parallel: false,
    partSize: () => PART_SIZE,
    async create(file, options) {
      if (options.size === undefined) throw new BackendError('invalid-argument', 'Storegate has to know the size of the file in advance', { path: file.path })
      const id = await createSession(target, file, options.size, options)
      return { id, file, createdAt: Date.now(), partSize: PART_SIZE, state: { size: String(options.size) } }
    },
    async uploadPart(session, number, source, { offset, size, signal }) {
      try {
        const data = await readAll(source, PART_SIZE)
        if (data.length !== size) throw new BackendError('interoperability', `Expected ${size} bytes, got ${data.length}`, { path: session.file.path })
        await sendPart(api, session.id, data, offset, sizeOf(session.state), signal)
        return { number, size }
      } catch (e) {
        source.destroy()
        throw signal?.aborted ? new BackendError('canceled') : withPath(e, session.file.path)
      }
    },
    // The server stores the file as soon as it has all parts.
    async complete({ file, state }, parts, options) {
      const sent = parts.reduce((sum, part) => sum + part.size, 0)
      if (sent !== sizeOf(state)) throw new BackendError('interoperability', `Expected ${state?.size} bytes, got ${sent}`, { path: file.path })
      return target.result(file, undefined, options?.signal)
    },
    abort: ({ id }, options) => cancelSession(api, id, options?.signal ?? AbortSignal.timeout(10_000)),
  }
}
