import { Readable } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { chunked } from '../../core/util/streams.ts'
import type { SftpClient } from './sftp.ts'

/** Requests are pipelined, so that the speed does not depend on the round-trip time. */
export interface PipelineOptions {
  path: string
  offset: number
  /** Upper bound of unanswered requests. */
  pending: number
  signal?: AbortSignal
}

export interface ReadPipelineOptions extends PipelineOptions {
  /** Bytes to read, default everything. */
  length?: number
  /** Size of the file, when known. */
  size: Promise<number | undefined>
}

/** More data than this on the way exceeds the window of the SSH channel. */
const MAX_BYTES = 4 * 1024 * 1024
const FIRST_REQUESTS = 4

interface Block { data: Buffer; end: boolean }

/** Reads an open file. The handle is closed with the stream. */
export class SftpReadStream extends Readable {
  readonly #client: SftpClient
  readonly #handle: Buffer
  readonly #o: ReadPipelineOptions
  readonly #end: number
  readonly #blockLength: number
  readonly #onAbort = (): void => { this.destroy(new BackendError('canceled')) }
  /** Requested blocks in file order. */
  readonly #blocks: Promise<Block>[] = []
  #position: number
  /** Grows with the transfer: small files should not cause many useless requests. */
  #limit = FIRST_REQUESTS
  #wanted = false
  #running = false

  constructor(client: SftpClient, handle: Buffer, options: ReadPipelineOptions) {
    super({ highWaterMark: client.readLength })
    this.#client = client
    this.#handle = handle
    this.#o = options
    this.#position = options.offset
    this.#end = options.offset + (options.length ?? Infinity)
    this.#blockLength = client.readLength
    options.signal?.addEventListener('abort', this.#onAbort, { once: true })
    if (options.signal?.aborted) this.#onAbort()
  }

  override _read(): void {
    this.#wanted = true
    if (!this.#running) void this.#run()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#o.signal?.removeEventListener('abort', this.#onAbort)
    this.#client.close(this.#handle).catch(() => {})
    callback(error)
  }

  async #run(): Promise<void> {
    this.#running = true
    try {
      while (this.#wanted && !this.destroyed) {
        this.#request()
        const block = this.#blocks.shift()
        const { data, end } = block ? await block : { data: undefined, end: true }
        if (this.destroyed) return
        // `push` may call `_read` at once.
        this.#wanted = false
        if (data?.length) this.#wanted = this.push(data) || this.#wanted
        if (end) { this.push(null); return }
        this.#limit = Math.max(1, Math.min(this.#limit * 2, this.#o.pending, Math.ceil(MAX_BYTES / this.#blockLength)))
      }
    } catch (e) {
      this.destroy(toBackendError(e))
    } finally {
      this.#running = false
    }
  }

  #request(): void {
    while (this.#blocks.length < this.#limit && this.#position < this.#end) {
      const length = Math.min(this.#blockLength, this.#end - this.#position)
      const block = this.#readBlock(this.#position, length)
      block.catch(() => {}) // reported when its turn comes
      this.#blocks.push(block)
      this.#position += length
    }
  }

  /** Servers may return less than requested, which does not mean the end of the file. */
  async #readBlock(offset: number, length: number): Promise<Block> {
    const parts: Buffer[] = []
    let size = 0
    while (size < length) {
      const data = await this.#client.read(this.#handle, offset + size, length - size, { path: this.#o.path })
      if (!data?.length) return { data: Buffer.concat(parts), end: true }
      parts.push(data)
      size += data.length
      // Saves the request that would only report the end of the file.
      if (size < length && offset + size === await this.#o.size) return { data: Buffer.concat(parts), end: true }
    }
    return { data: parts.length === 1 ? parts[0]! : Buffer.concat(parts), end: false }
  }
}

/**
 * Writes a stream to an open file and resolves with the number of bytes when the server has confirmed all of them. After a
 * failure the file is cut before the first byte that is not confirmed: it may be continued later, and must not contain gaps.
 */
export async function writeAll(client: SftpClient, handle: Buffer, source: Readable, options: PipelineOptions): Promise<number> {
  const { path, signal } = options
  const limit = Math.max(1, Math.min(options.pending, Math.ceil(MAX_BYTES / client.writeLength)))
  let position = options.offset
  /** Offsets of requests that are not confirmed, in file order. Those that failed stay. */
  const unconfirmed = new Set<number>()
  let pending = 0
  let failure: unknown
  let wake: (() => void) | undefined
  const until = async (count: number) => {
    while (pending > count && !failure) await new Promise<void>(resolve => { wake = resolve })
    if (failure) throw failure
  }
  // A source that delivers nothing would keep the loop waiting.
  const onAbort = () => { source.destroy(new BackendError('canceled')) }
  if (signal?.aborted) onAbort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for await (const chunk of chunked(source, client.writeLength)) {
      await until(limit - 1)
      const offset = position
      pending++
      unconfirmed.add(offset)
      client.write(handle, offset, chunk, { path, ...(signal && { signal }) }).then(() => { unconfirmed.delete(offset) }, e => { failure ??= e; source.destroy(e as Error) }).finally(() => { pending--; wake?.() })
      position += chunk.length
    }
    await until(0)
  } catch (e) {
    // The server processes this after the writes that are still on the way.
    const [end = position] = unconfirmed
    client.fsetstat(handle, { size: end }).catch(() => {})
    throw e
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  return position - options.offset
}
