import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { CountingStream } from '../../core/util/streams.ts'
import type { Transfer } from './connection.ts'
import { isPositive } from './reply.ts'
import { createWatchdog } from './watchdog.ts'

export interface DownloadOptions {
  /** Bytes to drop at the beginning, for servers that cannot restart. */
  skip: number
  length: number
  timeout: number
  signal?: AbortSignal | undefined
  /** Called once, when the connection is ready for the next operation. */
  release(): void
}

/** Contents of a file. The stream ends only after the server confirmed the transfer, and stops the transfer when it is destroyed. */
export function downloadStream(transfer: Transfer, o: DownloadOptions): Readable {
  const { socket } = transfer
  let { skip, length: left } = o
  let settled = false
  const watchdog = createWatchdog(o.timeout, e => fail(e))
  const onAbort = () => stream.destroy(new BackendError('canceled'))
  const settle = () => {
    settled = true
    watchdog.stop()
    socket.off('data', onData)
  }
  const fail = (cause: unknown) => {
    if (settled) return
    settle()
    void transfer.fail(cause).then(e => { o.release(); stream.destroy(e) })
  }
  const onData = (data: Buffer) => {
    watchdog.start()
    let chunk = data
    if (skip > 0) { const n = Math.min(skip, chunk.length); skip -= n; chunk = chunk.subarray(n) }
    if (chunk.length > left) chunk = chunk.subarray(0, left)
    left -= chunk.length
    if (chunk.length && !stream.push(chunk)) { socket.pause(); watchdog.stop() }
    if (left > 0) return
    // The rest is not wanted. The reader does not have to wait until the server has noticed.
    settle()
    stream.push(null)
    void transfer.fail(undefined).then(o.release)
  }
  const stream = new Readable({
    highWaterMark: 256 * 1024,
    read() {
      if (settled) return
      watchdog.start()
      socket.resume()
    },
    destroy(error, callback) {
      o.signal?.removeEventListener('abort', onAbort)
      if (!settled) {
        settle()
        void transfer.fail(error ?? undefined).then(o.release)
      }
      callback(error)
    },
  })
  // An abort may destroy the stream before anybody had a chance to listen.
  stream.on('error', () => { /* seen by whoever reads the stream */ })
  socket.on('data', onData)
  socket.pause()
  socket.once('error', fail)
  socket.once('close', () => fail(new BackendError('connection-lost', 'The data connection was closed')))
  const onEnd = () => {
    if (settled) return
    settle()
    transfer.finish().then(() => { o.release(); stream.push(null) }, e => { o.release(); stream.destroy(e) })
  }
  socket.once('end', onEnd)
  // Without contents the data connection may have ended before the server announced it on the control connection.
  if (socket.readableEnded) onEnd()
  else if (socket.destroyed) fail(new BackendError('connection-lost', 'The data connection was closed'))
  o.signal?.addEventListener('abort', onAbort, { once: true })
  return stream
}

/** Sends `source` and waits for the confirmation of the server. Returns the number of bytes. */
export async function upload(transfer: Transfer, source: Readable, timeout: number): Promise<number> {
  const { socket } = transfer
  const stop = new AbortController()
  // A failure of one stream destroys the others, so only the first one counts.
  let origin: 'source' | 'socket' | 'halt' | undefined
  const halt = (reason: BackendError) => { origin ??= 'halt'; transfer.drop(); stop.abort(reason) }
  const counter = new CountingStream()
  // A slow source is fine, a connection that takes no data is not.
  let flushed = -1
  const watchdog = setInterval(() => {
    const now = counter.bytes - socket.writableLength
    if (socket.writableLength > 0 && now === flushed) halt(new BackendError('connection-timeout', 'The data transfer has stalled'))
    flushed = now
  }, timeout)
  // The server may refuse the rest, for instance because of a full disk. Its confirmation may be faster than our notice that everything was sent.
  const early = () => halt(new BackendError('connection-lost', 'The server ended the transfer'))
  transfer.final().then(reply => { if (!isPositive(reply) || !socket.writableEnded) early() }, early)
  const sourceFailed = () => { if (!origin) { origin = 'source'; transfer.drop() } }
  if (source.destroyed) sourceFailed()
  source.once('close', () => { if (!source.readableEnded) sourceFailed() })
  source.once('error', sourceFailed)
  socket.once('error', () => { origin ??= 'socket' })
  socket.once('close', () => { origin ??= 'socket' })
  try {
    await pipeline(source, counter, socket, { signal: stop.signal })
  } catch (e) {
    const cause = stop.signal.aborted ? stop.signal.reason : e
    const error = await transfer.fail(cause)
    throw origin === 'source' ? toBackendError(source.errored ?? cause, { fallback: 'local-io' }) : error
  } finally {
    clearInterval(watchdog)
  }
  await transfer.finish()
  return counter.bytes
}
