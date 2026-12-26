import { open } from 'node:fs/promises'
import { PassThrough, Readable, Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { PathRef, Session, UploadSource } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { localError } from './errors.ts'
import type { FileProgress } from './progress.ts'
import type { Throttle } from './throttle.ts'

const CHUNK = 256 * 1024
const ignore = () => undefined

/** Resolves when a destroyed stream has released its resources, so that its connection can be used again. */
export function closed(stream: Readable, limit = 500): Promise<void> {
  if (stream.closed) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, limit)
    stream.once('close', () => { clearTimeout(timer); resolve() })
  })
}

/** The first `size` bytes of a local file. */
export function localSource(path: string, size: number): UploadSource {
  async function* read(offset: number, length: number) {
    const file = await open(path, 'r').catch(e => { throw localError(e, path) })
    try {
      for (let position = offset, left = length; left > 0;) {
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK, left))
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
        if (!bytesRead) throw new BackendError('local-io', 'The file became shorter while it was uploaded', { path })
        position += bytesRead; left -= bytesRead
        yield buffer.subarray(0, bytesRead)
      }
    } catch (e) { throw localError(e, path) } finally { await file.close() }
  }
  return { size, open: (offset, length) => Readable.from(read(offset, length), { objectMode: false, highWaterMark: CHUNK }) }
}

/** Passes `length` bytes and fails when the stream ends before. */
class Exactly extends Transform {
  #left: number
  readonly #path: string
  constructor(length: number, path: string) { super({ highWaterMark: CHUNK }); this.#left = length; this.#path = path }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const data = chunk.subarray(0, this.#left)
    this.#left -= data.length
    done(null, data.length ? data : undefined)
  }
  override _flush(done: TransformCallback): void {
    done(this.#left > 0 && Number.isFinite(this.#left) ? new BackendError('connection-lost', 'The connection was closed before the file was complete', { path: this.#path }) : null)
  }
}

/**
 * Contents of a file on another server. Real streams instead of generators: a generator that waits for a stalled server
 * cannot be ended from outside.
 */
export class RemoteSource implements UploadSource {
  readonly size: number
  readonly #session: Session
  readonly #file: PathRef
  readonly #signal: AbortSignal
  #streams: Readable[] = []

  constructor(session: Session, file: PathRef, size: number, signal: AbortSignal) { this.#session = session; this.#file = file; this.size = size; this.#signal = signal }

  open(offset: number, length: number): Readable {
    const own = new AbortController(), signal = AbortSignal.any([this.#signal, own.signal])
    const out = new PassThrough({ highWaterMark: CHUNK })
    out.on('error', ignore)
    out.on('close', () => own.abort())
    this.#session.features.read(this.#file, { signal, ...(offset && { offset }), ...(offset + length < this.size && { length }) }).then(stream => {
      this.#streams.push(stream)
      stream.on('error', ignore)
      if (out.destroyed) stream.destroy(); else pipeline(stream, new Exactly(length, this.#file.path), out).catch(ignore)
    }, e => { out.destroy(toBackendError(e)) })
    return out
  }

  /** Before the session is given back. */
  async closed(): Promise<void> { await Promise.all(this.#streams.map(s => closed(s))) }
}

export interface Metered {
  stream: Readable
  /** Starts reading. To be awaited before the target is touched, since the source has to prove that it can be read. */
  ready(): Promise<void>
  /** Ends the stream; nothing is counted afterwards. */
  close(): void
  /** Bytes that were counted. */
  readonly sent: number
}

/** Applies bandwidth limit and progress to what a session reads for an upload. */
export function meter(source: Readable, file: FileProgress, o: { signal: AbortSignal; throttle: () => Throttle; onData?: (data: Uint8Array) => void }): Metered {
  let sent = 0, over = false
  const chunks = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let first: IteratorResult<Buffer> | undefined
  const stream = new Transform({
    highWaterMark: CHUNK,
    async transform(chunk: Buffer, _encoding, done) {
      for (let rest = chunk; rest.length && !over;) {
        const piece = rest.subarray(0, o.throttle().piece)
        rest = rest.subarray(piece.length)
        await o.throttle().take(piece.length)
        if (over) return done()
        o.onData?.(piece)
        sent += piece.length
        file.add(piece.length)
        this.push(piece)
      }
      done()
    },
  })
  const feed = async () => {
    try {
      for (let next = first ?? await chunks.next(); !next.done && !over; next = await chunks.next()) {
        first = undefined
        if (stream.write(next.value)) continue
        await new Promise<void>(resolve => {
          const go = () => { stream.off('drain', go).off('close', go); resolve() }
          stream.on('drain', go).on('close', go)
        })
      }
      stream.end()
    } catch (e) { stream.destroy(toBackendError(e)) }
  }
  const close = () => {
    over = true
    o.signal.removeEventListener('abort', close)
    source.destroy()
    stream.destroy(o.signal.aborted ? new BackendError('canceled') : undefined)
  }
  source.on('error', ignore)
  // The session reports the failure; without a listener a late one would end the process.
  stream.on('error', ignore)
  stream.on('close', () => { source.destroy() })
  o.signal.addEventListener('abort', close, { once: true })
  if (o.signal.aborted) close()
  return { stream, close, ready: async () => { first = await chunks.next(); void feed() }, get sent() { return sent } }
}
