import { Transform } from 'node:stream'
import type { Readable, TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BackendError } from '../errors.ts'
import { truncated } from './content.ts'
import type { ContentCipher, FileKey } from './content.ts'
import { withClearPath } from './vault.ts'

/** Collects incoming buffers and hands them out in blocks of a requested size. */
class ByteQueue {
  #parts: Buffer[] = []
  size = 0
  push(data: Buffer): void { if (data.length) { this.#parts.push(data); this.size += data.length } }
  /** Removes exactly `n` bytes; `n` must not exceed `size`. */
  take(n: number): Buffer {
    this.size -= n
    const head = this.#parts[0]
    if (head && head.length > n) { this.#parts[0] = head.subarray(n); return head.subarray(0, n) }
    const out: Buffer[] = []
    for (let left = n; left > 0;) {
      const part = this.#parts[0]!
      if (part.length <= left) { out.push(part); this.#parts.shift() } else { out.push(part.subarray(0, left)); this.#parts[0] = part.subarray(left) }
      left -= Math.min(left, part.length)
    }
    return out.length === 1 ? out[0]! : Buffer.concat(out, n)
  }
}

export interface EncryptOptions {
  file: FileKey
  /** Written in front of the chunks; absent when continuing a file. */
  header?: Buffer
  /** Index of the first chunk. */
  first?: number
  /** Clear-text bytes the source has to yield. */
  size?: number
  /** False for all parts of a multipart upload but the last. */
  last?: boolean
}

/** `clear` counts the bytes received so far. */
class EncryptStream extends Transform {
  clear = 0
  readonly #cipher: ContentCipher
  readonly #options: EncryptOptions
  readonly #queue = new ByteQueue()
  #index: number
  constructor(cipher: ContentCipher, options: EncryptOptions) {
    super()
    this.#cipher = cipher
    this.#options = options
    this.#index = options.first ?? 0
    if (options.header) this.push(options.header)
  }
  #seal(size: number): void { this.push(this.#cipher.sealChunk(this.#options.file, this.#index++, this.#queue.take(size))) }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    try {
      this.clear += chunk.length
      this.#queue.push(chunk)
      while (this.#queue.size >= this.#cipher.chunkSize) this.#seal(this.#cipher.chunkSize)
      done()
    } catch (e) { done(e as Error) }
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void { this.#options.file.key.fill(0); done(error) }
  override _flush(done: TransformCallback): void {
    try {
      const { size } = this.#options
      if (size !== undefined && this.clear !== size) throw new BackendError('interoperability', `Expected ${size} bytes but the source had ${this.clear}`)
      if (this.#queue.size || (this.#cipher.terminated && this.#options.last !== false)) this.#seal(this.#queue.size)
      done()
    } catch (e) { done(e as Error) }
  }
}

export interface DecryptOptions {
  /** Key of the file; when absent the stream starts with the header. */
  file?: FileKey
  /** Index of the first chunk. */
  first?: number
  /** Clear-text bytes to drop from the first chunk. */
  skip?: number
  /** Clear-text bytes to deliver; undefined reads to the end of the file. */
  length?: number
  /** Clear-text path for error messages. */
  path: string
}

class DecryptStream extends Transform {
  readonly #cipher: ContentCipher
  readonly #options: DecryptOptions
  readonly #queue = new ByteQueue()
  #file: FileKey | undefined
  #index: number
  #skip: number
  #left: number
  constructor(cipher: ContentCipher, options: DecryptOptions) {
    super()
    this.#cipher = cipher
    this.#options = options
    this.#file = options.file
    this.#index = options.first ?? 0
    this.#skip = options.skip ?? 0
    this.#left = options.length ?? Infinity
  }
  #open(size: number): void {
    let clear = this.#cipher.openChunk(this.#file!, this.#index++, this.#queue.take(size))
    if (this.#skip) { const n = Math.min(this.#skip, clear.length); this.#skip -= n; clear = clear.subarray(n) }
    if (clear.length > this.#left) clear = clear.subarray(0, this.#left)
    this.#left -= clear.length
    if (clear.length) this.push(clear)
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const { headerSize, chunkSize, overhead } = this.#cipher
    try {
      this.#queue.push(chunk)
      if (!this.#file && this.#queue.size >= headerSize) this.#file = this.#cipher.openHeader(this.#queue.take(headerSize), 'file')
      while (this.#file && this.#queue.size >= chunkSize + overhead) this.#open(chunkSize + overhead)
      done()
    } catch (e) { done(e as Error) }
  }
  override _flush(done: TransformCallback): void {
    try {
      if (!this.#file) throw truncated()
      if (this.#queue.size) this.#open(this.#queue.size)
      else if (this.#cipher.terminated && this.#options.length === undefined) throw truncated()
      done()
    } catch (e) { done(e as Error) }
  }
  /** Errors of the server name the encrypted file. */
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void { this.#file?.key.fill(0); done(error && withClearPath(error, this.#options.path)) }
}

/** Destroying either side destroys the other one, so that no socket stays open. */
function connect<T extends Transform>(source: Readable, target: T, signal?: AbortSignal): T {
  pipeline(source, target, signal ? { signal } : {}).catch(() => { /* surfaced by `target` */ })
  return target
}
export function encryptStream(source: Readable, cipher: ContentCipher, options: EncryptOptions, signal?: AbortSignal): Readable & { clear: number } {
  return connect(source, new EncryptStream(cipher, options), signal)
}
export function decryptStream(source: Readable, cipher: ContentCipher, options: DecryptOptions, signal?: AbortSignal): Readable {
  return connect(source, new DecryptStream(cipher, options), signal)
}
