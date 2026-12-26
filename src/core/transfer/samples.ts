import type { Readable } from 'node:stream'
import type { PathRef, Session, UploadSource } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { closed } from './streams.ts'

export const SAMPLE = 64 * 1024
/** Vaults can read an incomplete file back only up to the last complete chunk of this size. */
const CHUNK = 32 * 1024

/** Ends streams that nobody reads to the end. */
async function end(...streams: Readable[]): Promise<void> { for (const s of streams) s.destroy(); await Promise.all(streams.map(s => closed(s))) }

/** Compares a file on the server with other data. Repeated attempts do not read the same sample again. */
export class Samples {
  readonly #file: PathRef
  readonly #source: Pick<UploadSource, 'open'>
  readonly #signal: AbortSignal
  readonly #known = new Map<string, boolean | undefined>()

  constructor(file: PathRef, source: Pick<UploadSource, 'open'>, signal: AbortSignal) { this.#file = file; this.#source = source; this.#signal = signal }

  /**
   * Whether all bytes from `from` to `to` are the same. Undefined when the server cannot read them. With `gaps` places that
   * an interrupted upload has left out do not count: they read as zeros, or cannot be decrypted.
   */
  async same(session: Session, from: number, to: number, gaps = false): Promise<boolean | undefined> {
    const signal = this.#signal, length = to - from
    let theirs: Readable
    try { theirs = await session.features.read(this.#file, { offset: from, length, unverified: true, signal }) } catch (e) { return this.#unreadable(e, gaps) }
    const ours = this.#source.open(from, length), blocks = ours[Symbol.asyncIterator]() as AsyncIterator<Buffer>
    const abort = () => { theirs.destroy(new BackendError('canceled')); ours.destroy() }
    for (const s of [theirs, ours]) s.on('error', () => undefined)
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
    let left = length, own: Buffer = Buffer.alloc(0), broken: { error: unknown } | undefined
    try {
      for await (const chunk of theirs as AsyncIterable<Buffer>) {
        for (let data = chunk.subarray(0, left); data.length;) {
          if (!own.length) {
            const next = await blocks.next().catch((error: unknown) => { broken = { error }; throw error })
            if (next.done) return false
            own = next.value
            continue
          }
          const n = Math.min(own.length, data.length)
          if (!own.subarray(0, n).equals(data.subarray(0, n)) && !(gaps && data.subarray(0, n).every((byte, i) => byte === 0 || byte === own[i]))) return false
          own = own.subarray(n); data = data.subarray(n); left -= n
        }
        if (!left) return true
      }
      return !left
    } catch (e) {
      if (broken) throw broken.error
      return this.#unreadable(e, gaps)
    } finally { signal.removeEventListener('abort', abort); await end(theirs, ours) }
  }

  #unreadable(e: unknown, gaps: boolean): true | undefined {
    const error = toBackendError(e)
    if (this.#signal.aborted || error.retriable) throw error
    return gaps && error.code === 'vault-failure' ? true : undefined
  }

  /** Whether the part from `start` to `end` ends with the same bytes. */
  async sameEnd(session: Session, start: number, end: number): Promise<boolean | undefined> {
    const from = Math.max(start, end - SAMPLE), key = `${from} ${end}`
    if (!this.#known.has(key)) this.#known.set(key, await this.same(session, from, end))
    return this.#known.get(key)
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

  /** The file has been written to since. Its start is not compared again, because some FTP servers take long to stop reading. */
  forgetEnds(): void { for (const key of this.#known.keys()) if (!key.startsWith('0 ')) this.#known.delete(key) }
}
