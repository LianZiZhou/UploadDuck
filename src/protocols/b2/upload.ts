import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import type { EncryptionSetting, MkdirOptions, PathRef, RemoteItem, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isRoot, makeItem } from '../../core/util/paths.ts'
import { abortable, readAll } from '../../core/util/streams.ts'
import { encodeB2 } from './encoding.ts'
import { PLACEHOLDER, locate } from './files.ts'
import { AUTO_CONTENT_TYPE, attributesOf, uploadInfo } from './metadata.ts'
import { MAX_PARTS, cancel, finish, start, uploadPart } from './large.ts'
import { MAX_SINGLE_SIZE } from './services.ts'
import type { B2Services } from './services.ts'
import type { B2File, B2Part } from './types.ts'

/** Smaller files are held in memory, so that their checksum goes first and failed uploads can be repeated here. */
const BUFFERED_SIZE = 4 * 1024 * 1024
/** Parts of content that cannot be read again: small enough to be kept for another attempt. */
const PART_SIZE = 10_000_000
const MAX_BUFFERED_PART = 100_000_000

/** `AES256` is SSE-B2; undefined leaves the choice to the bucket. */
export function requestedEncryption(setting: EncryptionSetting | undefined): { mode: 'SSE-B2'; algorithm: 'AES256' } | undefined {
  if (!setting || setting.algorithm === 'none') return undefined
  if (setting.algorithm !== 'AES256') throw new BackendError('unsupported', `B2 does not support ${setting.algorithm} encryption`)
  return { mode: 'SSE-B2', algorithm: 'AES256' }
}

export function writeResult(file: PathRef, stored: B2File): WriteResult {
  return { ref: { path: file.path, type: 'file' }, attributes: attributesOf(stored) }
}

export async function write(b2: B2Services, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { size, signal } = options
  try {
    throwIfAborted(signal)
    if (size === undefined || size >= MAX_SINGLE_SIZE) return await writeParts(b2, file, source, options)
    const content = size > BUFFERED_SIZE ? source : await readAll(abortable(source, signal))
    if (Buffer.isBuffer(content) && content.length !== size) throw new BackendError('interoperability', `Expected ${size} bytes, got ${content.length}`)
    return writeResult(file, await writeSingle(b2, file, content, size, options))
  } catch (e) {
    throw signal?.aborted ? new BackendError('canceled') : toBackendError(e, { path: file.path })
  } finally { source.destroy() }
}

async function writeSingle(b2: B2Services, file: PathRef, content: Buffer | Readable, size: number, options: WriteOptions): Promise<B2File> {
  const { signal, checksum } = options
  const { bucket, key } = locate(file)
  const { contentType, fileInfo } = uploadInfo(options, false)
  const encryption = requestedEncryption(options.encryption)
  return b2.uploader.send<B2File>({
    to: { bucketId: await b2.buckets.id(bucket, signal) }, content, size, ...(checksum?.algorithm === 'sha1' && { sha1: checksum.hash }), ...(signal && { signal }),
    headers: {
      'x-bz-file-name': encodeB2(key), 'content-type': contentType, ...(encryption && { 'x-bz-server-side-encryption': encryption.algorithm }),
      ...Object.fromEntries(Object.entries(fileInfo).map(([name, value]) => [`x-bz-info-${name}`, encodeB2(value)])),
    },
  })
}

/** Splits a stream; `next` yields up to `size` further bytes. */
function splitter(source: Readable): { next(size: number): AsyncGenerator<Buffer>; close(): void } {
  const chunks = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let rest: Buffer = Buffer.alloc(0)
  return {
    async *next(size) {
      for (let left = size; left > 0;) {
        if (!rest.length) {
          const chunk = await chunks.next()
          if (chunk.done) return
          rest = chunk.value
        }
        const taken = rest.subarray(0, left)
        rest = rest.subarray(taken.length)
        left -= taken.length
        yield taken
      }
    },
    close: () => { source.destroy() },
  }
}

/**
 * B2 wants to know lengths first. Content of unknown length is held in memory part by part; the parts grow slowly, so that
 * 550 GB fit into the 10,000 parts of a file. With a known length, parts too large for that are passed on as they arrive.
 */
function partLength(number: number, size: number | undefined): number {
  return size === undefined ? PART_SIZE * Math.min(Math.ceil(number / 1000), 10) : Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS))
}

async function writeParts(b2: B2Services, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const { size, checksum, signal } = options
  const content = splitter(abortable(source, signal))
  // B2 stores this checksum of large files without looking at the content.
  const hash = checksum?.algorithm === 'sha1' ? createHash('sha1') : undefined
  const wrongSize = (bytes: number) => new BackendError('interoperability', `Expected ${size} bytes, got ${bytes}`, { path: file.path })
  const read = async (number: number): Promise<Buffer> => {
    const part = await readAll(content.next(partLength(number, size)), MAX_BUFFERED_PART)
    hash?.update(part)
    return part
  }
  let fileId: string | undefined
  try {
    const parts: B2Part[] = []
    let bytes = 0
    const send = async (part: Buffer | Readable, length: number) => {
      if (parts.length === MAX_PARTS) throw new BackendError('invalid-argument', 'The content is too long for an upload of unknown length', { path: file.path })
      parts.push(await uploadPart(b2, fileId!, parts.length + 1, part, length, undefined, signal))
      bytes += length
    }
    if (size !== undefined && partLength(1, size) > PART_SIZE) {
      fileId = (await start(b2, file, options)).fileId
      while (bytes < size) {
        const length = Math.min(partLength(1, size), size - bytes)
        const part = content.next(length)
        await send(Readable.from(hash ? tap(part, chunk => hash.update(chunk)) : part, { objectMode: false }), length)
      }
      for await (const more of content.next(1)) bytes += more.length
    } else {
      const first = await read(1)
      let next = first.length < partLength(1, size) ? Buffer.alloc(0) : await read(2)
      if (!next.length) {
        if (size !== undefined) throw wrongSize(first.length)
        return writeResult(file, await writeSingle(b2, file, first, first.length, options))
      }
      fileId = (await start(b2, file, options)).fileId
      await send(first, first.length)
      for (; next.length; next = await read(parts.length + 1)) await send(next, next.length)
    }
    if (size !== undefined && bytes !== size) throw wrongSize(bytes)
    if (hash && hash.digest('hex') !== checksum!.hash) throw new BackendError('checksum-mismatch', undefined, { path: file.path })
    return writeResult(file, await finish(b2, fileId, parts, signal))
  } catch (e) {
    if (fileId !== undefined) await cancel(b2, fileId).catch(() => { /* the first error counts */ })
    throw e
  } finally { content.close() }
}

async function* tap(source: AsyncIterable<Buffer>, onChunk: (chunk: Buffer) => void): AsyncGenerator<Buffer> {
  for await (const chunk of source) { onChunk(chunk); yield chunk }
}

/** New buckets are private. */
export async function mkdir(b2: B2Services, directory: PathRef, { signal }: MkdirOptions = {}): Promise<RemoteItem> {
  throwIfAborted(signal)
  if (isRoot(dirname(directory.path))) return b2.buckets.item(await b2.buckets.create(basename(directory.path), 'allPrivate', signal))
  if (await b2.files.folderExists(directory, signal)) throw new BackendError('conflict', 'The folder already exists', { path: directory.path })
  const placeholder: PathRef = { path: `${directory.path}/${PLACEHOLDER}`, type: 'file' }
  await writeSingle(b2, placeholder, Buffer.alloc(0), 0, { contentType: AUTO_CONTENT_TYPE, ...(signal && { signal }) })
  return makeItem(directory.path, 'directory')
}
