import { Readable } from 'node:stream'
import type { PathRef, ReadOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { createHasher } from '../../core/util/checksum.ts'
import { emptyStream } from '../../core/util/streams.ts'
import { locateObject, objectUrl, withSignal } from './api.ts'
import type { StorageApi } from './api.ts'
import { toBase64 } from './items.ts'
import { getObject } from './list.ts'

export async function read(api: StorageApi, file: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
  const target = locateObject(file)
  if (length === 0) return emptyStream()
  const range = rangeHeader(offset, length)
  const response = await api.request({
    url: `/download${objectUrl(target)}`, query: { alt: 'media', generation: file.versionId }, buckets: [target.bucket], ...withSignal(signal),
    // Otherwise the server unpacks files stored with `Content-Encoding: gzip`, and ignores the range.
    headers: { range, 'accept-encoding': 'gzip' }, allow: [416],
  })
  if (response.status === 416) {
    await response.discard()
    const size = Number((await getObject(api, target.bucket, target.key, file.versionId, signal)).size)
    if (offset <= size) return emptyStream()
    throw new BackendError('invalid-argument', `The file has only ${size} bytes`, { path: file.path, status: 416 })
  }
  if (range && response.status !== 206) {
    response.body.destroy()
    throw new BackendError('interoperability', 'The server ignored the requested range', { path: file.path })
  }
  // Files that are compressed twice lose the outer layer on the way, whatever the request accepts.
  const unpacked = response.header('x-goog-stored-content-encoding') === 'gzip' && response.header('content-encoding') !== 'gzip'
  const expected = range || unpacked ? undefined : /crc32c=([A-Za-z0-9+/=]+)/.exec(response.header('x-goog-hash') ?? '')?.[1]
  const { body } = response
  const content = async function* () {
    const hasher = expected ? createHasher('crc32c') : undefined
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) { hasher?.update(chunk); yield chunk }
    } catch (e) {
      throw signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost', path: file.path })
    }
    if (hasher && toBase64(hasher.digest()) !== expected) throw new BackendError('checksum-mismatch', 'The file was damaged during the download', { path: file.path })
  }
  // A stream that is closed before its first read never starts the generator, which then cannot release the connection.
  return Readable.from(content(), { objectMode: false }).once('close', () => body.destroy())
}
