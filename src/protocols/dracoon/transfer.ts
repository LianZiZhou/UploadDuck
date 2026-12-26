import { createHash } from 'node:crypto'
import type { Hash } from 'node:crypto'
import { Readable } from 'node:stream'
import type { Transform } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import type { MultipartFeature, MultipartUpload, PartOptions, PathRef, ReadOptions, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { retry, runOnce, sleep, throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, refOf } from '../../core/util/paths.ts'
import { abortable, bufferStream, emptyStream } from '../../core/util/streams.ts'
import { briefly, checkedUrl, rangeOf } from '../storegate/shared.ts'
import { formatDate, retryOptions, sendOnce } from './api.ts'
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
  readonly #secure: boolean
  readonly #chunkSize: number
  readonly multipart: MultipartFeature

  constructor(http: HttpClient, tree: NodeTree, keys: KeyRing, { direct, secure }: { direct: boolean; secure: boolean }) {
    this.#http = http
    this.#tree = tree
    this.#keys = keys
    this.#direct = direct
    this.#secure = secure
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

  async read(file: PathRef, { offset = 0, length, signal, unverified }: ReadOptions = {}): Promise<Readable> {
    const partial = offset > 0 || length !== undefined
    const { url, node } = await this.#tree.with(refOf(file), signal, async node => {
      if (node.type !== 'file') throw new BackendError('unsupported', 'Only files can be downloaded', { path: file.path })
      if (partial && file.fileId !== undefined && file.fileId !== String(node.id)) throw new BackendError('unsupported', 'The file was replaced on the server, so this part does not belong to the others', { path: file.path })
      if (partial && node.encrypted && !unverified) throw new BackendError('unsupported', 'Encrypted files have to be read completely, because damage is only detected at the end', { path: file.path })
      const { downloadUrl } = await this.#http.json<{ downloadUrl: string }>({ method: 'POST', url: `/nodes/files/${node.id}/downloads`, ...(signal && { signal }) })
      return { url: checkedUrl(downloadUrl, this.#secure, 'DRACOON'), node }
    }).catch(e => {
      if (file.versionId !== undefined && isMissing(e)) throw new BackendError('unsupported', 'Files in the recycle bin cannot be downloaded. Restore the version first.', { path: file.path, cause: e })
      throw e
    })
    if (length === 0) return emptyStream()
    const key = node.encrypted ? await this.#keys.fileKey(node.id, signal) : undefined
    if (key) void this.#tree.roomOf(dirname(node.path), signal).then(room => this.#keys.distributeInBackground(room.id), () => undefined)
    const range = rangeHeader(offset, length)
    const response = await this.#http.request({ url, noAuth: true, allow: [416], ...(range && { headers: { range } }), ...(signal && { signal }) })
    const content = await rangeOf(response, { offset, length, size: node.size, signal })
    return key ? through(content, partial ? decryptRange(key, offset) : decryptStream(key)) : content
  }

  // ---- upload

  async write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal, size } = options
    let upload: Upload | undefined
    try {
      if (options.append) throw new BackendError('unsupported', 'Files cannot be appended to', { path: file.path })
      upload = await this.#open(file, options)
      const parts: UploadedPart[] = []
      const hash = upload.direct || upload.key ? undefined : createHash('md5')
      const send = async (body: Readable | (() => Readable), length: number, offset: number) => {
        parts.push(await this.#send(upload!, parts.length + 1, body, { offset, size: length, ...(signal && { signal }) }))
      }
      const reader = new SourceReader(abortable(source, signal), hash)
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
      const md5 = hash?.digest('hex')
      const result = await this.#complete(upload, parts, signal, md5)
      const { checksum } = result.attributes
      if (md5 && checksum && checksum.hash !== md5) throw new BackendError('checksum-mismatch', 'The server received other content than was sent', { path: file.path })
      return result
    } catch (e) {
      source.destroy()
      if (upload) await briefly(this.#abort(upload.id, AbortSignal.timeout(10_000)))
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
    // Asks the server for the current state of the folder: nothing may be sent in the clear when it is encrypted by now.
    const parent = await this.#tree.resolve(folder, signal)
    const { encrypted } = parent
    if (encrypted) {
      checkEncryptedSize(size ?? 0, file)
      // Fails before any data is sent when there is no key pair.
      await this.#keys.publicKey(signal)
    }
    const request = {
      method: 'POST', url: '/nodes/files/uploads', retries: 0,
      json: {
        parentId: parent.id, name: basename(file.path), ...(size !== undefined && { size }), ...(this.#direct && { directS3Upload: true }),
        ...(modified !== undefined && { timestampModification: formatDate(modified) }), ...(created !== undefined && { timestampCreation: formatDate(created) }),
        ...(previous && attributesOf(previous)), ...fromMetadata(metadata ?? {}),
      },
    }
    const channel = await retry(async () => {
      throwIfAborted(signal)
      const opening = this.#http.json<UploadChannel>(request)
      try { return await untilAborted(opening, signal) } catch (e) {
        // Canceled in this moment, the channel exists although its id has not arrived yet.
        if (signal?.aborted) opening.then(({ uploadId }) => this.#abort(uploadId, AbortSignal.timeout(10_000))).catch(() => undefined)
        throw e
      }
    }, retryOptions(this.#http, signal))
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
    } catch (e) { await briefly(this.#abort(id, AbortSignal.timeout(10_000))); throw e }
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
    const url = checkedUrl(urls.find(u => u.partNumber === number)?.url, this.#secure, 'DRACOON')
    const response = await this.#http.send({ method: 'PUT', url, noAuth: true, body, contentLength: size, ...(signal && { signal }) })
    const etag = response.header('etag')?.replace(/"/g, '')
    if (!etag) throw new BackendError('interoperability', 'The storage did not confirm the uploaded part')
    return etag
  }

  async #sendChunk(upload: Upload, body: Readable | (() => Readable), offset: number, size: number, signal?: AbortSignal): Promise<string> {
    if (!size) return ''
    // Not repeated: when only the answer was lost, the server would append the chunk a second time.
    const stored = await this.#http.json<{ size?: number } | undefined>({
      method: 'POST', ...uploadUrl(upload), body, contentLength: size, retries: 0, ...(signal && { signal }),
      headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${offset}-${offset + size - 1}/${upload.size ?? '*'}` },
    }).catch(e => { throw closed(upload, e) })
    if (stored?.size !== undefined && stored.size !== size) throw new BackendError('interoperability', `The server stored ${stored.size} of ${size} bytes`)
    return ''
  }

  /** Turns the uploaded parts into the current version of the file. `md5` is the checksum of the content, if known. */
  async #complete(upload: Upload, uploaded: UploadedPart[], signal?: AbortSignal, md5?: string): Promise<WriteResult> {
    const { file, key, direct } = upload
    const parts = [...uploaded].sort((a, b) => a.number - b.number)
    const total = parts.reduce((sum, part) => sum + part.size, 0)
    if (upload.size !== undefined && total !== upload.size) throw new BackendError('interoperability', `Only ${total} of ${upload.size} bytes were uploaded`, { path: file.path })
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
      await sendOnce(this.#http, {
        method: 'PUT', url: `${channelUrl(upload.id)}/s3`, json: { ...request, parts: tags.map(({ number, etag }) => ({ partNumber: number, partEtag: etag })) }, ...(signal && { signal }),
      }, async () => (await this.#status(upload.id, signal)).status !== 'transfer')
      node = await this.#wait(upload, signal)
    } else {
      const finish = () => this.#http.json<ApiNode>({ method: 'PUT', ...uploadUrl(upload), json: request, retries: 0, ...(signal && { signal }) }).catch(e => { throw closed(upload, e) })
      node = await runOnce(finish, () => this.#find(upload, md5, signal), retryOptions(this.#http, signal))
    }
    this.#keys.endUpload(upload.id)
    if (node.size !== undefined && node.size !== total) throw new BackendError('interoperability', `The server stored ${node.size} of ${total} bytes`, { path: file.path })
    if (key) {
      // The upload is complete. Whoever is missed here gets the key later, from any client of this user.
      await this.#keys.distribute({ file_id: node.id }, key, signal).catch(e => this.#http.context.log.warn('The file key was not distributed', { reason: toBackendError(e).message }))
    }
    const item = this.#tree.item(node, dirname(file.path))
    return { ref: refOf(item), attributes: item.attributes }
  }

  /** The stored file when it certainly has the content of `upload`: the same file key, or the same checksum. */
  async #find({ file, key }: Upload, md5: string | undefined, signal?: AbortSignal): Promise<ApiNode | undefined> {
    const node = await this.#tree.node({ path: file.path, type: 'file' }, signal)
    const same = key ? (await this.#keys.encryptedKey(node.id, signal)).iv === key.iv.toString('base64') : md5 !== undefined && node.hash?.toLowerCase() === md5
    return same ? node : undefined
  }

  #status(id: string, signal?: AbortSignal): Promise<UploadStatus> { return this.#http.json<UploadStatus>({ url: channelUrl(id), ...(signal && { signal }) }) }

  /** The server assembles the parts in the background. */
  async #wait({ id, file }: Upload, signal?: AbortSignal): Promise<ApiNode> {
    const deadline = Date.now() + COMPLETE_TIMEOUT
    for (let delay = 100; Date.now() < deadline; delay = Math.min(delay * 2, 5000)) {
      const { status, node, errorDetails } = await this.#status(id, signal)
      if (status === 'done') return node ?? this.#tree.node({ path: file.path, type: 'file' }, signal)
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

/** An upload token is not accepted any more. The upload has to begin again, and repeating the request would not help. */
function closed({ token }: Upload, e: unknown): BackendError {
  const error = toBackendError(e)
  return token && error.status === 401 ? new BackendError('not-found', 'The upload does not exist anymore.', { status: 401, cause: e }) : error
}

/** `stream` after `filter`. Both end together. */
function through(stream: Readable, filter: Transform): Readable {
  // A cancellation may come before the caller listens; it still sees the error when it reads.
  filter.on('error', () => undefined).once('close', () => stream.destroy())
  stream.on('error', e => filter.destroy(e))
  return stream.pipe(filter)
}

/** Cuts one stream into consecutive pieces. Each must be read to its end before the next one is taken. */
class SourceReader {
  readonly #source: AsyncIterator<Buffer>
  readonly #hash: Hash | undefined
  #rest: Buffer = Buffer.alloc(0)
  constructor(source: Readable, hash?: Hash) { this.#source = source[Symbol.asyncIterator](); this.#hash = hash }

  /** Lets the source close its file. More data means that the upload would only be the beginning of the file. */
  async finish(): Promise<void> {
    while (!this.#rest.length) {
      const next = await this.#source.next()
      if (next.done) return
      this.#rest = next.value
    }
    throw new BackendError('local-io', 'The file is longer than expected')
  }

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