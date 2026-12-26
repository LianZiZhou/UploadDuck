import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { hasherOf } from './checksum.ts'
import type { ChecksumType } from './checksum.ts'

/** Hands out one stream as consecutive pieces of known length, each of which becomes the body of its own request. */
export class Splitter {
  readonly #iterator: AsyncIterator<Uint8Array>
  #rest: Uint8Array | undefined
  /** Why the source could not be read. The request that sends the piece only notices that its body broke off. */
  failure: unknown
  constructor(source: Readable) { this.#iterator = source.iterator({ destroyOnReturn: false }) as AsyncIterator<Uint8Array> }

  async #next(): Promise<Uint8Array | undefined> {
    const rest = this.#rest
    this.#rest = undefined
    if (rest?.length) return rest
    try {
      const next = await this.#iterator.next()
      return next.done ? undefined : next.value
    } catch (e) { throw this.failure = e }
  }

  async *#piece(length: number, onData?: (data: Uint8Array) => void): AsyncGenerator<Uint8Array> {
    for (let left = length; left > 0;) {
      let chunk = await this.#next()
      if (!chunk) throw this.failure = new BackendError('local-io', `The file ended ${left} bytes too early`)
      if (chunk.length > left) { this.#rest = chunk.subarray(left); chunk = chunk.subarray(0, left) }
      left -= chunk.length
      onData?.(chunk)
      yield chunk
    }
  }

  /** Reads the beginning, so that an unreadable source is noticed before anything changes on the server. */
  async open(size: number): Promise<void> {
    do { this.#rest = await this.#next() } while (this.#rest && !this.#rest.length)
    if (!this.#rest && size > 0) throw this.failure = new BackendError('local-io', `The file ended ${size} bytes too early`)
  }

  /** The previous piece must have been consumed completely. */
  take(length: number, onData?: (data: Uint8Array) => void): Readable { return Readable.from(this.#piece(length, onData), { objectMode: false }) }

  async finish(): Promise<void> {
    let chunk: Uint8Array | undefined
    do { chunk = await this.#next() } while (chunk && !chunk.length)
    if (chunk) throw new BackendError('local-io', 'The file grew while it was being uploaded')
  }
}

export interface Spooled { size: number; checksum: string; open(): Readable; dispose(): Promise<void> }

/**
 * Writes a stream to a temporary file. Needed where the request has to announce something that is only known after
 * reading all data: the size, or a checksum required by the data policy.
 */
export async function spool(source: Readable, type: ChecksumType, signal?: AbortSignal): Promise<Spooled> {
  const path = join(tmpdir(), `uploadduck-${randomUUID()}`)
  const opened: Readable[] = []
  const open = () => {
    // Without a reader, for example after a rejected request, nobody else listens and closes the file.
    const stream = createReadStream(path).on('error', () => undefined)
    opened.push(stream)
    return stream
  }
  const dispose = async () => {
    await Promise.all(opened.map(stream => stream.closed || new Promise(resolve => { stream.once('close', resolve).destroy() })))
    await rm(path, { force: true })
  }
  const hasher = hasherOf(type)
  let size = 0
  try {
    await pipeline(source, async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) { hasher.update(chunk); size += chunk.length; yield chunk }
    }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { ...(signal && { signal }) })
  } catch (e) {
    await dispose()
    throw signal?.aborted ? new BackendError('canceled') : toBackendError(e)
  }
  return { size, checksum: hasher.digest(), open, dispose }
}
