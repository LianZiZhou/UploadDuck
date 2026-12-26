import type { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, OpOptions, PathRef, UploadedPart, WriteOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { retry, throwIfAborted } from '../../core/util/async.ts'
import { locate } from './files.ts'
import { uploadInfo } from './metadata.ts'
import { MAX_SINGLE_SIZE, SLOW_TIMEOUT } from './services.ts'
import type { B2Services } from './services.ts'
import type { B2File, B2Part } from './types.ts'
import { requestedEncryption, writeResult } from './upload.ts'

export const MAX_PARTS = 10_000

/** B2 wants at least two parts, and all but the last one of the minimum size. */
export function partSize({ client, options }: B2Services, size: number): number {
  const { recommendedPartSize, minimumPartSize } = client.authorization
  const wanted = Math.min(options.getNumber('b2.upload.largeobject.size', recommendedPartSize), Math.ceil(size / 2), MAX_SINGLE_SIZE)
  return Math.max(wanted, minimumPartSize, Math.ceil(size / MAX_PARTS))
}

export async function start(b2: B2Services, file: PathRef, options: WriteOptions): Promise<B2File> {
  const { signal } = options
  const { bucket, key } = locate(file)
  const encryption = requestedEncryption(options.encryption)
  return startLargeFile(b2, { bucketId: await b2.buckets.id(bucket, signal), fileName: key, ...uploadInfo(options, true), ...(encryption && { serverSideEncryption: encryption }) }, signal)
}

/** The signal does not cut the request off: an unfinished file whose id nobody knows would stay and cost money. */
export function startLargeFile(b2: B2Services, request: Record<string, unknown>, signal?: AbortSignal): Promise<B2File> {
  return retry(async () => {
    throwIfAborted(signal)
    const starting = b2.client.call<B2File>('b2_start_large_file', request, { retries: 0 })
    try { return await untilAborted(starting, signal) } catch (e) {
      if (signal?.aborted) b2.client.cleanUp(starting.then(({ fileId }) => cancel(b2, fileId))).catch(() => undefined)
      throw e
    }
  }, { retries: b2.options.getNumber('connection.retry', 2), ...(signal && { signal }) })
}

export function uploadPart(b2: B2Services, fileId: string, number: number, content: Uint8Array | Readable, size: number, sha1?: string, signal?: AbortSignal): Promise<B2Part> {
  return b2.uploader.send<B2Part>({ to: { fileId }, content, size, headers: { 'x-bz-part-number': String(number), 'content-type': 'application/octet-stream' }, ...(sha1 && { sha1 }), ...(signal && { signal }) })
}

export async function finish(b2: B2Services, fileId: string, parts: B2Part[], signal?: AbortSignal): Promise<B2File> {
  try {
    return await b2.client.call<B2File>('b2_finish_large_file', { fileId, partSha1Array: parts.map(p => p.contentSha1) }, { timeout: SLOW_TIMEOUT, ...(signal && { signal }) })
  } catch (e) {
    // When the reply to a successful call got lost, repeating it fails although the file is complete.
    const error = toBackendError(e)
    if (error.status !== 400 && !error.retriable) throw error
    const file = await b2.client.call<B2File>('b2_get_file_info', { fileId }, { ...(signal && { signal }) }).catch(() => undefined)
    if (file?.action !== 'upload') throw error
    return file
  } finally { b2.uploader.forget(fileId) }
}

export async function cancel(b2: B2Services, fileId: string, signal?: AbortSignal): Promise<void> {
  b2.uploader.forget(fileId)
  await b2.client.cleanUp(b2.client.call('b2_cancel_large_file', { fileId }, { ...(signal && { signal }) }))
}

/** Removes what a failed operation has stored. Its error matters more, and nobody waits for this after canceling. */
export async function giveUp(b2: B2Services, fileId: string, signal?: AbortSignal): Promise<void> {
  const done = cancel(b2, fileId).catch(() => undefined)
  if (!signal?.aborted) await done
}

export function multipartFeature(b2: B2Services): MultipartFeature {
  const { minimumPartSize } = b2.client.authorization
  const toUpload = (file: PathRef, started: B2File): MultipartUpload => ({ id: started.fileId, file: { path: file.path, type: 'file' }, createdAt: Number(started.uploadTimestamp) })
  const toPart = (part: B2Part): UploadedPart => ({ number: part.partNumber, size: Number(part.contentLength), checksum: { algorithm: 'sha1', hash: part.contentSha1 } })
  return {
    threshold: Math.max(minimumPartSize + 1, Math.min(b2.options.getNumber('b2.upload.largeobject.threshold', 200_000_000), MAX_SINGLE_SIZE)),
    minPartSize: minimumPartSize, maxParts: MAX_PARTS, parallel: true, partSize: size => partSize(b2, size),

    async create(file, options) {
      throwIfAborted(options.signal)
      return toUpload(file, await start(b2, file, options))
    },

    async pending(file, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const { bucket, key } = locate(file)
      const bucketId = await b2.buckets.id(bucket, signal)
      const uploads: MultipartUpload[] = []
      let startFileId: string | null | undefined
      do {
        const page: { files: B2File[]; nextFileId: string | null } = await b2.client.call('b2_list_unfinished_large_files', { bucketId, namePrefix: key, maxFileCount: 100, ...(startFileId && { startFileId }) }, { ...(signal && { signal }) })
        uploads.push(...page.files.filter(f => f.fileName === key).map(f => toUpload(file, f)))
        startFileId = page.nextFileId
      } while (startFileId)
      return uploads.sort((a, b) => b.createdAt! - a.createdAt!)
    },

    async uploadPart(upload, number, source, { size, checksum, signal }) {
      try {
        throwIfAborted(signal)
        return toPart(await uploadPart(b2, upload.id, number, source, size, checksum?.algorithm === 'sha1' ? checksum.hash : undefined, signal))
      } finally { source.destroy() }
    },

    async listParts(upload, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const parts: UploadedPart[] = []
      let startPartNumber: number | null | undefined
      do {
        const page: { parts: B2Part[]; nextPartNumber: number | null } = await b2.client.call('b2_list_parts', { fileId: upload.id, maxPartCount: 1000, ...(startPartNumber && { startPartNumber }) }, { ...(signal && { signal }) })
        parts.push(...page.parts.map(toPart))
        startPartNumber = page.nextPartNumber
      } while (startPartNumber)
      return parts
    },

    async complete(upload, uploaded, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      const parts = [...uploaded].sort((a, b) => a.number - b.number).map((part, i): B2Part => {
        if (part.number !== i + 1 || part.checksum?.algorithm !== 'sha1') throw new BackendError('invalid-argument', `Part ${i + 1} of the upload is missing`, { path: upload.file.path })
        return { partNumber: part.number, contentLength: part.size, contentSha1: part.checksum.hash }
      })
      return writeResult(upload.file, await finish(b2, upload.id, parts, signal))
    },

    async abort(upload, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      await cancel(b2, upload.id, signal)
    },
  }
}
