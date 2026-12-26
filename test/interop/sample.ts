import { createCipheriv, createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import type { UploadSource } from '../../src/core/contracts/index.ts'

const CHUNK = 65536
const MIB = 1024 * 1024

/** Reproducible random contents of any size, readable from every position without keeping them in memory. */
export class Sample implements UploadSource {
  readonly size: number
  readonly #key: Buffer
  constructor(size: number, seed = 'sample') { this.size = size; this.#key = createHash('md5').update(seed).digest() }

  *#chunks(offset: number, length: number): Generator<Buffer> {
    const skip = offset % 16
    const counter = Buffer.alloc(16)
    counter.writeBigUInt64BE(BigInt((offset - skip) / 16), 8)
    const cipher = createCipheriv('aes-128-ctr', this.#key, counter)
    cipher.update(Buffer.alloc(skip))
    for (let left = length; left > 0; left -= CHUNK) yield cipher.update(Buffer.alloc(Math.min(CHUNK, left)))
  }
  /** `at` is called before the byte at that distance from `offset` is delivered. */
  open(offset = 0, length = this.size - offset, at?: { position: number; run(): unknown }): Readable {
    const chunks = this.#chunks(offset, length)
    async function* read() {
      let done = 0, called = false
      for (const chunk of chunks) {
        if (at && !called && done + chunk.length > at.position) { called = true; await at.run() }
        done += chunk.length
        yield chunk
      }
    }
    return Readable.from(read(), { objectMode: false })
  }
  digest(offset = 0, length = this.size - offset): string {
    const hash = createHash('sha256')
    for (const chunk of this.#chunks(offset, length)) hash.update(chunk)
    return hash.digest('hex')
  }
}
export const mib = (n: number): number => n * MIB

/** Hash and length of a stream, without collecting it. */
export async function digestOf(stream: AsyncIterable<Buffer>): Promise<{ hash: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of stream) { hash.update(chunk); size += chunk.length }
  return { hash: hash.digest('hex'), size }
}
