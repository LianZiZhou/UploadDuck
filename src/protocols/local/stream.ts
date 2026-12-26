import type { FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { BackendError } from '../../core/errors.ts'
import { localError } from './errors.ts'

/** Reads a range of an open file and closes it afterwards. */
export class FileReader extends Readable {
  readonly #handle: FileHandle
  readonly #path: string
  #position: number
  #left: number
  readonly #signal: AbortSignal | undefined
  readonly #abort = () => { this.destroy(new BackendError('canceled')) }

  constructor(handle: FileHandle, path: string, offset: number, length: number, signal?: AbortSignal) {
    super({ highWaterMark: 256 * 1024 })
    this.#handle = handle
    this.#path = path
    this.#position = offset
    this.#left = length
    this.#signal = signal
    signal?.addEventListener('abort', this.#abort, { once: true })
  }

  override _read(size: number): void {
    const length = Math.min(size, this.#left)
    if (length <= 0) return void this.push(null)
    this.#handle.read(Buffer.allocUnsafe(length), 0, length, this.#position).then(({ bytesRead, buffer }) => {
      this.#position += bytesRead
      this.#left -= bytesRead
      this.push(bytesRead === 0 ? null : buffer.subarray(0, bytesRead))
    }, e => this.destroy(localError(e, this.#path)))
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#signal?.removeEventListener('abort', this.#abort)
    this.#handle.close().then(() => callback(error), () => callback(error))
  }
}
