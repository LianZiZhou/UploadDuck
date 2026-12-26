import { createHash } from 'node:crypto'
import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import { BackendError } from '../../core/errors.ts'
import { createHasher } from '../../core/util/checksum.ts'

/** Value of `x-ms-content-crc64`: CRC-64/NVME, least significant byte first, as Base64. */
export function headerValue(hex: string): string { return Buffer.from(hex, 'hex').reverse().toString('base64') }

export function crc64(data: Uint8Array): string {
  const hasher = createHasher('crc64nvme')
  hasher.update(data)
  return headerValue(hasher.digest())
}

/** Some responses omit the padding. */
export function sameChecksum(a: string, b: string): boolean { return a.replace(/=+$/, '') === b.replace(/=+$/, '') }

/** Passes data through and fails at the end when it does not match the MD5 (Base64) announced by the server. */
export class IntegrityStream extends Transform {
  readonly #hash = createHash('md5')
  readonly #expected: string

  constructor(expected: string) { super(); this.#expected = expected }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.#hash.update(chunk)
    done(null, chunk)
  }

  override _flush(done: TransformCallback): void {
    const valid = sameChecksum(this.#expected, this.#hash.digest('base64'))
    done(valid ? null : new BackendError('checksum-mismatch', 'The received data does not match the checksum of the server'))
  }
}
