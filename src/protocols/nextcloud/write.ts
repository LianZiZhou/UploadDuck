import { Readable } from 'node:stream'
import type { MultipartFeature, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { bufferStream, chunked } from '../../core/util/streams.ts'
import { changed, spool } from '../webdav/body.ts'

/** Part size for streams of unknown length, whose parts are held in memory to learn their size. */
const BUFFER = 16 * 1024 * 1024

interface Part { size: number; body: Readable }

/** Uploads a stream of known size in consecutive parts without buffering. */
export async function writeInParts(feature: MultipartFeature, file: PathRef, source: Readable, options: WriteOptions & { size: number }): Promise<WriteResult> {
  const { size } = options
  const partSize = feature.partSize(size, file)
  return send(feature, file, options, async function* () {
    const { take, isEnd } = sections(source)
    for (let offset = 0; offset < size; offset += partSize) {
      const length = Math.min(partSize, size - offset)
      yield { size: length, body: take(length) }
    }
    if (!await isEnd()) throw changed()
  }())
}

/**
 * Uploads a stream of unknown size. Web servers in front of PHP lose bodies without a length and Infinite Scale rejects
 * them, so `put` is called with the complete content when it is small, and larger ones are sent in parts.
 */
export async function writeUnsized(
  feature: MultipartFeature, file: PathRef, source: Readable, options: WriteOptions,
  /** The protocol has to announce the size first; the content is then collected in a temporary file. */
  sizeRequired: boolean,
  put: (source: Readable, size: number) => Promise<WriteResult>,
): Promise<WriteResult> {
  const capacity = Math.min(BUFFER, feature.partSize(0, file))
  const buffers = chunked(source, capacity)
  try {
    const first = (await buffers.next()).value ?? Buffer.alloc(0)
    if (first.length < capacity) return await put(bufferStream(first), first.length)
    const rest = async function* () { yield first; yield* buffers }
    if (sizeRequired) {
      const { open, size, remove } = await spool(Readable.from(rest(), { objectMode: false }), options.signal)
      try { return await writeInParts(feature, file, open(), { ...options, size }) } finally { await remove() }
    }
    const parts = async function* () { for await (const b of rest()) yield { size: b.length, body: bufferStream(b) } }
    return await send(feature, file, options, parts())
  } catch (e) {
    throw toBackendError(e)
  }
}

async function send(feature: MultipartFeature, file: PathRef, options: WriteOptions, parts: AsyncIterable<Part>): Promise<WriteResult> {
  const signal = options.signal && { signal: options.signal }
  const upload = await feature.create(file, options)
  try {
    const done: UploadedPart[] = []
    let offset = 0
    for await (const { size, body } of parts) {
      if (done.length === feature.maxParts) throw new BackendError('unsupported', 'The file is too large for an upload of unknown size', { path: file.path })
      done.push(await feature.uploadPart(upload, done.length + 1, body, { offset, size, ...signal }))
      offset += size
    }
    return await feature.complete(upload, done, { ...signal })
  } catch (e) {
    // Not bound to the signal, which may be the reason for getting here. The user does not wait for it then.
    const cleanup = feature.abort(upload, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
    if (!options.signal?.aborted) await cleanup
    throw e
  }
}

/** Hands out consecutive sections of a stream as streams of their own, each to be read before the next one. */
function sections(source: Readable): { take: (size: number) => Readable; isEnd: () => Promise<boolean> } {
  const chunks = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let rest: Buffer | undefined
  return {
    take: size => Readable.from((async function* () {
      for (let left = size; left > 0;) {
        const chunk: Buffer | undefined = rest ?? (await chunks.next()).value
        if (!chunk) throw changed()
        rest = chunk.length > left ? chunk.subarray(left) : undefined
        const data = chunk.subarray(0, left)
        left -= data.length
        yield data
      }
    })(), { objectMode: false }),
    isEnd: async () => !rest && Boolean((await chunks.next()).done),
  }
}
