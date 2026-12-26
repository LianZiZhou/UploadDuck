import type { Readable } from 'node:stream'
import type { PathRef, WriteAttributes, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { blobName, createdSince } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { azureCode } from './errors.ts'
import { blockId, blockList, commitBlocks, discardBlocks, leaseHeader, MAX_BLOCKS, newUploadId, stagingName, storeBlocks } from './multipart.ts'
import { md5Base64, uploadHeaders } from './properties.ts'
import { editableMetadata } from './settings.ts'
import { sendBuffer, sendPiece, Splitter, uploadResult } from './transfer.ts'

export type BlobType = 'BlockBlob' | 'AppendBlob' | 'PageBlob'

/** Value of the option `azure.upload.blobtype`. */
export function parseBlobType(text: string): BlobType {
  return text.toUpperCase() === 'APPEND_BLOB' ? 'AppendBlob' : text.toUpperCase() === 'PAGE_BLOB' ? 'PageBlob' : 'BlockBlob'
}

export interface UploadSettings { type: BlobType; defaults: Record<string, string>; hierarchical: boolean }

const MIB = 1024 * 1024
/** Larger files are staged in blocks. The service takes up to 5000 MiB, but a failure late in one request costs everything. */
const SINGLE_REQUEST = 256 * MIB
/** Largest piece held in memory. */
const MAX_BUFFER = 128 * MIB
const MAX_BLOCK = 4000 * MIB
const MAX_APPEND_BLOCK = 100 * MIB
const PAGE = 512
const MAX_PAGE_WRITE = 4 * MIB

/** Headers for everything stored with the blob, plus tier and lease. */
export function blobHeaders(path: string, o: WriteAttributes & { lockToken?: string }, defaults: Record<string, string>): Record<string, string> {
  return {
    ...uploadHeaders(path, o, defaults),
    ...(o.storageClass && { 'x-ms-access-tier': o.storageClass }), ...(o.lockToken && { 'x-ms-lease-id': o.lockToken }),
  }
}

/** Only block blobs have an access tier. */
function withoutTier({ 'x-ms-access-tier': _tier, ...headers }: Record<string, string>): Record<string, string> { return headers }

/**
 * Size of the block with this index. When the total is unknown, blocks grow from `smallest` so that the limit of 50 000 blocks
 * does not end the upload early.
 */
function blockSize(smallest: number, largest: number, index: number, total?: number): number {
  if (total !== undefined) return Math.max(smallest, Math.ceil(total / MAX_BLOCKS / MIB) * MIB)
  if (index >= MAX_BLOCKS) throw new BackendError('unsupported', 'The file is too large for an upload without known size')
  return Math.min(smallest * 4 ** Math.floor(index / 10_000), largest)
}

function assertSize(o: WriteOptions, size: number): void {
  if (o.size !== undefined && size !== o.size) throw new BackendError('invalid-argument', `The source has ${size} instead of ${o.size} bytes`)
}

function put(name: BlobName, headers: Record<string, string>, signal?: AbortSignal) {
  return { method: 'PUT', container: name.container, key: name.key, headers, ...(signal && { signal }) }
}

async function appendBlocks(client: AzureClient, name: BlobName, splitter: Splitter, position: number, o: WriteOptions): Promise<number> {
  for (let index = 0; ; index++) {
    const data = await splitter.buffer(blockSize(4 * MIB, MAX_APPEND_BLOCK, index, o.size))
    if (!data.length) return position
    try {
      await sendBuffer(client, {
        ...put(name, { 'x-ms-blob-condition-appendpos': String(position), ...(o.lockToken && { 'x-ms-lease-id': o.lockToken }) }, o.signal), query: { comp: 'appendblock' },
      }, data)
    } catch (e) {
      // The block arrived, but the answer to the first attempt got lost.
      const stored = azureCode(e) === 'AppendPositionConditionNotMet' && Number((await client.head(name, o.signal)).header('content-length')) === position + data.length
      if (!stored) throw e
    }
    position += data.length
  }
}

async function writePages(client: AzureClient, name: BlobName, splitter: Splitter, headers: Record<string, string>, o: WriteOptions): Promise<HttpResponse> {
  if (o.size === undefined || o.size % PAGE !== 0) throw new BackendError('invalid-argument', `The size of page blobs has to be a multiple of ${PAGE} bytes`, { path: `/${name.container}/${name.key}` })
  let response = await client.send(put(name, { ...headers, 'x-ms-blob-type': 'PageBlob', 'x-ms-blob-content-length': String(o.size) }, o.signal))
  for (let position = 0; position < o.size;) {
    const data = await splitter.buffer(MAX_PAGE_WRITE)
    if (!data.length || data.length % PAGE !== 0) throw new BackendError('invalid-argument', 'The source ended too early')
    // Pages are zero until written; disk images are mostly empty.
    if (!data.equals(Buffer.alloc(data.length))) {
      const range = `bytes=${position}-${position + data.length - 1}`
      response = await sendBuffer(client, { ...put(name, { 'x-ms-page-write': 'update', 'x-ms-range': range, ...(o.lockToken && { 'x-ms-lease-id': o.lockToken }) }, o.signal), query: { comp: 'page' } }, data)
    }
    position += data.length
  }
  await splitter.end()
  return response
}

async function putBlockBlob(client: AzureClient, name: BlobName, splitter: Splitter, headers: Record<string, string>, o: WriteOptions, hierarchical: boolean): Promise<{ response: HttpResponse; size: number; md5: string | undefined }> {
  const single = put(name, { ...headers, 'x-ms-blob-type': 'BlockBlob' }, o.signal)
  if (o.size !== undefined && o.size <= SINGLE_REQUEST) {
    if (o.size === 0) await splitter.end()
    const response = await sendPiece(client, single, splitter.last(o.size))
    return { response, size: o.size, md5: response.header('content-md5') }
  }
  if (o.size !== undefined && o.size > MAX_BLOCKS * MAX_BLOCK) throw new BackendError('invalid-argument', 'The file exceeds the largest size of a blob')
  let next: Buffer | undefined
  if (o.size === undefined) {
    next = await splitter.buffer(8 * MIB)
    if (next.length < 8 * MIB) {
      const response = await sendBuffer(client, single, next)
      return { response, size: next.length, md5: response.header('content-md5') }
    }
  }
  const upload = newUploadId()
  const staged = await stagingName(client, name, upload, hierarchical, o.signal)
  try {
    const { ids, size } = await stageBlocks(client, staged, staged.key === name.key ? leaseHeader(headers) : {}, splitter, upload, o, next)
    const md5 = md5Base64(splitter.md5())
    if ((headers['x-ms-blob-content-md5'] ?? md5) !== md5) throw new BackendError('checksum-mismatch', 'The data was damaged during the upload')
    // Unlike for single requests the service does not calculate the checksum of the whole content.
    return { response: await storeBlocks(client, staged, name, ids, { ...headers, 'x-ms-blob-content-md5': md5 }, hierarchical, o.signal), size, md5 }
  } catch (e) {
    await discardBlocks(client, staged, upload).catch(() => undefined)
    throw e
  }
}

async function stageBlocks(client: AzureClient, name: BlobName, lease: Record<string, string>, splitter: Splitter, upload: string, o: WriteOptions, first?: Buffer): Promise<{ ids: string[]; size: number }> {
  const ids: string[] = []
  let size = 0
  for (let index = 0; o.size === undefined || size < o.size; index++) {
    const length = blockSize(8 * MIB, MAX_BUFFER, index, o.size)
    const id = blockId(upload, index + 1)
    const request = { ...put(name, lease, o.signal), query: { comp: 'block', blockid: id } }
    if (length > MAX_BUFFER) {
      const left = o.size! - size
      const piece = left > length ? splitter.piece(length) : splitter.last(left)
      await sendPiece(client, request, piece)
      size += piece.size
    } else {
      const data = first ?? await splitter.buffer(length)
      first = undefined
      if (!data.length) break
      await sendBuffer(client, request, data)
      size += data.length
    }
    ids.push(id)
  }
  assertSize(o, size)
  await splitter.end()
  return { ids, size }
}

/** Continues an existing file at `offset`, which has to be its current size. */
async function append(client: AzureClient, file: PathRef, splitter: Splitter, offset: number, o: WriteOptions, defaults: Record<string, string>): Promise<WriteResult> {
  const name = blobName({ path: file.path, type: 'file' })
  const current = await client.head(name, o.signal)
  const type = current.header('x-ms-blob-type'), etag = current.header('etag')
  if (Number(current.header('content-length')) !== offset) throw new BackendError('conflict', 'The size of the file on the server has changed', { path: file.path })
  if (type === 'AppendBlob') {
    const size = await appendBlocks(client, name, splitter, offset, o)
    assertSize(o, size - offset)
    return uploadResult(file.path, await client.head(name, o.signal), {}, size)
  }
  if (type !== 'BlockBlob') throw new BackendError('unsupported', 'Page blobs cannot be continued', { path: file.path })
  // Committing replaces properties and metadata.
  const metadata = o.metadata ?? editableMetadata(current)
  const headers = blobHeaders(file.path, { ...o, metadata }, defaults)
  const upload = newUploadId()
  const { committed } = await blockList(client, name, o.signal)
  const existing: { from: 'Committed' | 'Uncommitted'; id: string }[] = committed.map(b => ({ from: 'Committed', id: b.id }))
  let number = 0
  // Files stored with one request have no blocks: copy the content into some.
  for (let start = 0; !committed.length && start < offset; start += MAX_BLOCK) {
    const id = blockId(upload, ++number)
    await client.send({
      ...put(name, {}, o.signal), query: { comp: 'block', blockid: id }, timeout: 5 * 60_000,
      headers: { ...await client.copySource(name, false), 'x-ms-source-range': `bytes=${start}-${Math.min(start + MAX_BLOCK, offset) - 1}`, 'x-ms-source-if-match': etag, 'x-ms-lease-id': o.lockToken },
    })
    existing.push({ from: 'Uncommitted', id })
  }
  let size = offset
  for (let index = 0; ; index++) {
    const data = await splitter.buffer(blockSize(8 * MIB, MAX_BUFFER, index, o.size))
    if (!data.length) break
    const id = blockId(upload, ++number)
    await sendBuffer(client, { ...put(name, o.lockToken ? { 'x-ms-lease-id': o.lockToken } : {}, o.signal), query: { comp: 'block', blockid: id } }, data)
    existing.push({ from: 'Uncommitted', id })
    size += data.length
  }
  assertSize(o, size - offset)
  // Somebody else may have replaced the file meanwhile.
  const response = await commitBlocks(client, name, existing, { ...headers, ...(etag && { 'if-match': etag }) }, o.signal, async () => {
    // Ids are unique, so these blocks can only have been committed here.
    const { committed: now } = await blockList(client, name, o.signal)
    return now.length === existing.length && now.at(-1)?.id === existing.at(-1)?.id ? client.head(name, o.signal) : undefined
  })
  return uploadResult(file.path, response, headers, size)
}

export async function writeBlob(client: AzureClient, file: PathRef, source: Readable, o: WriteOptions, settings: UploadSettings): Promise<WriteResult> {
  const splitter = new Splitter(source, o.signal)
  try {
    if (o.append && o.offset) return await append(client, file, splitter, o.offset, o, settings.defaults)
    const name = blobName({ path: file.path, type: 'file' })
    const headers = blobHeaders(file.path, o, settings.defaults)
    if (settings.type === 'BlockBlob') {
      const { response, size, md5 } = await putBlockBlob(client, name, splitter, headers, o, settings.hierarchical)
      return uploadResult(file.path, response, headers, size, md5)
    }
    const plain = withoutTier(headers)
    if (settings.type === 'PageBlob') {
      const response = await writePages(client, name, splitter, plain, o)
      return uploadResult(file.path, response, plain, o.size!)
    }
    const created = await client.send(put(name, { ...plain, 'x-ms-blob-type': 'AppendBlob' }, o.signal))
    const size = await appendBlocks(client, name, splitter, 0, o)
    assertSize(o, size)
    return uploadResult(file.path, size ? await client.head(name, o.signal) : created, plain, size)
  } catch (e) {
    throw toBackendError(e, { path: file.path })
  } finally { source.destroy() }
}

/** Creates an empty file where none exists. */
export async function createBlob(client: AzureClient, file: PathRef, o: WriteAttributes & { signal?: AbortSignal }, settings: UploadSettings): Promise<WriteResult> {
  const headers = blobHeaders(file.path, o, settings.defaults)
  const type = { 'x-ms-blob-type': settings.type, ...(settings.type === 'PageBlob' && { 'x-ms-blob-content-length': '0' }) }
  const name = blobName(file)
  const response = await client.once(put(name, { ...settings.type === 'BlockBlob' ? headers : withoutTier(headers), ...type, 'if-none-match': '*' }, o.signal), async started => {
    const found = await client.head(name, o.signal)
    return createdSince(started, found) && found.header('content-length') === '0' ? found : undefined
  })
  return uploadResult(file.path, response, headers, 0)
}
