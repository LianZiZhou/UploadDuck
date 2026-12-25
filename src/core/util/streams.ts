import { createHash } from 'node:crypto'
import { PassThrough, Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { TransformCallback } from 'node:stream'
import { BackendError } from '../errors.ts'

/** Collects a stream; use only for small protocol messages. */
export async function readAll(stream: AsyncIterable<Uint8Array | string>, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    size += b.length
    if (size > limit) throw new BackendError('interoperability', `Response exceeds ${limit} bytes`)
    chunks.push(b)
  }
  return Buffer.concat(chunks, size)
}

export function emptyStream(): Readable { return Readable.from([], { objectMode: false }) }
export function bufferStream(data: Uint8Array | string): Readable {
  return Readable.from([typeof data === 'string' ? Buffer.from(data) : data], { objectMode: false })
}

/** Consumes and discards. */
export async function drain(stream: Readable): Promise<void> {
  for await (const _ of stream) { /* discard */ }
}

/** Passes data through and reports byte counts. */
export class CountingStream extends Transform {
  bytes = 0
  readonly #onBytes: ((n: number, total: number) => void) | undefined
  constructor(onBytes?: (n: number, total: number) => void) { super(); this.#onBytes = onBytes }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length
    this.#onBytes?.(chunk.length, this.bytes)
    cb(null, chunk)
  }
}

/** Skips `offset` bytes and then passes at most `length` bytes. */
export class SliceStream extends Transform {
  #skip: number
  #left: number
  constructor(offset: number, length = Infinity) { super(); this.#skip = offset; this.#left = length }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let c = chunk
    if (this.#skip > 0) { const n = Math.min(this.#skip, c.length); this.#skip -= n; c = c.subarray(n) }
    if (c.length > this.#left) c = c.subarray(0, this.#left)
    this.#left -= c.length
    cb(null, c.length ? c : undefined)
  }
}

/** Splits a byte stream into fixed-size buffers; the last one may be shorter. */
export async function* chunked(source: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<Buffer> {
  let parts: Uint8Array[] = []
  let length = 0
  for await (let chunk of source) {
    while (length + chunk.length >= size) {
      const take = size - length
      parts.push(chunk.subarray(0, take))
      yield Buffer.concat(parts, size)
      chunk = chunk.subarray(take)
      parts = []; length = 0
    }
    if (chunk.length) { parts.push(chunk); length += chunk.length }
  }
  if (length) yield Buffer.concat(parts, length)
}

export async function hashStream(source: Readable, algorithm: 'md5' | 'sha1' | 'sha256' | 'sha384' | 'sha512'): Promise<string> {
  const hash = createHash(algorithm)
  await pipeline(source, hash)
  return hash.digest('hex')
}

/** A PassThrough that is destroyed with `canceled` when the signal aborts. */
export function abortable(stream: Readable, signal?: AbortSignal): Readable {
  if (!signal) return stream
  const out = new PassThrough()
  pipeline(stream, out, { signal }).catch(() => { /* surfaced by `out` */ })
  return out
}
