import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'

/** Passes data through, counts it and fails at the end when size or MD5 are not the expected ones. */
export class VerifyingStream extends Transform {
  bytes = 0
  md5 = ''
  readonly #hash = createHash('md5')
  readonly #expected: { size?: number; md5?: string }
  constructor(expected: { size?: number; md5?: string } = {}) { super(); this.#expected = expected }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bytes += chunk.length
    if (this.#expected.size !== undefined && this.bytes > this.#expected.size) return callback(this.#sizeError())
    this.#hash.update(chunk)
    callback(null, chunk)
  }
  override _flush(callback: TransformCallback): void {
    const { size, md5 } = this.#expected
    this.md5 = this.#hash.digest('hex')
    if (size !== undefined && this.bytes !== size) callback(this.#sizeError())
    else if (md5 !== undefined && this.md5 !== md5) callback(new BackendError('checksum-mismatch', `Content has the MD5 checksum ${this.md5} instead of ${md5}`))
    else callback()
  }
  #sizeError(): BackendError { return new BackendError('interoperability', `Expected ${this.#expected.size} bytes, got ${this.bytes}`) }
}

/** Connects `source` to `target` so that failures travel in both directions, as BackendError towards the reader. */
export function connect<T extends Transform>(source: Readable, target: T, signal?: AbortSignal): T {
  // An aborted request surfaces as a reset connection.
  const failure = (e: unknown) => signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })
  const fail = () => { if (!source.readableEnded && !target.destroyed) target.destroy(failure(source.errored ?? new BackendError('connection-lost'))) }
  if (source.destroyed) process.nextTick(fail)
  source.once('error', e => target.destroy(failure(e)))
  source.once('close', fail)
  target.once('close', () => { if (!source.destroyed) source.destroy() })
  source.pipe(target)
  return target
}

/** Request body that can be sent again as long as nobody has read it, e.g. when an expired token is reported before the upload starts. */
export function unreadBody(source: Readable): () => Readable {
  let used = false
  return () => {
    if (used) return new Readable({ read() { this.destroy(new BackendError('expired-token', 'The session expired during the upload')) } })
    used = true
    return source
  }
}

/** Cuts a stream into consecutive pieces while holding no more than one chunk. */
export class Splitter {
  readonly #chunks: AsyncIterator<Buffer>
  #rest: Buffer = Buffer.alloc(0)
  constructor(source: Readable) { this.#chunks = source[Symbol.asyncIterator]() as AsyncIterator<Buffer> }

  /** Whether there is data left. */
  async more(): Promise<boolean> {
    while (!this.#rest.length) {
      const { done, value } = await this.#chunks.next()
      if (done) return false
      this.#rest = value
    }
    return true
  }
  /** Reads up to `size` bytes into memory. */
  async peek(size: number): Promise<Buffer> {
    const parts: Buffer[] = []
    let length = 0
    while (length < size && await this.more()) { parts.push(this.#rest); length += this.#rest.length; this.#rest = Buffer.alloc(0) }
    return this.#rest = Buffer.concat(parts, length)
  }
  take(size: number): Readable { return Readable.from(this.#take(size), { objectMode: false }) }
  async *#take(left: number): AsyncGenerator<Buffer> {
    while (left > 0 && await this.more()) {
      const chunk = this.#rest.subarray(0, left)
      this.#rest = this.#rest.subarray(chunk.length)
      left -= chunk.length
      yield chunk
    }
  }
}
