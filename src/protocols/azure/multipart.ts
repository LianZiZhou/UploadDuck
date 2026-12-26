import { randomInt } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import { blobName, LONG_TIMEOUT } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { azureCode, isCode } from './errors.ts'
import { md5Base64 } from './properties.ts'
import { Splitter, sendPiece, uploadResult } from './transfer.ts'

export const MAX_BLOCKS = 50_000
const MIB = 1024 * 1024

/**
 * Block ids are `ud<time><random>-<number>` before Base64: they depend only on upload and part number, so that a part can be
 * sent again, and they tell which staged blocks belong together. All ids of a blob need the same length; 36 characters are
 * what the SDKs of Microsoft use.
 */
const BLOCK_ID = /^(ud([0-9a-z]{9})[0-9a-z]{18})-(\d{6})$/

export function newUploadId(now = Date.now()): string {
  const random = Array.from({ length: 18 }, () => randomInt(36).toString(36)).join('')
  return `ud${now.toString(36).padStart(9, '0')}${random}`
}
export function blockId(upload: string, number: number): string {
  return Buffer.from(`${upload}-${String(number).padStart(6, '0')}`).toString('base64')
}
function parseBlockId(id: string): { upload: string; createdAt: number; number: number } | undefined {
  const match = BLOCK_ID.exec(Buffer.from(id, 'base64').toString('latin1'))
  return match ? { upload: match[1]!, createdAt: parseInt(match[2]!, 36), number: Number(match[3]) } : undefined
}

export interface Block { id: string; size: number }
export interface BlockList { committed: Block[]; uncommitted: Block[] }

export async function blockList(client: AzureClient, name: BlobName, signal?: AbortSignal): Promise<BlockList> {
  try {
    const list = await client.xml({ container: name.container, key: name.key, query: { comp: 'blocklist', blocklisttype: 'all' }, ...(signal && { signal }) })
    const blocks = (kind: string) => childrenOf(child(list, kind), 'Block').map(b => ({ id: textOf(b, 'Name') ?? '', size: Number(textOf(b, 'Size')) }))
    return { committed: blocks('CommittedBlocks'), uncommitted: blocks('UncommittedBlocks') }
  } catch (e) {
    if (azureCode(e) !== 'BlobNotFound') throw e
    return { committed: [], uncommitted: [] }
  }
}

/** Whether there is a file apart from staged blocks. Files stored with a single request have no committed blocks. */
async function isCommitted(client: AzureClient, name: BlobName, list: BlockList, signal?: AbortSignal): Promise<boolean> {
  if (list.committed.length) return true
  return client.head(name, signal).then(() => true, e => { if (isCode(e, 'not-found')) return false; throw e })
}

/** Makes sure that blocks can be staged for `name`. */
export async function prepareStaging(client: AzureClient, name: BlobName, headers: Record<string, string>, signal?: AbortSignal): Promise<void> {
  const target = { container: name.container, key: name.key, ...(signal && { signal }) }
  let list: BlockList
  try {
    list = await blockList(client, name, signal)
  } catch (e) {
    // A signature may permit writing only.
    if (isCode(e, 'access-denied')) return
    if (!['InvalidBlobType', 'BlobOperationNotSupported'].includes(azureCode(e) ?? '')) throw e
    // Append and page blobs, and files created with the Data Lake API, do not take blocks until they are replaced.
    const lease = headers['x-ms-lease-id']
    await client.send({ ...target, method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob', 'x-ms-lease-id': lease } })
    return
  }
  if (list.uncommitted.every(b => b.id.length === blockId(newUploadId(), 1).length)) return
  // Left behind by another program. They expire after a week and can only be removed earlier together with the file.
  if (await isCommitted(client, name, list, signal)) throw new BackendError('conflict', 'Another program has not finished uploading this file', { path: `/${name.container}/${name.key}` })
  await client.send({ ...target, method: 'DELETE' })
}

export async function commitBlocks(client: AzureClient, name: BlobName, blocks: { from: 'Committed' | 'Uncommitted' | 'Latest'; id: string }[], headers: Record<string, string>, signal?: AbortSignal) {
  return client.send({
    method: 'PUT', container: name.container, key: name.key, query: { comp: 'blocklist' }, timeout: LONG_TIMEOUT, ...(signal && { signal }),
    headers: { ...headers, 'content-type': 'application/xml' },
    body: `<?xml version="1.0" encoding="utf-8"?><BlockList>${blocks.map(b => `<${b.from}>${b.id}</${b.from}>`).join('')}</BlockList>`,
  })
}

/** Drops the staged blocks of `upload`. They cannot be removed separately once the file exists, and then expire after a week. */
export async function discardBlocks(client: AzureClient, name: BlobName, upload: string, signal?: AbortSignal): Promise<void> {
  const list = await blockList(client, name, signal)
  if (!list.uncommitted.length || !list.uncommitted.every(b => parseBlockId(b.id)?.upload === upload) || await isCommitted(client, name, list, signal)) return
  try {
    await client.send({ method: 'DELETE', container: name.container, key: name.key, ...(signal && { signal }) })
  } catch (e) {
    if (!isCode(e, 'not-found')) throw e
  }
}

export interface MultipartSettings { threshold: number; partSize: number; headers(path: string, options: WriteOptions): Record<string, string> }

export function multipartFeature(client: AzureClient, settings: MultipartSettings): MultipartFeature {
  return {
    threshold: settings.threshold,
    minPartSize: MIB,
    maxParts: MAX_BLOCKS,
    parallel: true,
    partSize: size => Math.max(MIB, settings.partSize, Math.ceil(size / MAX_BLOCKS / MIB) * MIB),

    async create(file, options): Promise<MultipartUpload> {
      const headers = settings.headers(file.path, options)
      await prepareStaging(client, blobName(file), headers, options.signal)
      const createdAt = Date.now()
      return { id: newUploadId(createdAt), file: { path: file.path, type: 'file' }, createdAt, state: headers }
    },

    async pending(file, options): Promise<MultipartUpload[]> {
      const { uncommitted } = await blockList(client, blobName(file), options?.signal)
      const uploads = new Map(uncommitted.flatMap(b => { const id = parseBlockId(b.id); return id ? [[id.upload, id.createdAt] as const] : [] }))
      return [...uploads].map(([id, createdAt]) => ({ id, createdAt, file: { path: file.path, type: 'file' as const }, state: settings.headers(file.path, {}) }))
        .sort((a, b) => b.createdAt - a.createdAt)
    },

    async uploadPart(upload, number, source: Readable, part): Promise<UploadedPart> {
      const name = blobName(upload.file), id = blockId(upload.id, number)
      const splitter = new Splitter(source)
      try {
        await sendPiece(client, {
          method: 'PUT', container: name.container, key: name.key, query: { comp: 'block', blockid: id }, ...(part.signal && { signal: part.signal }),
          headers: {
            'x-ms-lease-id': upload.state?.['x-ms-lease-id'],
            'content-md5': part.checksum?.algorithm === 'md5' ? md5Base64(part.checksum.hash) : undefined,
          },
        }, splitter.last(part.size))
      } finally { source.destroy() }
      return { number, size: part.size, etag: id, checksum: { algorithm: 'md5', hash: splitter.md5() } }
    },

    async listParts(upload, options): Promise<UploadedPart[]> {
      const { uncommitted } = await blockList(client, blobName(upload.file), options?.signal)
      return uncommitted.flatMap(b => {
        const id = parseBlockId(b.id)
        return id?.upload === upload.id ? [{ number: id.number, size: b.size, etag: b.id }] : []
      }).sort((a, b) => a.number - b.number)
    },

    async complete(upload, parts, options): Promise<WriteResult> {
      const headers = upload.state ?? {}
      const sorted = [...parts].sort((a, b) => a.number - b.number)
      // `Latest` also finds blocks that were committed by an attempt whose answer got lost.
      const response = await commitBlocks(client, blobName(upload.file), sorted.map(p => ({ from: 'Latest', id: blockId(upload.id, p.number) })), headers, options?.signal)
      return uploadResult(upload.file.path, response, headers, sorted.reduce((sum, p) => sum + p.size, 0))
    },

    abort: (upload, options) => discardBlocks(client, blobName(upload.file), upload.id, options?.signal),
  }
}
