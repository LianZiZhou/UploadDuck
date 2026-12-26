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
 * Largest distance in bytes between the first byte that is not confirmed and the last one that was sent. Servers may carry out
 * requests in any order, so after an interruption there can be gaps in this part of the file, and only there. It does not
 * depend on options or the server, because the upload may have been started with others.
 */
export const WRITE_WINDOW = 4 * 1024 * 1024

/** Writes a stream to an open file. */
export class Upload {
  readonly #client: SftpClient
  readonly #handle: Buffer
  readonly #o: PipelineOptions
  #position: number
  /** Offsets of requests that are not confirmed, in file order. Those that failed stay. */
  readonly #unconfirmed = new Set<number>()
  /** Requests without an answer. */
  #pending = 0
  #failure: BackendError | undefined
  #wake = (): void => {}

  constructor(client: SftpClient, handle: Buffer, options: PipelineOptions) {
    this.#client = client
    this.#handle = handle
    this.#o = options
    this.#position = options.offset
  }

  /** Resolves with the number of bytes when the server has confirmed all of them. Call `settle` when it rejects. */
  async send(source: Readable): Promise<number> {
    const { path, signal, pending, offset: start } = this.#o
    const client = this.#client
    const limit = Math.max(1, pending)
    // Also wakes a source that delivers nothing.
    const fail = (e: unknown) => { this.#failure ??= toBackendError(e); source.destroy(this.#failure); this.#wake() }
    const onAbort = () => fail(new BackendError('canceled'))
    if (signal?.aborted) onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      for await (const chunk of chunked(source, client.writeLength)) {
        const offset = this.#position
        await this.#until(() => this.#pending < limit && offset + chunk.length - this.#firstUnconfirmed <= WRITE_WINDOW)
        this.#pending++
        this.#unconfirmed.add(offset)
        // Not cancelled by the signal: whether the server has carried it out matters even then.
        client.write(this.#handle, offset, chunk, { path }).then(() => { this.#unconfirmed.delete(offset) }, fail).finally(() => { this.#pending--; this.#wake() })
        this.#position += chunk.length
      }
      await this.#until(() => this.#pending === 0)
      return this.#position - start
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * After a failure: waits for the answers to all writes and cuts the file before the first byte that is not confirmed.
   * Never rejects.
   */
  async settle(late: AbortSignal): Promise<void> {
    while (this.#pending) await this.#woken()
    const end = this.#firstUnconfirmed
    // Without a connection nobody can cut the file, and `late` somebody may have continued it. They know `WRITE_WINDOW`.
    if (this.#client.failure || late.aborted || end === this.#position) return
    // Not before all answers are there: servers that work in parallel would extend the file again behind the cut.
    await this.#client.fsetstat(this.#handle, { size: end }).catch(() => {})
  }

  get #firstUnconfirmed(): number {
    const [first = this.#position] = this.#unconfirmed
    return first
  }
  #woken(): Promise<void> { return new Promise(resolve => { this.#wake = resolve }) }
  async #until(condition: () => boolean): Promise<void> {
    while (!this.#failure && !condition()) await this.#woken()
    if (this.#failure) throw this.#failure
  }
}
