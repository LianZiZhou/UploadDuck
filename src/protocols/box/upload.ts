import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import type { Readable, TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { PathRef, RemoteItem } from '../../core/contracts/item.ts'
import type { MultipartFeature, MultipartUpload, OpOptions, PartOptions, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/session.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep } from '../../core/util/async.ts'
import { basename, dirname, refOf } from '../../core/util/paths.ts'
import { abortable, bufferStream, chunked, readAll } from '../../core/util/streams.ts'
import { boxError, errorBody, isBoxUrl, LONG_TIMEOUT, UPLOAD_URL } from './client.ts'
import type { BoxClient } from './client.ts'
import type { IdResolver } from './ids.ts'
import { isMissing } from './ids.ts'
import { checkName, formatTime, toItem } from './items.ts'
import { setMetadata } from './metadata.ts'
import { ITEM_FIELDS } from './types.ts'
import type { BoxItem, BoxPage, BoxPart, BoxUploadSession } from './types.ts'

/** Largest file that a single request may carry; upload sessions in turn start at 20 MB. */
const DIRECT_LIMIT = 50_000_000
const PART_SIZE = 8 * 1024 * 1024
const MAX_PARTS = 10_000
/** How long Box may take to assemble the parts of a file. */
const COMMIT_DEADLINE = 30 * 60_000
/** The parts are on the server; losing them to a short failure would mean to send everything again. */
const COMMIT_RETRIES = 5

/** Where a file goes: into a folder, or on top of an existing file as its new version. */
interface Target { name: string; folder: string; existing?: { id: string; etag?: string } }

const asBase64 = (hex: string): string => Buffer.from(hex, 'hex').toString('base64')

/** Wraps the file into its multipart/form-data envelope and calculates the SHA-1 of the content on the way. */
class FormStream extends Transform {
  readonly #hash = createHash('sha1')
  readonly #tail: Buffer
  readonly #size: number
  #bytes = 0
  sha1 = ''
  constructor(head: Buffer, tail: Buffer, size: number) { super(); this.#tail = tail; this.#size = size; this.push(head) }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.#hash.update(chunk)
    this.#bytes += chunk.length
    done(null, chunk)
  }
  override _flush(done: TransformCallback): void {
    if (this.#bytes !== this.#size) return done(wrongSize(this.#size, this.#bytes))
    this.sha1 = this.#hash.digest('hex')
    done(null, this.#tail)
  }
}

const wrongSize = (expected: number, actual: number): BackendError => new BackendError('interoperability', `Expected ${expected} bytes to upload, got ${actual}`)

/** SHA-1 over parts that arrive out of order. Parts that wait for their predecessors stay in memory. */
class OrderedHash {
  readonly #hash = createHash('sha1')
  readonly #waiting = new Map<number, Buffer>()
  #next = 0
  #digest: string | undefined
  add(offset: number, data: Buffer): void {
    if (offset >= this.#next) this.#waiting.set(offset, data)
    for (let part = this.#waiting.get(this.#next); part; part = this.#waiting.get(this.#next)) {
      this.#waiting.delete(this.#next)
      this.#hash.update(part)
      this.#next += part.length
    }
  }
  digest(size: number): string | undefined {
    if (this.#next === size) this.#digest ??= this.#hash.digest('hex')
    return this.#digest
  }
}

export class BoxUploads {
  readonly #client: BoxClient
  readonly #ids: IdResolver
  /** Uploads whose caller did not provide the SHA-1 of the file. */
  readonly #hashes = new Map<string, OrderedHash>()

  constructor(client: BoxClient, ids: IdResolver) { this.#client = client; this.#ids = ids }

  readonly multipart: MultipartFeature = {
    threshold: DIRECT_LIMIT,
    // Box prescribes the part size of each upload (`MultipartUpload.partSize`). Two parts of this size reach the 20 MB minimum.
    minPartSize: 10_000_000, maxParts: MAX_PARTS, partMultiple: 'equal', parallel: true, checksum: 'sha1',
    partSize: size => Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS)),
    create: (file, options) => this.#create(file, options),
    uploadPart: (upload, number, source, part) => this.#uploadPart(upload, number, source, part),
    listParts: (upload, options) => this.#listParts(upload, options),
    complete: (upload, parts, options) => this.#complete(upload, parts, options),
    abort: (upload, options) => this.#abort(upload, options),
  }

  async write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    if (options.size === undefined) return this.#spool(file, source, options)
    return options.size > DIRECT_LIMIT ? this.#writeParts(file, source, options, options.size) : this.#writeDirect(file, source, options, options.size)
  }

  /** Box wants to know the size before the first byte, so streams of unknown size take a detour through a temporary file. */
  async #spool(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const folder = await mkdtemp(join(tmpdir(), 'uploadduck-'))
    let spooled: Readable | undefined
    try {
      const path = join(folder, 'upload')
      const hash = createHash('sha1')
      let size = 0
      await pipeline(source, async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) { size += chunk.length; hash.update(chunk); yield chunk }
      }, createWriteStream(path), { ...(options.signal && { signal: options.signal }) })
      spooled = createReadStream(path)
      return await this.write(file, spooled, { ...options, size, checksum: { algorithm: 'sha1', hash: hash.digest('hex') } })
    } catch (e) {
      throw toBackendError(e)
    } finally {
      spooled?.destroy()
      await rm(folder, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  /** Asks Box whether the file is acceptable before any content is sent; this also reveals an existing file. */
  async #target(file: PathRef, size: number, signal?: AbortSignal): Promise<Target> {
    const name = basename(file.path)
    checkName(name, file.path)
    const { id: folder, result } = await this.#ids.inFolder({ path: dirname(file.path), type: 'directory' }, async id => {
      // The size is a 32-bit number here; creating an upload session checks larger ones.
      const json = { name, parent: { id }, ...(size < 2 ** 31 && { size }) }
      const response = await this.#client.request({ method: 'OPTIONS', url: '/files/content', json, allow: [409], ...(signal && { signal }) })
      const body = await errorBody(response)
      if (response.ok) return undefined
      // One conflicting file is reported as an object, folders as a list.
      const conflict = [body?.context_info?.conflicts ?? []].flat()[0]
      if (body?.code !== 'item_name_in_use') throw boxError(409, body)
      return conflict ?? this.#ids.find(file.path, signal)
    }, signal)
    if (!result) return { name, folder }
    if (result.type !== 'file') throw new BackendError('conflict', 'A folder with the same name already exists', { path: file.path })
    return { name: result.name ?? name, folder, existing: { id: result.id, ...(result.etag && { etag: result.etag }) } }
  }

  async #writeDirect(file: PathRef, source: Readable, options: WriteOptions, size: number): Promise<WriteResult> {
    const { signal } = options
    const target = await this.#target(file, size, signal)
    const boundary = `uploadduck-${randomUUID()}`
    const attributes = { name: target.name, ...(!target.existing && { parent: { id: target.folder } }), ...times(options, !target.existing) }
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="attributes"\r\n\r\n${JSON.stringify(attributes)}\r\n`
      + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="file"\r\nContent-Type: application/octet-stream\r\n\r\n`)
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
    const form = new FormStream(head, tail, size)
    pipeline(source, form).catch(() => { /* reported by the request that reads the form */ })
    try {
      const { entries } = await this.#client.json<BoxPage<BoxItem>>({
        method: 'POST', url: `${UPLOAD_URL}/files/${target.existing ? `${target.existing.id}/` : ''}content`, query: { fields: ITEM_FIELDS },
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          // Despite its name the header carries a SHA-1.
          'content-md5': sha1Of(options), 'if-match': target.existing?.etag,
        },
        body: form, contentLength: head.length + size + tail.length, ...(signal && { signal }),
      })
      return await this.#stored(file, entries[0], form.sha1, options.metadata, signal)
    } finally {
      form.destroy()
    }
  }

  async #writeParts(file: PathRef, source: Readable, options: WriteOptions, size: number): Promise<WriteResult> {
    const upload = await this.#create(file, options)
    try {
      const parts: UploadedPart[] = []
      let offset = 0
      for await (const data of chunked(abortable(source, options.signal), upload.partSize!)) {
        if (offset + data.length > size) throw wrongSize(size, offset + data.length)
        parts.push(await this.#uploadPart(upload, parts.length + 1, bufferStream(data), { offset, size: data.length, ...(options.signal && { signal: options.signal }) }))
        offset += data.length
      }
      if (offset !== size) throw wrongSize(size, offset)
      return await this.#complete(upload, parts, options)
    } catch (e) {
      await this.#abort(upload).catch(() => { /* the session expires after seven days */ })
      throw options.signal?.aborted ? new BackendError('canceled') : toBackendError(e)
    }
  }

  async #create(file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
    const { size, signal, metadata } = options
    if (size === undefined) throw new BackendError('invalid-argument', 'The size of the file has to be known')
    const { existing, folder, name } = await this.#target(file, size, signal)
    const session = await this.#client.create<BoxUploadSession>({
      method: 'POST', url: `${UPLOAD_URL}/files/${existing ? `${existing.id}/` : ''}upload_sessions`,
      json: { file_size: size, file_name: name, ...(!existing && { folder_id: folder }) }, ...(signal && { signal }),
    }, late => this.#client.send({ method: 'DELETE', url: sessionUrl(late), retries: 0 }))
    const url = sessionUrl(session)
    const sha1 = sha1Of(options)
    if (!sha1) this.#hashes.set(session.id, new OrderedHash())
    return {
      id: session.id, file, createdAt: Date.now(), partSize: session.part_size,
      state: {
        url, size: String(size), attributes: JSON.stringify(times(options, !existing)),
        ...(sha1 && { sha1 }), ...(existing && { fileId: existing.id }), ...(existing?.etag && { etag: existing.etag }),
        ...(metadata && { metadata: JSON.stringify(metadata) }),
      },
    }
  }

  async #uploadPart(upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart> {
    const { offset, size, signal } = part
    // The digest precedes the content, therefore the part is read completely.
    const data = await readAll(abortable(source, signal), size + 1).catch(e => { throw toBackendError(e) })
    if (data.length !== size) throw wrongSize(size, data.length)
    this.#hashes.get(upload.id)?.add(offset, data)
    const sha1 = part.checksum?.algorithm === 'sha1' ? part.checksum.hash.toLowerCase() : createHash('sha1').update(data).digest('hex')
    const response = await this.#client.request({
      method: 'PUT', url: upload.state!.url!, body: data, allow: [409], ...(signal && { signal }),
      headers: { digest: `sha=${asBase64(sha1)}`, 'content-range': `bytes ${offset}-${offset + size - 1}/${upload.state!.size}`, 'content-type': 'application/octet-stream' },
    })
    let id: string
    if (response.ok) {
      id = (await response.json<{ part: BoxPart }>()).part.part_id
    } else {
      const body = await errorBody(response)
      // An earlier attempt reached Box although its response got lost.
      const stored = (await this.#parts(upload, signal)).find(p => p.offset === offset && p.size === size && p.sha1?.toLowerCase() === sha1)
      if (!stored) throw boxError(409, body)
      id = stored.part_id
    }
    return { number, size, etag: id, checksum: { algorithm: 'sha1', hash: sha1 } }
  }

  async #parts(upload: MultipartUpload, signal?: AbortSignal): Promise<BoxPart[]> {
    const parts: BoxPart[] = []
    for await (const page of this.#client.offsets<BoxPart>(`${upload.state!.url}/parts`, {}, 1000, signal)) parts.push(...page)
    return parts
  }

  async #listParts(upload: MultipartUpload, options?: OpOptions): Promise<UploadedPart[]> {
    return (await this.#parts(upload, options?.signal)).map(p => ({
      number: p.offset / upload.partSize! + 1, size: p.size, etag: p.part_id,
      ...(p.sha1 && { checksum: { algorithm: 'sha1' as const, hash: p.sha1.toLowerCase() } }),
    })).sort((a, b) => a.number - b.number)
  }

  async #complete(upload: MultipartUpload, parts: UploadedPart[], options?: OpOptions): Promise<WriteResult> {
    const { state = {}, file } = upload
    const signal = options?.signal
    const sha1 = state.sha1 ?? this.#hashes.get(upload.id)?.digest(Number(state.size))
    if (!sha1) throw new BackendError('unsupported', 'The upload cannot be completed because the checksum of the file is unknown. Upload the file again.', { path: file.path })
    const metadata = state.metadata === undefined ? undefined : JSON.parse(state.metadata) as Record<string, string>
    const body = {
      parts: [...parts].sort((a, b) => a.number - b.number).map(p => ({ part_id: p.etag, offset: (p.number - 1) * upload.partSize!, size: p.size, ...(p.checksum && { sha1: p.checksum.hash }) })),
      attributes: JSON.parse(state.attributes ?? '{}'),
    }
    let stored: BoxItem | undefined
    for (let deadline = Date.now() + COMMIT_DEADLINE, failures = 0; !stored;) {
      let wait: number
      try {
        const response = await this.#client.request({
          method: 'POST', url: `${state.url}/commit`, headers: { digest: `sha=${asBase64(sha1)}`, 'if-match': state.etag }, json: body,
          retries: 0, timeout: LONG_TIMEOUT, ...(signal && { signal }),
        })
        if (response.status !== 202) { stored = (await response.json<BoxPage<BoxItem>>()).entries[0]; break }
        // Box is still processing the parts.
        await response.discard()
        if (Date.now() > deadline) throw new BackendError('retriable', 'Box is still processing the uploaded file')
        wait = (Number(response.header('retry-after')) || 1) * 1000
      } catch (e) {
        // When only the response got lost, the file is there and a repeated commit fails because the session is gone.
        stored = await this.#committed(upload, sha1, signal)
        if (stored) break
        const error = toBackendError(e)
        if (!error.retriable || signal?.aborted || Date.now() > deadline || ++failures > COMMIT_RETRIES) throw error
        wait = error.retryAfter ?? 500 * 2 ** failures
      }
      await sleep(wait, signal)
    }
    this.#hashes.delete(upload.id)
    // The commit response cannot be asked for additional fields.
    const item = await this.#ids.item({ path: file.path, type: 'file', fileId: stored!.id }, signal)
    return this.#stored(file, item, sha1, metadata, signal)
  }

  async #committed(upload: MultipartUpload, sha1: string, signal?: AbortSignal): Promise<BoxItem | undefined> {
    const { fileId, etag } = upload.state!
    const item = await this.#ids.item({ path: upload.file.path, type: 'file', ...(fileId !== undefined && { fileId }) }, signal).catch(() => undefined)
    // The same content may have been there before.
    return item?.sha1?.toLowerCase() === sha1 && (etag === undefined || item.etag !== etag) ? item : undefined
  }

  async #abort(upload: MultipartUpload, options?: OpOptions): Promise<void> {
    this.#hashes.delete(upload.id)
    try {
      await this.#client.send({ method: 'DELETE', url: upload.state!.url!, ...(options?.signal && { signal: options.signal }) })
    } catch (e) {
      if (!isMissing(e)) throw e
    }
  }

  async #stored(file: PathRef, item: BoxItem | undefined, sha1: string, metadata: Record<string, string> | undefined, signal?: AbortSignal): Promise<WriteResult> {
    if (!item) throw new BackendError('interoperability', 'Box did not return the uploaded file', { path: file.path })
    if (item.sha1 && item.sha1.toLowerCase() !== sha1) throw new BackendError('checksum-mismatch', 'The file arrived damaged at the server', { path: file.path })
    this.#ids.remember(file.path, item)
    if (metadata && Object.keys(metadata).length) await setMetadata(this.#client, item, metadata, signal)
    const stored: RemoteItem = toItem(dirname(file.path), item)
    return { ref: refOf(stored), attributes: stored.attributes }
  }
}

/** Parts go to the data centre that created the session. */
function sessionUrl(session: BoxUploadSession): string {
  const endpoint = session.session_endpoints?.upload_part
  return endpoint && isBoxUrl(new URL(endpoint)) ? endpoint : `${UPLOAD_URL}/files/upload_sessions/${session.id}`
}

function sha1Of(options: WriteOptions): string | undefined { return options.checksum?.algorithm === 'sha1' ? options.checksum.hash.toLowerCase() : undefined }

function times(options: WriteOptions, isNew: boolean): Record<string, string> {
  return {
    ...(options.modified !== undefined && { content_modified_at: formatTime(options.modified) }),
    // The creation date belongs to the file and not to its versions.
    ...(isNew && options.created !== undefined && { content_created_at: formatTime(options.created) }),
  }
}