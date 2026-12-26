import { randomInt } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { MultipartFeature, MultipartUpload, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import { blobName, LONG_TIMEOUT, sibling } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { copyBlob } from './copy.ts'
import { copyPosixAcl, renamePath } from './datalake.ts'
import { azureCode, isCode } from './errors.ts'
import { md5Base64 } from './properties.ts'
import { Splitter, sendPiece, uploadResult } from './transfer.ts'

export const MAX_BLOCKS = 50_000
const MIB = 1024 * 1024

/**
 * Block ids are `ud<random>-<number>` before Base64: they depend only on upload and part number, so that a part can be
 * sent again, and they tell which staged blocks belong together. All ids of a blob need the same length; 36 characters are
 * what the SDKs of Microsoft use.
 */
const BLOCK_ID = /^(ud[0-9a-z]{27})-(\d{6})$/

export function newUploadId(): string { return 'ud' + Array.from({ length: 27 }, () => randomInt(36).toString(36)).join('') }
export function blockId(upload: string, number: number): string {
  return Buffer.from(`${upload}-${String(number).padStart(6, '0')}`).toString('base64')
}
function parseBlockId(id: string): { upload: string; number: number } | undefined {
  const match = BLOCK_ID.exec(Buffer.from(id, 'base64').toString('latin1'))
  return match ? { upload: match[1]!, number: Number(match[2]) } : undefined
}

export interface Block { id: string; size: number }
export interface BlockList { committed: Block[]; uncommitted: Block[] }
/** Header of requests to a blob with a lease. */
export const leaseHeader = (headers: Record<string, string> = {}): Record<string, string> => { const lease = headers['x-ms-lease-id']; return lease ? { 'x-ms-lease-id': lease } : {} }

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

async function exists(client: AzureClient, name: BlobName, signal?: AbortSignal): Promise<boolean> { return (await client.head(name, signal, [404])).status !== 404 }

/**
 * Where to stage the blocks for `name`: usually the blob itself. Append and page blobs and files written with the Data Lake API
 * take no blocks, and blocks of another program can have ids that rule out ours. The new content then waits under a name of
 * its own, so that nothing is lost before it is complete.
 */
export async function stagingName(client: AzureClient, name: BlobName, upload: string, hierarchical: boolean, signal?: AbortSignal): Promise<BlobName> {
  let list: BlockList
  try {
    list = await blockList(client, name, signal)
  } catch (e) {
    // A signature may permit writing only.
    if (isCode(e, 'access-denied')) return name
    if (!['InvalidBlobType', 'BlobOperationNotSupported'].includes(azureCode(e) ?? '')) throw e
    return sibling(name, upload)
  }
  if (list.uncommitted.some(b => b.id.length !== blockId(upload, 1).length)) return sibling(name, upload)
  // Nothing tells whether a file without blocks was stored with one request or with the Data Lake API.
  return hierarchical && !list.committed.length && !list.uncommitted.length && await exists(client, name, signal) ? sibling(name, upload) : name
}

/** Puts the complete blob `staged` in the place of `name`. */
export async function publishBlob(client: AzureClient, staged: BlobName, name: BlobName, hierarchical: boolean, signal?: AbortSignal): Promise<HttpResponse> {
  try {
    if (hierarchical) {
      await copyPosixAcl(client, name, staged, signal)
      await renamePath(client, staged, name, { folder: false, overwrite: true, ...(signal && { signal }) })
    } else await copyBlob(client, staged, name, { overwrite: true, ...(signal && { signal }) })
  } catch (e) {
    const error = toBackendError(e)
    throw new BackendError(error.code, `The uploaded file could not replace the existing one and is now called ${staged.key}: ${error.message}`, { path: `/${name.container}/${name.key}`, cause: e })
  }
  if (!hierarchical) {
    await client.remove({ ...staged, ...(signal && { signal }) }).catch(e => {
      const error = toBackendError(e)
      throw new BackendError(error.code, `The upload is complete, but its temporary copy ${staged.key} could not be deleted: ${error.message}`, { path: `/${name.container}/${name.key}`, cause: e })
    })
  }
  return client.head(name, signal)
}

/** `check` looks for the result after a lost answer; needed when `headers` contain a condition that only holds once. */
export async function commitBlocks(client: AzureClient, name: BlobName, blocks: { from: 'Committed' | 'Uncommitted' | 'Latest'; id: string }[], headers: Record<string, string>, signal?: AbortSignal, check?: () => Promise<HttpResponse | undefined>): Promise<HttpResponse> {
  const request = {
    method: 'PUT', container: name.container, key: name.key, query: { comp: 'blocklist' }, timeout: LONG_TIMEOUT, ...(signal && { signal }),
    headers: { ...headers, 'content-type': 'application/xml' },
    body: `<?xml version="1.0" encoding="utf-8"?><BlockList>${blocks.map(b => `<${b.from}>${b.id}</${b.from}>`).join('')}</BlockList>`,
  }
  return check ? client.once(request, check) : client.send(request)
}

/** Assembles the blocks staged at `staged` to the file `name`. */
export async function storeBlocks(client: AzureClient, staged: BlobName, name: BlobName, ids: string[], headers: Record<string, string>, hierarchical: boolean, signal?: AbortSignal): Promise<HttpResponse> {
  // `Latest` also finds blocks that were committed by an attempt whose answer got lost.
  const blocks = ids.map(id => ({ from: 'Latest' as const, id }))
  if (staged.key === name.key) return commitBlocks(client, name, blocks, headers, signal)
  // The lease belongs to the file that is replaced.
  const { 'x-ms-lease-id': _lease, ...rest } = headers
  await commitBlocks(client, staged, blocks, rest, signal)
  return publishBlob(client, staged, name, hierarchical, signal)
}

/** Drops the staged blocks of `upload`. They cannot be removed separately once the file exists, and then expire after a week. */
export async function discardBlocks(client: AzureClient, name: BlobName, upload: string, signal?: AbortSignal): Promise<void> {
  const list = await blockList(client, name, signal)
  if (list.committed.length || !list.uncommitted.length || !list.uncommitted.every(b => parseBlockId(b.id)?.upload === upload) || await exists(client, name, signal)) return
  try {
    // A file that somebody else completes in this moment is newer than the condition allows.
    await client.remove({ ...name, headers: { 'if-unmodified-since': new Date(Date.now() - 3_600_000).toUTCString() }, ...(signal && { signal }) })
  } catch (e) {
    if (!isCode(e, 'not-found', 'conflict')) throw e
  }
}

export interface MultipartSettings { threshold: number; partSize: number; hierarchical: boolean; headers(path: string, options: WriteOptions): Record<string, string> }

/** What an upload has to remember: the headers for the finished blob, and the name for the blocks when it is not that of the file. */
interface State { headers: Record<string, string>; staged?: string }
const stateOf = (upload: MultipartUpload): State => JSON.parse(upload.state?.azure ?? '{"headers":{}}') as State
function stagedName(upload: MultipartUpload): BlobName {
  const name = blobName(upload.file), { staged } = stateOf(upload)
  return staged === undefined ? name : { container: name.container, key: staged }
}

export function multipartFeature(client: AzureClient, settings: MultipartSettings): MultipartFeature {
  return {
    threshold: settings.threshold,
    minPartSize: MIB,
    maxParts: MAX_BLOCKS,
    parallel: true,
    partSize: size => Math.max(MIB, settings.partSize, Math.ceil(size / MAX_BLOCKS / MIB) * MIB),

    async create(file, options): Promise<MultipartUpload> {
      const headers = settings.headers(file.path, options), id = newUploadId(), name = blobName(file)
      const { key } = await stagingName(client, name, id, settings.hierarchical, options.signal)
      const state: State = { headers, ...(key !== name.key && { staged: key }) }
      return { id, file: { path: file.path, type: 'file' }, createdAt: Date.now(), state: { azure: JSON.stringify(state) } }
    },

    async uploadPart(upload, number, source: Readable, part): Promise<UploadedPart> {
      const name = stagedName(upload), id = blockId(upload.id, number)
      const splitter = new Splitter(source, part.signal)
      try {
        await sendPiece(client, {
          method: 'PUT', container: name.container, key: name.key, query: { comp: 'block', blockid: id }, ...(part.signal && { signal: part.signal }),
          headers: {
            ...(name.key === blobName(upload.file).key && leaseHeader(stateOf(upload).headers)),
            'content-md5': part.checksum?.algorithm === 'md5' ? md5Base64(part.checksum.hash) : undefined,
          },
        }, splitter.last(part.size))
      } finally { source.destroy() }
      return { number, size: part.size, etag: id, checksum: { algorithm: 'md5', hash: splitter.md5() } }
    },

    async listParts(upload, options): Promise<UploadedPart[]> {
      const { uncommitted } = await blockList(client, stagedName(upload), options?.signal)
      return uncommitted.flatMap(b => {
        const id = parseBlockId(b.id)
        return id?.upload === upload.id ? [{ number: id.number, size: b.size, etag: b.id }] : []
      }).sort((a, b) => a.number - b.number)
    },

    async complete(upload, parts, options): Promise<WriteResult> {
      const { headers } = stateOf(upload), staged = stagedName(upload), name = blobName(upload.file)
      const sorted = [...parts].sort((a, b) => a.number - b.number)
      const response = await storeBlocks(client, staged, name, sorted.map(p => blockId(upload.id, p.number)), headers, settings.hierarchical, options?.signal)
      return uploadResult(upload.file.path, response, headers, sorted.reduce((sum, p) => sum + p.size, 0))
    },

    abort: (upload, options) => discardBlocks(client, stagedName(upload), upload.id, options?.signal),
  }
}
