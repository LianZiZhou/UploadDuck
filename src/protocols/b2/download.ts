import { PassThrough } from 'node:stream'
import type { Readable } from 'node:stream'
import type { PathRef, ReadOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { emptyStream } from '../../core/util/streams.ts'
import type { B2Client } from './client.ts'
import { encodeB2, hasDotSegment } from './encoding.ts'
import { locate } from './files.ts'
import type { Files } from './files.ts'

export function urlByName(client: B2Client, bucket: string, key: string): string {
  return `${client.authorization.downloadUrl}/file/${encodeB2(bucket)}/${encodeB2(key)}`
}

export function urlById(client: B2Client, fileId: string): string {
  const { downloadUrl, version } = client.authorization
  return `${downloadUrl}/b2api/${version}/b2_download_file_by_id?fileId=${encodeB2(fileId)}`
}

export async function read(client: B2Client, files: Files, ref: PathRef, options: ReadOptions = {}): Promise<Readable> {
  const { offset = 0, length, signal } = options
  throwIfAborted(signal)
  const { bucket, key } = locate(ref)
  if (length === 0) return emptyStream()
  const id = ref.versionId ?? (hasDotSegment(key) ? (await files.find(ref, signal)).file.fileId : undefined)
  const range = rangeHeader(offset, length)
  const response = await client.request({
    url: id === undefined ? urlByName(client, bucket, key) : urlById(client, id),
    ...(range && { headers: { range } }), allow: [416], ...(signal && { signal }),
  })
  if (response.status === 416) {
    await response.discard()
    return emptyStream()
  }
  // B2 ignores ranges that lie outside of the file and sends all of it.
  const size = Number(response.header('content-length'))
  if (response.status === 200 && (offset > 0 || (length !== undefined && !(size <= length)))) {
    response.body.destroy()
    if (offset >= size) return emptyStream()
    throw new BackendError('interoperability', 'Server ignored the requested range', { path: ref.path })
  }
  return content(response.body, signal)
}

/** Reports failures while reading as BackendError and closes the connection when the reader stops early. */
function content(body: Readable, signal?: AbortSignal): Readable {
  const out = new PassThrough()
  body.once('error', e => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })))
  out.once('close', () => body.destroy())
  return body.pipe(out)
}
