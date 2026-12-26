import type { Duplex } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'

/** Bytes taken from the socket before they are asked for. Everything else waits there, which slows down servers that send too much. */
const READ_AHEAD = 64 * 1024
const WRITE_SIZE = 64 * 1024

/** Byte-exact reads and writes with an inactivity timeout on a socket that can be exchanged for its TLS upgrade. */
export class Wire {
  #socket: Duplex
  #chunks: Buffer[] = []
  #buffered = 0
  #wanted = 0
  #failure: BackendError | undefined
  #wake: (() => void) | undefined
  readonly #timeout: number
  /** Called once when the connection ends for any reason. */
  onLost: (() => void) | undefined

  constructor(socket: Duplex, timeout: number) {
    this.#socket = socket
    this.#timeout = timeout
    this.#attach()
  }

  get alive(): boolean { return !this.#failure }

  /** Replaces the socket by the result of `upgrade`. Bytes sent before the handshake must not be trusted after it. */
  async upgrade(upgrade: (socket: Duplex) => Promise<Duplex>): Promise<void> {
    if (this.#failure) throw this.#failure
    if (this.#buffered) throw new BackendError('ssl-failure', 'The server sent data before the TLS handshake')
    this.#detach()
    this.#socket = await upgrade(this.#socket)
    this.#attach()
  }

  /** `patient` waits without limit, for operations that keep the server busy. */
  async read(size: number, patient = false): Promise<Buffer> {
    this.#wanted = size
    this.#pull()
    while (this.#buffered < size) {
      if (this.#failure) throw this.#failure
      await this.#activity(patient)
    }
    this.#wanted = 0
    const parts: Buffer[] = []
    for (let missing = size; missing > 0;) {
      const chunk = this.#chunks[0]!
      if (chunk.length <= missing) { parts.push(chunk); this.#chunks.shift() }
      else { parts.push(chunk.subarray(0, missing)); this.#chunks[0] = chunk.subarray(missing) }
      missing -= Math.min(chunk.length, missing)
    }
    this.#buffered -= size
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, size)
  }

  async write(data: Buffer): Promise<void> {
    for (let i = 0; i < data.length; i += WRITE_SIZE) {
      if (this.#failure) throw this.#failure
      if (this.#socket.write(data.subarray(i, i + WRITE_SIZE))) continue
      while (this.#socket.writableNeedDrain && !this.#failure) await this.#activity(false)
    }
    if (this.#failure) throw this.#failure
  }

  /** Flushes and closes. */
  end(): void {
    if (this.#failure) return
    this.#fail(new BackendError('connection-lost', 'The connection is closed'), false)
    const socket = this.#socket
    const timer = setTimeout(() => socket.destroy(), 1000)
    timer.unref()
    socket.once('close', () => clearTimeout(timer))
    socket.end(() => socket.destroy())
  }

  destroy(reason = new BackendError('connection-lost', 'The connection is closed')): void { this.#fail(reason) }

  #pull(): void {
    while (this.#buffered < Math.max(this.#wanted, READ_AHEAD)) {
      const chunk = this.#socket.read() as Buffer | null
      if (!chunk) return
      this.#chunks.push(chunk)
      this.#buffered += chunk.length
    }
  }

  #activity(patient: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = patient ? undefined : setTimeout(() => {
        this.#wake = undefined
        const error = new BackendError('connection-timeout', 'The server did not respond in time')
        this.#fail(error)
        reject(error)
      }, this.#timeout)
      this.#wake = () => { clearTimeout(timer); this.#wake = undefined; resolve() }
    })
  }

  #fail(error: BackendError, destroy = true): void {
    if (this.#failure) return
    this.#failure = error
    if (destroy) this.#socket.destroy()
    this.#wake?.()
    this.onLost?.()
  }

  // `readable` rather than `data`: the TLS layer needs the socket neither flowing nor paused.
  readonly #onReadable = (): void => {
    this.#pull()
    this.#wake?.()
  }
  readonly #onDrain = (): void => { this.#wake?.() }
  readonly #onError = (e: unknown): void => { this.#fail(toBackendError(e, { fallback: 'connection-lost' })) }
  readonly #onClose = (): void => { this.#fail(new BackendError('connection-lost', 'The server closed the connection')) }

  #attach(): void {
    this.#socket.on('readable', this.#onReadable).on('drain', this.#onDrain).on('error', this.#onError).on('end', this.#onClose).on('close', this.#onClose)
  }

  #detach(): void {
    this.#socket.off('readable', this.#onReadable).off('drain', this.#onDrain).off('error', this.#onError).off('end', this.#onClose).off('close', this.#onClose)
  }
}
