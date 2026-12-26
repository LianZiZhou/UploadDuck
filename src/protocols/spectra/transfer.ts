import { Readable } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import type { HeaderMap } from '../../core/net/http.ts'
import type { Checksum } from '../../core/contracts/index.ts'
import { checksumHeader, contentChecksum, hasherOf, fromContract } from './checksum.ts'
import type { ChecksumType } from './checksum.ts'
import type { Ds3Client } from './client.ts'
import type { Blob } from './messages.ts'
import type { JobObject } from './plans.ts'
import { spool } from './source.ts'
import type { Splitter } from './source.ts'

interface Common { bucket: string; signal?: AbortSignal; onWait?: (blob: Blob, seconds: number) => void }

async function ready(client: Ds3Client, object: JobObject, blob: Blob, { signal, onWait }: Common): Promise<void> {
  if (object.ready.has(blob.chunk)) return
  await client.waitForChunk(object.job, blob.chunk, { ...(signal && { signal }), onWait: seconds => onWait?.(blob, seconds) })
  object.ready.add(blob.chunk)
}

export interface Upload extends Common {
  source: Splitter
  /** Sent with every blob. */
  headers: HeaderMap
  /** Checksum of the complete content when known. */
  checksum?: Checksum
  checksumType: ChecksumType
  /** The data policy rejects blobs without a checksum in the request. */
  checksumRequired: boolean
}

/** Sends all blobs of an object. Their checksums are in `object.received` afterwards. */
export async function sendObject(client: Ds3Client, object: JobObject, upload: Upload): Promise<void> {
  try { await sendPieces(client, object, upload) } catch (e) { throw upload.source.failure ?? e }
}

async function sendPieces(client: Ds3Client, object: JobObject, upload: Upload): Promise<void> {
  const { bucket, headers, checksumType: type, signal, source: pieces } = upload
  for (const blob of object.blobs) {
    const hasher = hasherOf(type)
    const received = object.received.get(blob.offset)
    if (received !== undefined) {
      for await (const chunk of pieces.take(blob.length)) hasher.update(chunk)
      if (hasher.digest() !== received) throw new BackendError('local-io', 'The file was changed between two attempts to upload it')
      continue
    }
    await ready(client, object, blob, upload)
    const request = { ...(signal && { signal }) }
    const known = object.blobs.length === 1 ? fromContract(upload.checksum, type) : undefined
    if (upload.checksumRequired && !known) {
      const copy = await spool(pieces.take(blob.length), type, signal)
      try {
        await client.putBlob(bucket, object.job, blob, { ...request, body: copy.open(), headers: { ...headers, ...checksumHeader({ type, value: copy.checksum }) } })
      } finally { await copy.dispose() }
      object.received.set(blob.offset, copy.checksum)
    } else {
      const body = pieces.take(blob.length, chunk => hasher.update(chunk))
      await client.putBlob(bucket, object.job, blob, { ...request, body, headers: { ...headers, ...(known && checksumHeader(known)) } })
      object.received.set(blob.offset, hasher.digest())
    }
  }
  await pieces.finish()
}

export interface Download extends Common {
  offset: number
  /** Undefined reads to the end. */
  length?: number
  versionId?: string
  /** Called once, when the stream ended or was destroyed. */
  release(complete: boolean): Promise<void>
}

async function* receive(client: Ds3Client, object: JobObject, download: Download, signal: AbortSignal): AsyncGenerator<Buffer> {
  const end = download.length === undefined ? Infinity : download.offset + download.length
  let position = download.offset
  for (const blob of object.blobs) {
    const from = Math.max(blob.offset, position)
    const to = Math.min(blob.offset + blob.length, end)
    if (from >= to) continue
    if (from !== position) throw new BackendError('interoperability', `The job of the server does not cover ${blob.name}`)
    const whole = to - from === blob.length
    await ready(client, object, blob, { ...download, signal })
    const response = await client.getBlob(download.bucket, object.job, blob, {
      signal, ...(!whole && { range: rangeHeader(from, to - from)! }), ...(download.versionId !== undefined && { versionId: download.versionId }),
    })
    const expected = whole ? contentChecksum(response.headers) : undefined
    const hasher = expected && hasherOf(expected.type)
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      position += chunk.length
      if (position > to) throw new BackendError('interoperability', `The server sent more data than requested of ${blob.name}`)
      hasher?.update(chunk)
      yield chunk
    }
    if (position !== to) throw new BackendError('connection-lost', `The server sent only a part of ${blob.name}`)
    if (hasher && hasher.digest() !== expected!.value.trim()) throw new BackendError('checksum-mismatch', `The checksum of ${blob.name} does not match the data received`)
  }
  if (end !== Infinity && position !== end) throw new BackendError('interoperability', 'The job of the server does not cover the requested range')
}

/** Streams an object, or a range of it, in order. Data that is on tape arrives after the gateway has loaded it. */
export function receiveObject(client: Ds3Client, object: JobObject, download: Download): Readable {
  const closed = new AbortController()
  const { signal } = download
  const data = receive(client, object, download, signal ? AbortSignal.any([signal, closed.signal]) : closed.signal)
  let complete = false
  const onAbort = () => stream.destroy(new BackendError('canceled'))
  const stream = new Readable({
    read() {
      data.next().then(({ done, value }) => {
        if (done) complete = true
        this.push(done ? null : value)
      }, e => this.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })))
    },
    destroy(error, callback) {
      signal?.removeEventListener('abort', onAbort)
      // Ends a pending request or pause, which would otherwise live on until the next chunk is due.
      closed.abort()
      download.release(complete).then(() => callback(error), () => callback(error))
    },
  })
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true })
  return stream
}
