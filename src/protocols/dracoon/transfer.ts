import { createHash } from 'node:crypto'
import type { Hash } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import type { Transform } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import type { MultipartFeature, MultipartUpload, PartOptions, PathRef, ReadOptions, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { sleep } from '../../core/util/async.ts'
import { basename, dirname, refOf } from '../../core/util/paths.ts'
import { bufferStream, emptyStream, SliceStream } from '../../core/util/streams.ts'
import { formatDate } from './api.ts'
import type { ApiNode, UploadChannel, UploadStatus } from './api.ts'
import { attributesOf, fromMetadata } from './attributes.ts'
import { combineTags, decryptRange, decryptStream, encryptFileKey, encryptPart, generateFileKey, MAX_ENCRYPTED_SIZE } from './crypto.ts'
import type { FileKey } from './crypto.ts'
import { apiError } from './errors.ts'
import type { KeyRing } from './keys.ts'
import { isMissing } from './nodes.ts'
import type { NodeTree } from './nodes.ts'

const MB = 1024 * 1024
/** Limits of S3. They are fine for uploads through the server, too. */
const MIN_PART_SIZE = 5 * MB, MAX_PARTS = 10_000
const COMPLETE_TIMEOUT = 30 * 60_000

interface Upload {
  id: string
  file: PathRef
  /** Parts go directly to the S3 storage of the server. */
  direct: boolean
  /** Allows sending parts to the server without the access token, which could expire in between. */
  token?: string
  size?: number
  key?: FileKey
}

/** Downloads and uploads of file contents. */
export class Transfers {
  readonly #http: HttpClient
  readonly #tree: NodeTree
  readonly #keys: KeyRing
  readonly #direct: boolean
  readonly #chunkSize: number
  readonly multipart: MultipartFeature

  constructor(http: HttpClient, tree: NodeTree, keys: KeyRing, direct: boolean) {
    this.#http = http
    this.#tree = tree
    this.#keys = keys
    this.#direct = direct
    const { options } = http.context
    this.#chunkSize = Math.max(MIN_PART_SIZE, options.getNumber('dracoon.upload.multipart.chunksize', 10 * MB))
    this.multipart = {
      threshold: Math.max(MIN_PART_SIZE, options.getNumber('dracoon.upload.multipart.threshold', 100 * MB)),
      minPartSize: MIN_PART_SIZE, maxParts: MAX_PARTS,
      // Without S3 the server appends chunks to a single file.
      parallel: direct,
      partSize: size => this.#partSize(size),
      create: (file, o) => this.#create(file, o),
      uploadPart: async (upload, number, source, part) => this.#send(await this.#restore(upload, part.signal), number, source, part),
      complete: async (upload, parts, o = {}) => this.#complete(await this.#restore(upload, o.signal), parts, o.signal),
      abort: (upload, o = {}) => this.#abort(upload.id, o.signal),
    }
  }

  #partSize(size: number): number { return Math.max(this.#chunkSize, Math.ceil(size / MAX_PARTS / MB) * MB) }

  // ---- download

  async read(file: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
    const ref = refOf(file)
    const { url, node } = await this.#tree.with(ref, signal, async node => {
      if (node.type !== 'file') throw new BackendError('unsupported', 'Only files can be downloaded', { path: file.path })
      const { downloadUrl } = await this.#http.json<{ downloadUrl: string }>({ method: 'POST', url: `/nodes/files/${node.id}/downloads`, ...(signal && { signal }) })
      return { url: downloadUrl, node }
    }).catch(e => {
      if (file.versionId !== undefined && isMissing(e)) throw new BackendError('unsupported', 'Files in the recycle bin cannot be downloaded. Restore the version first.', { path: file.path, cause: e })
      throw e
    })
    if (length === 0) return emptyStream()
    const key = node.encrypted ? await this.#keys.fileKey(node.id, signal) : undefined
    if (key) void this.#tree.roomOf(dirname(node.path), signal).then(room => this.#keys.distributeInBackground(room.id), () => undefined)
    const range = rangeHeader(offset, length)
    const response = await this.#http.request({ url, noAuth: true, allow: [416], ...(range && { headers: { range } }), ...(signal && { signal }) })
    if (response.status === 416) { await response.discard(); return emptyStream() }
    const filters = [
      ...(range && response.status !== 206 ? [new SliceStream(offset, length)] : []),
      ...(key ? [range ? decryptRange(key, offset) : decryptStream(key)] : []),
    ]
    return contents(response.body, filters, signal)
  }

  // ---- upload

  async write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal, size } = options
    let upload: Upload | undefined
    try {
      if (options.append) throw new BackendError('unsupported', 'Files cannot be appended to', { path: file.path })
      upload = await this.#open(file, options)
      const parts: UploadedPart[] = []
      const md5 = upload.direct || upload.key ? undefined : createHash('md5')
      const send = async (body: Readable | (() => Readable), length: number, offset: number) => {
        parts.push(await this.#send(upload!, parts.length + 1, body, { offset, size: length, ...(signal && { signal }) }))
      }
      const reader = new SourceReader(source, md5)
      let offset = 0
      if (size !== undefined) {
        for (const step = this.#partSize(size); offset < size; offset += step) await send(reader.take(Math.min(step, size - offset)), Math.min(step, size - offset), offset)
        await reader.finish()
      } else {
        // The storage has to know the size of a part in advance, so parts are kept in memory. They grow to stay below the
        // maximum number of parts: 10 MB each up to 10 GB, 80 MB at 100 GB.
        for (;;) {
          const chunk = await reader.buffer(this.#chunkSize * 2 ** Math.floor(parts.length / 1000))
          if (!chunk.length) break
          await send(() => bufferStream(chunk), chunk.length, offset)
          offset += chunk.length
        }
      }
      const result = await this.#complete(upload, parts, signal)
      const { checksum } = result.attributes
      if (md5 && checksum && checksum.hash !== md5.digest('hex')) throw new BackendError('checksum-mismatch', 'The server received other content than was sent', { path: file.path })
      return result
    } catch (e) {
      source.destroy()
      if (upload) await this.#abort(upload.id).catch(() => undefined)
      throw signal?.aborted ? new BackendError('canceled') : toBackendError(e)
    }
  }

  /** Creates the upload channel. */
  async #open(file: PathRef, options: WriteOptions): Promise<Upload> {
    const { signal, size, modified, created, metadata } = options
    const folder: PathRef = { path: dirname(file.path), type: 'directory' }
    if (folder.path === '/') throw new BackendError('unsupported', 'Files can only be uploaded to a data room', { path: file.path })
    // A new version does not inherit the attributes of the previous one.
    const previous = options.exists ? await this.#tree.node({ path: file.path, type: 'file' }, signal).catch(e => { if (isMissing(e)) return undefined; throw e }) : undefined
    const { channel, encrypted } = await this.#tree.with(folder, signal, async parent => {
      if (parent.encrypted) {
        checkEncryptedSize(size ?? 0, file)
        // Fails before any data is sent when there is no key pair.
        await this.#keys.publicKey(signal)
      }
      const channel = await this.#http.json<UploadChannel>({
        method: 'POST', url: '/nodes/files/uploads', ...(signal && { signal }),
        json: {
          parentId: parent.id, name: basename(file.path), ...(size !== undefined && { size }), ...(this.#direct && { directS3Upload: true }),
          ...(modified !== undefined && { timestampModification: formatDate(modified) }), ...(created !== undefined && { timestampCreation: formatDate(created) }),
          ...(previous && attributesOf(previous)), ...fromMetadata(metadata ?? {}),
        },
      })
      return { channel, encrypted: parent.encrypted }
    })
    return { id: channel.uploadId, file: refOf(file), direct: this.#direct, ...(channel.token && { token: channel.token }), ...(size !== undefined && { size }), ...(encrypted && { key: generateFileKey() }) }
  }

  async #create(file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
    const { id, direct, token, size, key } = await this.#open(file, options)
    try {
      const stored = key && await this.#keys.startUpload(id, key, options.signal)
      return {
        id, file: refOf(file), createdAt: Date.now(),
        state: { ...(direct ? { direct: 'true' } : token && { token }), ...(size !== undefined && { size: String(size) }), ...(stored && { key: stored }) },
      }
    } catch (e) { await this.#abort(id).catch(() => undefined); throw e }
  }

  async #restore({ id, file, state = {} }: MultipartUpload, signal?: AbortSignal): Promise<Upload> {
    return {
      id, file, direct: state.direct === 'true', ...(state.token && { token: state.token }), ...(state.size !== undefined && { size: Number(state.size) }),
      ...(state.key && { key: await this.#keys.uploadKey(id, state.key, signal) }),
    }
  }

  /** Sends one part. In encrypted rooms `etag` also carries the authentication code of the part. */
  async #send(upload: Upload, number: number, source: Readable | (() => Readable), { offset, size, signal }: PartOptions): Promise<UploadedPart> {
    const { key } = upload
    if (key) checkEncryptedSize(offset + size, upload.file)
    let encrypting: ReturnType<typeof encryptPart> | undefined
    const encrypt = (data: Readable): Readable => {
      if (!key) return data
      const stream = encrypting = encryptPart(key, number, offset)
      pipeline(data, stream).catch(() => undefined)
      return stream
    }
    const body = typeof source === 'function' ? () => encrypt(source()) : encrypt(source)
    const etag = upload.direct ? await this.#sendDirect(upload, number, body, size, signal) : await this.#sendChunk(upload, body, offset, size, signal)
    // Without content there is nothing to authenticate.
    if (!encrypting || !size) return { number, size, ...(etag && { etag }) }
    if (!encrypting.tag) await finished(encrypting)
    return { number, size, etag: `${etag} ${encrypting.tag!.toString('base64')}` }
  }

  async #sendDirect(upload: Upload, number: number, body: Readable | (() => Readable), size: number, signal?: AbortSignal): Promise<string> {
    const { urls } = await this.#http.json<{ urls: { url: string; partNumber: number }[] }>({
      method: 'POST', url: `${channelUrl(upload.id)}/s3_urls`, json: { size, firstPartNumber: number, lastPartNumber: number }, ...(signal && { signal }),
    })
    const url = urls.find(u => u.partNumber === number)?.url
    if (!url) throw new BackendError('interoperability', 'The server did not return an upload URL')
    const response = await this.#http.send({ method: 'PUT', url, noAuth: true, body, contentLength: size, ...(signal && { signal }) })
    const etag = response.header('etag')?.replace(/"/g, '')
    if (!etag) throw new BackendError('interoperability', 'The storage did not confirm the uploaded part')
    return etag
  }

  async #sendChunk(upload: Upload, body: Readable | (() => Readable), offset: number, size: number, signal?: AbortSignal): Promise<string> {
    if (!size) return ''
    const stored = await this.#http.json<{ size?: number } | undefined>({
      method: 'POST', ...uploadUrl(upload), body, contentLength: size, ...(signal && { signal }),
      headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${offset}-${offset + size - 1}/${upload.size ?? '*'}` },
    })
    if (stored?.size !== undefined && stored.size < size) throw new BackendError('interoperability', `The server stored ${stored.size} of ${size} bytes`)
    return ''
  }

  /** Turns the uploaded parts into the current version of the file. */
  async #complete(upload: Upload, uploaded: UploadedPart[], signal?: AbortSignal): Promise<WriteResult> {
    const { file, key, direct } = upload
    const parts = [...uploaded].sort((a, b) => a.number - b.number)
    // The storage cannot complete an upload without parts.
    if (direct && !parts.length) parts.push(await this.#send(upload, 1, emptyStream, { offset: 0, size: 0, ...(signal && { signal }) }))
    const tags = parts.map(({ number, size, etag = '' }) => ({ number, size, etag: etag.split(' ')[0]!, tag: Buffer.from(etag.split(' ')[1] ?? '', 'base64') }))
    if (key) key.tag = combineTags(key, tags.filter(part => part.size > 0))
    const request = {
      resolutionStrategy: 'overwrite', keepShareLinks: this.#http.context.options.getBoolean('dracoon.upload.sharelinks.keep', true), fileName: basename(file.path),
      ...(key && { fileKey: encryptFileKey(key, await this.#keys.publicKey(signal)) }),
    }
    let node: ApiNode
    if (direct) {
      await this.#http.send({
        method: 'PUT', url: `${channelUrl(upload.id)}/s3`, json: { ...request, parts: tags.map(({ number, etag }) => ({ partNumber: number, partEtag: etag })) }, ...(signal && { signal }),
      })
      node = await this.#wait(upload.id, signal)
    } else node = await this.#http.json<ApiNode>({ method: 'PUT', ...uploadUrl(upload), json: request, ...(signal && { signal }) })
    this.#keys.endUpload(upload.id)
    if (key) {
      // The upload is complete. Whoever is missed here gets the key later, from any client of this user.
      await this.#keys.distribute({ file_id: node.id }, key, signal).catch(e => this.#http.context.log.warn('The file key was not distributed', { reason: toBackendError(e).message }))
    }
    const item = this.#tree.item(node, dirname(file.path))
    return { ref: refOf(item), attributes: item.attributes }
  }

  /** The server assembles the parts in the background. */
  async #wait(id: string, signal?: AbortSignal): Promise<ApiNode> {
    const deadline = Date.now() + COMPLETE_TIMEOUT
    for (let delay = 100; Date.now() < deadline; delay = Math.min(delay * 2, 5000)) {
      const { status, node, errorDetails } = await this.#http.json<UploadStatus>({ url: channelUrl(id), ...(signal && { signal }) })
      if (status === 'done' && node) return node
      if (status === 'error') throw apiError(errorDetails ?? {}, errorDetails?.code ?? 500)
      await sleep(delay, signal)
    }
    throw new BackendError('connection-timeout', 'The server did not finish the upload in time')
  }

  async #abort(id: string, signal?: AbortSignal): Promise<void> {
    this.#keys.endUpload(id)
    await this.#http.send({ method: 'DELETE', url: channelUrl(id), ...(signal && { signal }) }).catch(e => { if (!isMissing(e)) throw e })
  }
}

function checkEncryptedSize(size: number, file: PathRef): void {
  if (size > MAX_ENCRYPTED_SIZE) throw new BackendError('invalid-argument', 'Files in encrypted data rooms are limited to 64 GB', { path: file.path })
}

function channelUrl(id: string): string { return `/nodes/files/uploads/${encodeURIComponent(id)}` }
/** Older servers have no upload tokens. */
function uploadUrl({ id, token }: Upload): { url: string; noAuth: boolean } {
  return token ? { url: `/uploads/${encodeURIComponent(token)}`, noAuth: true } : { url: channelUrl(id), noAuth: false }
}

/** The body after all filters. Failures of the connection surface as BackendError. */
function contents(body: Readable, filters: Transform[], signal?: AbortSignal): Readable {
  const streams: Readable[] = [body, ...(filters.length ? filters : [new PassThrough()])]
  const out = streams.at(-1)!
  // A cancellation may come before the caller listens; it still sees the error when it reads.
  out.on('error', () => undefined)
  for (const [i, stream] of streams.slice(0, -1).entries()) {
    stream.on('error', e => out.destroy(signal?.aborted ? new BackendError('canceled') : toBackendError(e, { fallback: 'connection-lost' })))
    stream.pipe(streams[i + 1] as Transform)
  }
  out.once('close', () => { for (const stream of streams) stream.destroy() })
  return out
}

/** Cuts one stream into consecutive pieces. Each must be read to its end before the next one is taken. */
class SourceReader {
  readonly #source: AsyncIterator<Buffer>
  readonly #hash: Hash | undefined
  #rest: Buffer = Buffer.alloc(0)
  constructor(source: Readable, hash?: Hash) { this.#source = source[Symbol.asyncIterator](); this.#hash = hash }

  /** Lets the source close its file. */
  async finish(): Promise<void> { if (!(await this.#source.next()).done) await this.#source.return?.() }

  /** Exactly `size` bytes. */
  take(size: number): Readable { return Readable.from(this.#read(size), { objectMode: false }) }

  /** Up to `size` bytes, less only at the end of the source. */
  async buffer(size: number): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of this.#read(size, true)) chunks.push(chunk)
    return Buffer.concat(chunks)
  }

  async *#read(size: number, open = false): AsyncGenerator<Buffer> {
    for (let left = size; left > 0;) {
      if (!this.#rest.length) {
        const next = await this.#source.next()
        if (next.done && open) return
        if (next.done) throw new BackendError('local-io', 'The file is shorter than expected')
        this.#rest = next.value
      }
      const chunk = this.#rest.subarray(0, left)
      this.#rest = this.#rest.subarray(chunk.length)
      left -= chunk.length
      this.#hash?.update(chunk)
      yield chunk
    }
  }
}