import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { MultipartFeature, PathRef, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { bufferStream, chunked } from '../../core/util/streams.ts'

/** Part size for streams of unknown length, whose parts are held in memory to learn their size. */
const BUFFER = 16 * 1024 * 1024

interface Part { size: number; body: Readable }

/** Uploads a stream of known size in consecutive parts without buffering. */
export async function writeInParts(feature: MultipartFeature, file: PathRef, source: Readable, options: WriteOptions & { size: number }): Promise<WriteResult> {
  const { size } = options
  const partSize = feature.partSize(size, file)
  return send(feature, file, source, options, function* () {
    const take = sections(source)
    for (let offset = 0; offset < size; offset += partSize) {
      const length = Math.min(partSize, size - offset)
      yield { size: length, body: take(length) }
    }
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
    if (sizeRequired) return await spooled(rest(), options.signal, (content, size) => writeInParts(feature, file, content, { ...options, size }))
    const parts = async function* () { for await (const b of rest()) yield { size: b.length, body: bufferStream(b) } }
    return await send(feature, file, source, options, parts())
  } catch (e) {
    throw toBackendError(e)
  } finally {
    source.destroy()
  }
}

async function send(feature: MultipartFeature, file: PathRef, source: Readable, options: WriteOptions, parts: Iterable<Part> | AsyncIterable<Part>): Promise<WriteResult> {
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
    source.destroy()
    // Not bound to the signal, which may be the reason for getting here.
    await feature.abort(upload).catch(() => undefined)
    throw e
  }
}

/** Hands out consecutive sections of a stream as streams of their own, each to be read before the next one. */
function sections(source: Readable): (size: number) => Readable {
  const chunks = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let rest: Buffer | undefined
  return size => Readable.from((async function* () {
    for (let left = size; left > 0;) {
      const chunk: Buffer | undefined = rest ?? (await chunks.next()).value
      if (!chunk) throw new BackendError('local-io', 'The file is shorter than expected')
      rest = chunk.length > left ? chunk.subarray(left) : undefined
      const data = chunk.subarray(0, left)
      left -= data.length
      yield data
    }
  })(), { objectMode: false })
}

async function spooled(content: AsyncIterable<Buffer>, signal: AbortSignal | undefined, use: (content: Readable, size: number) => Promise<WriteResult>): Promise<WriteResult> {
  const folder = await mkdtemp(join(tmpdir(), 'uploadduck-'))
  try {
    const path = join(folder, 'upload')
    await pipeline(content, createWriteStream(path, { mode: 0o600 }), { ...(signal && { signal }) })
    return await use(createReadStream(path), (await stat(path)).size)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
