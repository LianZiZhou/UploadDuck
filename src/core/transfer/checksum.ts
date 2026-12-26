import { open } from 'node:fs/promises'
import type { Checksum, ChecksumAlgorithm } from '../contracts/index.ts'
import { throwIfAborted } from '../util/async.ts'
import { createHasher } from '../util/checksum.ts'
import { localError } from './errors.ts'

/** Checksum of a local file, or of `length` bytes from `offset`. */
export async function hashFile(path: string, algorithm: ChecksumAlgorithm, signal?: AbortSignal, offset = 0, length = Infinity): Promise<Checksum> {
  const hasher = createHasher(algorithm)
  const buffer = Buffer.allocUnsafe(Math.min(length, 1024 * 1024))
  try {
    const file = await open(path, 'r')
    try {
      for (let position = offset, left = length; left > 0;) {
        throwIfAborted(signal)
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, left), position)
        if (!bytesRead) break
        hasher.update(buffer.subarray(0, bytesRead))
        position += bytesRead; left -= bytesRead
      }
    } finally { await file.close() }
  } catch (e) { throw localError(e, path) }
  return { algorithm, hash: hasher.digest() }
}

export function sameHash(a: Checksum, b: Checksum): boolean { return a.algorithm === b.algorithm && a.hash.toLowerCase() === b.hash.toLowerCase() }
