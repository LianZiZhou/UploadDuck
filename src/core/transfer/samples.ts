import type { Readable } from 'node:stream'
import type { PathRef, Session, UploadSource } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { closed } from './streams.ts'

const SAMPLE = 64 * 1024
/** Vaults can read an incomplete file back only up to the last complete chunk of this size. */
const CHUNK = 32 * 1024

/** Reads at most `length` bytes, whatever the server sends. */
async function take(stream: Readable, length: number, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = []
  let left = length
  const abort = () => { stream.destroy(new BackendError('canceled')) }
  stream.on('error', () => undefined)
  if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk.subarray(0, left))
      left -= chunk.length
      if (left <= 0) break
    }
  } finally { signal.removeEventListener('abort', abort); stream.destroy(); await closed(stream) }
  return Buffer.concat(chunks)
}

/** Compares samples of a file on the server with other data. Repeated attempts do not read the same sample again. */
export class Samples {
  readonly #file: PathRef
  readonly #source: Pick<UploadSource, 'open'>
  readonly #signal: AbortSignal
  readonly #known = new Map<string, boolean | undefined>()

  constructor(file: PathRef, source: Pick<UploadSource, 'open'>, signal: AbortSignal) { this.#file = file; this.#source = source; this.#signal = signal }

  /** Whether the part from `start` to `end` ends with the same bytes. Undefined when the server cannot read it. */
  async sameEnd(session: Session, start: number, end: number): Promise<boolean | undefined> {
    const from = Math.max(start, end - SAMPLE), length = end - from, key = `${from} ${end}`, signal = this.#signal
    if (this.#known.has(key)) return this.#known.get(key)
    let theirs: Buffer | undefined
    try { theirs = await take(await session.features.read(this.#file, { offset: from, length, unverified: true, signal }), length, signal) } catch (e) {
      const error = toBackendError(e)
      if (signal.aborted || error.retriable) throw error
    }
    const same = theirs?.equals(await take(this.#source.open(from, length), length, signal))
    this.#known.set(key, same)
    return same
  }

  /**
   * How many of the first `length` bytes are the same, as far as samples from the start and the end can tell. 0 when they
   * differ or cannot be compared: size and date alone never prove that a file may be continued.
   */
  async beginning(session: Session, length: number): Promise<number> {
    if (!length || !await this.sameEnd(session, 0, Math.min(SAMPLE, length))) return 0
    for (const end of new Set([length, length - length % CHUNK])) {
      if (end <= SAMPLE) return end
      const same = await this.sameEnd(session, SAMPLE, end)
      if (same !== undefined) return same ? end : 0
    }
    return 0
  }
}
