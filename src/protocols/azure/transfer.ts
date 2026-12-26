import { createHash } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import type { ReadOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { createHasher } from '../../core/util/checksum.ts'
import { abortable, emptyStream } from '../../core/util/streams.ts'
import { LONG_TIMEOUT, revisionQuery } from './client.ts'
import type { AzureClient, AzureRequest, BlobName } from './client.ts'
import { crc64, headerValue, IntegrityStream, sameChecksum } from './integrity.ts'
import { FOLDER_MARKER, md5Hex } from './properties.ts'

const MIB = 1024 * 1024
/** Largest range for which the service calculates a checksum. */
const CHECKED_RANGE = 4 * MIB
/** From this size on it pays to wait for the permission to send the body. */
const EXPECT_CONTINUE = MIB

export async function readBlob(client: AzureClient, name: BlobName, o: ReadOptions = {}): Promise<Readable> {
  const { offset = 0, length, signal } = o
  if (length === 0) return emptyStream()
  const range = rangeHeader(offset, length)
  const checked = length !== undefined && length <= CHECKED_RANGE
  const response = await client.open({
    container: name.container, key: name.key, query: revisionQuery(name), allow: [416], ...(signal && { signal }),
    headers: { 'x-ms-range': range, 'x-ms-range-get-content-md5': checked ? 'true' : undefined },
  })
  if (response.status === 416) {
    await response.discard()
    const size = Number((await client.head(name, signal)).header('content-length'))
    if (offset <= size) return emptyStream()
    throw new BackendError('invalid-argument', `The file has only ${size} bytes`, { path: `/${name.container}/${name.key}`, status: 416 })
  }
  const { body } = response
  if (range && response.status !== 206) {
    body.destroy()
    throw new BackendError('interoperability', 'The server ignored the requested range', { path: `/${name.container}/${name.key}` })
  }
  const checksum = checked ? response.header('content-md5') : undefined
  const out = checksum === undefined ? new PassThrough() : new IntegrityStream(checksum)
  const fail = (e: unknown) => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' }))
  body.once('error', fail)
  body.once('close', () => { if (!body.readableEnded) fail(new BackendError('connection-lost', 'The connection was closed during the download')) })
  out.once('close', () => body.destroy())
  return body.pipe(out)
}

/** Part of an upload whose size is known in advance, with a checksum that is complete once it was read. */
export interface Piece { size: number; stream: Readable; crc64(): string }

/** Cuts a stream into consecutive pieces without buffering more than one chunk, or into buffers. */
export class Splitter {
  readonly #chunks: AsyncIterator<Uint8Array>
  readonly #md5 = createHash('md5')
  #rest: Uint8Array | undefined

  constructor(source: Readable, signal?: AbortSignal) {
    // Failures are seen by whoever reads, but the source may fail while the server is asked something else.
    source.on('error', () => undefined)
    this.#chunks = abortable(source, signal)[Symbol.asyncIterator]()
  }

  /** MD5 (hex) of everything that was read. Call once, at the end. */
  md5(): string { return this.#md5.digest('hex') }

  /** Next `size` bytes of a longer stream. */
  piece(size: number): Piece { return this.#piece(size, false) }
  /** Next `size` bytes, which have to be the rest of the stream. The final chunk is withheld until this is certain. */
  last(size: number): Piece { return this.#piece(size, true) }

  /** At most `size` bytes; fewer only at the end of the stream. */
  async buffer(size: number): Promise<Buffer> {
    const chunks: Uint8Array[] = []
    let length = 0
    while (length < size) {
      const chunk = await this.#take(size - length)
      if (!chunk) break
      chunks.push(chunk)
      length += chunk.length
    }
    return Buffer.concat(chunks, length)
  }

  /** Rejects when the stream has more data. */
  async end(): Promise<void> {
    if (await this.#peek()) throw new BackendError('invalid-argument', 'The source has more data than announced')
  }

  #piece(size: number, last: boolean): Piece {
    const hasher = createHasher('crc64nvme')
    const self = this
    const read = async function* () {
      for (let left = size; left > 0;) {
        const chunk = await self.#take(left)
        if (!chunk) throw new BackendError('invalid-argument', `The source ended ${left} bytes too early`)
        left -= chunk.length
        hasher.update(chunk)
        if (left === 0 && last) await self.end()
        yield chunk
      }
    }
    return { size, stream: Readable.from(read(), { objectMode: false }), crc64: () => headerValue(hasher.digest()) }
  }

  async #peek(): Promise<Uint8Array | undefined> {
    while (!this.#rest?.length) {
      const next = await this.#chunks.next()
      if (next.done) return undefined
      this.#rest = next.value
    }
    return this.#rest
  }

  async #take(size: number): Promise<Uint8Array | undefined> {
    const chunk = await this.#peek()
    if (!chunk) return undefined
    const taken = chunk.subarray(0, size)
    this.#rest = chunk.subarray(taken.length)
    this.#md5.update(taken)
    return taken
  }
}

/** Streams a piece and compares its checksum with the one the service calculated. */
export async function sendPiece(client: AzureClient, request: AzureRequest, piece: Piece): Promise<HttpResponse> {
  let broken: Error | undefined
  piece.stream.once('error', e => { broken = e })
  try {
    const response = await client.send({ ...request, body: piece.stream, contentLength: piece.size, expectContinue: piece.size >= EXPECT_CONTINUE, timeout: LONG_TIMEOUT })
    const received = response.header('x-ms-content-crc64')
    if (received !== undefined && !sameChecksum(received, piece.crc64())) throw new BackendError('checksum-mismatch', 'The data was damaged during the upload')
    return response
  } catch (e) {
    // When reading the source fails, the client only notices that the connection broke.
    throw broken && !request.signal?.aborted ? toBackendError(broken) : e
  } finally { piece.stream.destroy() }
}

/** Sends data that is held in memory; the service verifies it, and failed requests are repeated. */
export function sendBuffer(client: AzureClient, request: AzureRequest, data: Uint8Array): Promise<HttpResponse> {
  return client.send({ ...request, body: data, headers: { ...request.headers, 'x-ms-content-crc64': crc64(data) }, timeout: LONG_TIMEOUT })
}

/**
 * Describes the stored file from the request headers and the answer. `md5` (Base64) is what the server calculated for the
 * whole content; the header of the same name must not be used in general, because it describes the body of the request, which
 * can be a list of blocks.
 */
export function uploadResult(path: string, response: HttpResponse, headers: Record<string, string>, size: number, calculated?: string): WriteResult {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const metadata = Object.fromEntries(Object.entries(headers).filter(([k]) => /^x-ms-meta-/i.test(k) && k.toLowerCase() !== `x-ms-meta-${FOLDER_MARKER}`).map(([k, v]) => [k.slice(10), v]))
  const versionId = response.header('x-ms-version-id'), etag = response.header('etag')?.replace(/^"|"$/g, '')
  const md5 = calculated ?? lower['x-ms-blob-content-md5']
  const modified = Date.parse(metadata.mtime ?? response.header('last-modified') ?? ''), type = lower['x-ms-blob-content-type'], tier = lower['x-ms-access-tier']
  return {
    ref: { path, type: 'file', ...(versionId !== undefined && { versionId }) },
    attributes: {
      size, ...(Number.isFinite(modified) && { modified }), ...(etag && { etag }), ...(md5 && { checksum: { algorithm: 'md5', hash: md5Hex(md5) } }),
      ...(type && { contentType: type }), ...(tier && { storageClass: tier }), ...(Object.keys(metadata).length > 0 && { metadata }),
    },
  }
}
