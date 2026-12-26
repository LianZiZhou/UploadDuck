import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline as finish, Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { abortable } from '../../core/util/streams.ts'

/**
 * Content of one upload. A one-shot stream can be sent as long as nothing was read from it, which is the normal case after
 * challenges, redirects and stale connections when the server supports `Expect: 100-continue`.
 */
export class UploadBody {
  readonly #source: Readable | (() => Readable)
  readonly #size: number | undefined
  /** Time of the first use. */
  startedAt: number | undefined
  /** A one-shot stream was requested again after it had been sent. */
  exhausted = false
  /** The connection has taken over all of the content. */
  complete = false

  constructor(source: Readable | (() => Readable), size?: number) { this.#source = source; this.#size = size }

  readonly open = (): Readable => {
    const source = typeof this.#source === 'function' ? this.#source() : this.#source
    if (this.startedAt !== undefined && source === this.#source) {
      this.exhausted = true
      return new Readable({ read() { this.destroy(interrupted()) } })
    }
    this.startedAt ??= Date.now()
    this.complete = false
    return exactly(source, this.#size, () => { this.complete = true })
  }
}

/**
 * Passes on a stream that has to consist of `size` bytes. The end is held back until the source has ended, so that a server never
 * gets a complete file, nor bytes of the next request, from a source that has changed.
 */
function exactly(source: Readable, size: number | undefined, done: () => void): Readable {
  let left = size ?? Infinity
  let last: Buffer | undefined
  const out = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      left -= chunk.length
      if (left < 0) return next(changed())
      if (left > 0) return next(null, chunk)
      last = last ? Buffer.concat([last, chunk]) : chunk
      next()
    },
    flush(next) {
      if (size !== undefined && left > 0) return next(changed())
      done()
      next(null, last)
    },
  })
  // Failures reach the reader through `out`.
  finish(source, out, () => {})
  return out
}

export const changed = (): BackendError => new BackendError('local-io', 'The file has changed during the upload')
export const interrupted = (): BackendError => new BackendError('retriable', 'The server interrupted the upload and it has to be started again')

/** Copies a stream to a temporary file, for the rare server that wants to see a hash before the content. */
export async function spool(source: Readable, signal?: AbortSignal): Promise<{ open: () => Readable; size: number; remove: () => Promise<void> }> {
  const path = join(tmpdir(), `uploadduck-${randomUUID()}`)
  const remove = () => rm(path, { force: true })
  try {
    await pipeline(abortable(source, signal), createWriteStream(path, { mode: 0o600 }))
    return { open: () => createReadStream(path), size: (await stat(path)).size, remove }
  } catch (e) {
    await remove()
    throw toBackendError(e)
  }
}

/**
 * Content of a response from byte `skip`, at most `take` bytes. Failures surface as `BackendError`, and the connection is
 * closed when the consumer or the range ends before the response does.
 */
export function responseStream(body: Readable, skip = 0, take = Infinity, signal?: AbortSignal): Readable {
  let ended = false
  const end = () => { if (!ended) { ended = true; out.push(null) } }
  const out = new Readable({
    read() { body.resume() },
    destroy(e, done) { if (!body.readableEnded) body.destroy(); done(e) },
  })
  const fail = (e?: unknown) => {
    if (ended || out.destroyed) return
    out.destroy(signal?.aborted ? new BackendError('canceled') : e === undefined ? new BackendError('connection-lost') : toBackendError(e, { fallback: 'connection-lost' }))
  }
  // It may fail before the consumer starts reading, who then still gets the error.
  out.on('error', () => {})
  body.pause()
  body.on('data', (chunk: Buffer) => {
    if (ended) return
    let data = chunk
    if (skip > 0) { const n = Math.min(skip, data.length); skip -= n; data = data.subarray(n) }
    if (data.length > take) data = data.subarray(0, take)
    take -= data.length
    if (data.length && !out.push(data)) body.pause()
    if (take <= 0) { end(); body.destroy() }
  })
  body.once('end', end)
  body.once('error', fail)
  body.once('close', () => fail())
  return out
}
