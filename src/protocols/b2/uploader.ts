import { createHash } from 'node:crypto'
import { Transform, pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep } from '../../core/util/async.ts'
import type { B2Client } from './client.ts'

/** B2 recommends to try five upload URLs before giving up. */
const ATTEMPTS = 5

export interface UploadRequest {
  /** New files go to a bucket, parts to a large file. */
  to: { bucketId: string } | { fileId: string }
  /** Buffers are sent again after failures; streams are left to the caller. */
  content: Uint8Array | Readable
  size: number
  /** Computed while sending when unknown. */
  sha1?: string
  headers: Record<string, string>
  signal?: AbortSignal
}

interface Target { uploadUrl: string; authorizationToken: string }

/** Each upload URL serves one upload at a time and is reused until an upload fails. */
export class Uploader {
  readonly #client: B2Client
  readonly #idle = new Map<string, Target[]>()

  constructor(client: B2Client) { this.#client = client }

  async send<T>(request: UploadRequest): Promise<T> {
    const { to, content, signal } = request
    const id = 'bucketId' in to ? to.bucketId : to.fileId
    for (let attempt = 1; ; attempt++) {
      const target = this.#idle.get(id)?.pop() ?? await this.#client.call<Target>('bucketId' in to ? 'b2_get_upload_url' : 'b2_get_upload_part_url', to, { ...(signal && { signal }) })
      try {
        const result = await this.#post<T>(target, request)
        const idle = this.#idle.get(id)
        if (idle) idle.push(target); else this.#idle.set(id, [target])
        return result
      } catch (e) {
        // Upload tokens are rejected with all kinds of 401 codes; asking for a new URL either helps or explains the problem.
        const reason = toBackendError(e)
        // The other addresses are not younger. Streams get only one attempt, which must not be wasted on them.
        this.forget(id)
        const error = reason.status === 401 ? new BackendError('retriable', reason.message, { status: 401, cause: e }) : reason
        if (!(content instanceof Uint8Array) || !error.retriable || attempt === ATTEMPTS) throw error
        await sleep(error.retryAfter ?? (attempt - 1) * 500, signal)
      }
    }
  }

  /** Drops the URLs of a bucket, or of a large file that is finished or canceled. */
  forget(id: string): void { this.#idle.delete(id) }

  async #post<T>(target: Target, { content, size, sha1, headers, signal }: UploadRequest): Promise<T> {
    const digest = sha1 ?? (content instanceof Uint8Array ? createHash('sha1').update(content).digest('hex') : undefined)
    const body = content instanceof Uint8Array ? content : checked(content, size, digest === undefined)
    try {
      return await this.#client.upload<T>({
        url: target.uploadUrl, body, contentLength: digest === undefined ? size + 40 : size, ...(signal && { signal }),
        headers: { ...headers, authorization: target.authorizationToken, 'x-bz-content-sha1': digest ?? 'hex_digits_at_end' },
      })
    } catch (e) {
      // The server may refuse an upload early; stop sending the rest.
      if (!(body instanceof Uint8Array)) body.destroy()
      throw e
    }
  }
}

/** Passes `size` bytes through, optionally followed by their SHA-1 in hex. */
function checked(source: Readable, size: number, appendDigest: boolean): Transform {
  const hash = appendDigest ? createHash('sha1') : undefined
  let bytes = 0
  const wrong = () => new BackendError('interoperability', `Expected ${size} bytes, got ${bytes}`)
  const out = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length
      if (bytes > size) return callback(wrong())
      hash?.update(chunk)
      callback(null, chunk)
    },
    flush(callback) { if (bytes === size) callback(null, hash?.digest('hex')); else callback(wrong()) },
  })
  pipeline(source, out, () => { /* surfaced by `out` */ })
  return out
}
