import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import type { Checksum, ChecksumAlgorithm } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { createHasher } from '../../core/util/checksum.ts'
import type { Hasher } from '../../core/util/checksum.ts'

/** Algorithms of the `x-amz-checksum-*` headers. */
const ALGORITHMS = ['sha256', 'crc64nvme', 'crc32c', 'crc32', 'sha1'] as const
export type S3Checksum = (typeof ALGORITHMS)[number]
export function asS3Checksum(name: string | undefined): S3Checksum | undefined { return ALGORITHMS.find(a => a === name?.toLowerCase()) }

/** Length of the Base64 form of a digest. */
export function encodedLength(algorithm: S3Checksum): number { return { crc32: 8, crc32c: 8, crc64nvme: 12, sha1: 28, sha256: 44 }[algorithm] }

export function hexToBase64(hash: string): string { return Buffer.from(hash, 'hex').toString('base64') }
export function base64ToHex(hash: string): string { return Buffer.from(hash, 'base64').toString('hex') }

export function checksumOf(algorithm: ChecksumAlgorithm, data: Uint8Array): Checksum {
  const hasher = createHasher(algorithm)
  hasher.update(data)
  return { algorithm, hash: hasher.digest() }
}

/** Reads `x-amz-checksum-*` headers or `Checksum*` elements. Composite values of multipart uploads do not describe the content and are skipped. */
export function checksumFrom(value: (algorithm: S3Checksum) => string | undefined, type?: string): Checksum | undefined {
  if (type === 'COMPOSITE') return undefined
  for (const algorithm of ALGORITHMS) {
    const v = value(algorithm)
    if (v && !v.includes('-')) return { algorithm, hash: base64ToHex(v) }
  }
  return undefined
}

export function unquote(etag: string | undefined): string | undefined { return etag?.replace(/^(?:W\/)?"|"$/g, '') }

/** The MD5 of the content when an ETag has that form; multipart uploads have a `-<parts>` suffix. */
export function md5FromEtag(etag: string | undefined): Checksum | undefined {
  return etag && /^[0-9a-f]{32}$/i.test(etag) ? { algorithm: 'md5', hash: etag.toLowerCase() } : undefined
}

/** Passes data through while computing a checksum and verifies the number of bytes. */
export class ChecksumStream extends Transform {
  readonly #algorithm: ChecksumAlgorithm | undefined
  readonly #hasher: Hasher | undefined
  readonly #size: number
  #bytes = 0
  #digest: string | undefined
  constructor(algorithm: ChecksumAlgorithm | undefined, size: number) {
    super()
    this.#algorithm = algorithm
    this.#hasher = algorithm && createHasher(algorithm)
    this.#size = size
  }
  /** Valid once everything has passed. */
  get checksum(): Checksum | undefined { return this.#algorithm && { algorithm: this.#algorithm, hash: this.#digest ??= this.#hasher!.digest() } }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.#bytes += chunk.length
    if (this.#bytes > this.#size) return cb(new BackendError('invalid-argument', `Expected ${this.#size} bytes, but the file is larger`))
    this.#hasher?.update(chunk)
    cb(null, chunk)
  }
  override _flush(cb: TransformCallback): void {
    cb(this.#bytes < this.#size ? new BackendError('invalid-argument', `Expected ${this.#size} bytes, got only ${this.#bytes}`) : null)
  }
}
