import { Readable } from 'node:stream'
import type { PathRef } from '../../core/contracts/item.ts'
import type { MultipartFeature, MultipartUpload, OpOptions, PartOptions, UploadedPart, WriteOptions, WriteResult } from '../../core/contracts/session.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep } from '../../core/util/async.ts'
import { encodePath, refOf } from '../../core/util/paths.ts'
import { abortable, readAll } from '../../core/util/streams.ts'
import type { FilesClient } from './client.ts'
import { LONG_TIMEOUT, typeOf } from './client.ts'
import { checkName, toItem } from './items.ts'
import type { FilesEntry } from './items.ts'

const MIB = 1024 * 1024
/** Limits of S3, which stores the files of all sites. Remote mounts tell their own part sizes. */
const MIN_PART = 5 * MIB
const PART_SIZE = 8 * MIB
const MAX_PARTS = 10_000
/** Larger parts are not kept in memory and therefore not repeated after a failure. */
const MAX_BUFFER = 64 * MIB
/** Attempts to find out how the completion of an upload ended. */
const COMPLETION_RETRIES = 3

/** Permission to send one part. https://developers.files.com/rest/files/files */
interface Grant {
  ref: string
  upload_uri: string
  http_method?: string
  headers?: Record<string, string>
  /** Form fields; empty when the part is the whole body. */
  parameters?: Record<string, string>
  partsize?: number
  parallel_parts?: boolean
  retry_parts?: boolean
  /** Where the data goes; `file` instead of `partdata` stands for the whole file in one request. */
  send?: Record<string, string>
  /** Only present for destinations outside of Files.com. */
  direct_connection_info?: unknown
}
interface Etag { part: number; etag: string }
interface Completion { modified?: string; metadata?: Record<string, string> }

const wrongSize = (expected: number, actual: number): BackendError => new BackendError('interoperability', `Expected ${expected} bytes to upload, got ${actual}`)

/** Cuts a stream into pieces whose sizes become known one by one. */
class Cutter {
  readonly #source: AsyncIterator<Buffer>
  #chunks: Buffer[] = []
  #length = 0
  #ended = false
  constructor(source: AsyncIterable<Buffer>) { this.#source = source[Symbol.asyncIterator]() }
  async take(size: number): Promise<{ data: Buffer; last: boolean }> {
    // One byte more than needed tells whether this is the last piece.
    while (this.#length <= size && !this.#ended) {
      const { value, done } = await this.#source.next()
      if (done) this.#ended = true
      else { this.#chunks.push(value); this.#length += value.length }
    }
    const all = Buffer.concat(this.#chunks, this.#length)
    const rest = all.subarray(size)
    this.#chunks = [rest]
    this.#length = rest.length
    return { data: all.subarray(0, size), last: this.#ended && !rest.length }
  }
  stream(size: number): Readable { return Readable.from(this.#pieces(size), { objectMode: false }) }
  async *#pieces(size: number): AsyncGenerator<Buffer> {
    for (let left = size; left > 0;) {
      const { data } = await this.take(Math.min(left, MIB))
      if (!data.length) throw wrongSize(size, size - left)
      left -= data.length
      yield data
    }
  }
}

export class FilesUploads {
  readonly #client: FilesClient
  constructor(client: FilesClient) { this.#client = client }

  readonly multipart: MultipartFeature = {
    threshold: 50 * MIB, minPartSize: MIN_PART, maxParts: MAX_PARTS, parallel: true,
    partSize: size => Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS)),
    // Files.com itself takes uneven parts, but destinations on remote mounts prescribe theirs. That only turns out in `create`.
    partMultiple: 'equal',
    create: (file, options) => this.#create(file, options),
    uploadPart: (upload, number, source, part) => this.#uploadPart(upload, number, source, part),
    complete: (upload, parts, options) => this.#complete(upload, parts, options),
    // The API cannot drop an upload. Nothing is visible before its completion, and the server discards the parts.
    abort: async () => {},
  }

  async write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    checkName(file.path)
    const { size, signal, metadata } = options
    const grant = await this.#grant(file.path, { part: 1, ...(size !== undefined && { size }) }, signal)
    const { etags, sent } = await this.#sendAll(file.path, grant, source, size, signal)
    return this.#finish(file.path, grant.ref, sent, etags, { ...modifiedOf(options), ...(metadata && { metadata }) }, signal)
  }

  async #grant(path: string, parameters: { part: number; ref?: string; size?: number }, signal?: AbortSignal): Promise<Grant> {
    const [grant] = await (await this.#client.request({
      method: 'POST', url: `/file_actions/begin_upload${encodePath(path)}`, json: { ...parameters, parts: 1, with_direct_connection_info: true }, ...(signal && { signal }),
    })).json<Grant[]>()
    if (!grant?.upload_uri || !grant.ref) throw new BackendError('interoperability', 'The server did not return an upload URL', { path })
    if (Object.keys(grant.parameters ?? {}).length) throw new BackendError('unsupported', 'The storage of this folder requires form uploads, which are not supported', { path })
    return grant
  }

  async #sendPart(path: string, first: Grant, part: number, body: Buffer | Readable, size: number, signal?: AbortSignal): Promise<string | undefined> {
    const send = (grant: Grant) => this.#client.http.send({
      method: grant.http_method ?? 'PUT', url: grant.upload_uri, headers: { ...grant.headers }, body, contentLength: size, noAuth: true,
      ...(grant.retry_parts === false && { retries: 0 }), ...(signal && { signal }),
    })
    const response = await send(first).catch(async e => {
      // The address is valid for a few minutes only, which may be over when a part is repeated on a slow connection.
      if (toBackendError(e).status !== 403 || first.retry_parts === false || !Buffer.isBuffer(body)) throw e
      return send(await this.#grant(path, { ref: first.ref, part }, signal))
    })
    return response.header('etag')
  }

  /** Sends a stream one part after the other, in the sizes that the server plans. Works for every destination. */
  async #sendAll(path: string, first: Grant, source: Readable, size: number | undefined, signal?: AbortSignal): Promise<{ etags: Etag[]; sent: number }> {
    const etags: Etag[] = []
    const add = (part: number, etag: string | undefined) => { if (etag !== undefined) etags.push({ part, etag }) }
    const input = abortable(source, signal)
    try {
      const cutter = new Cutter(input)
      let grant = first
      let sent = 0
      for (let part = 1; ; part++) {
        const planned = grant.send?.file && size !== undefined ? size : grant.partsize || MIN_PART
        const large = size !== undefined && planned > MAX_BUFFER ? Math.min(planned, size - sent) : 0
        if (large) add(part, await this.#sendPart(path, grant, part, cutter.stream(large), large, signal))
        const { data, last } = await cutter.take(large ? 0 : Math.min(planned, MAX_BUFFER))
        sent += large + data.length
        if (grant.send?.file && size === undefined && !last) throw new BackendError('unsupported', 'The storage of this folder needs to know the size of a file in advance', { path })
        if (size !== undefined && (sent > size || last !== (sent === size))) throw wrongSize(size, sent)
        if (!large) add(part, await this.#sendPart(path, grant, part, data, data.length, signal))
        if (last) return { etags, sent }
        grant = await this.#grant(path, { ref: first.ref, part: part + 1 }, signal)
      }
    } catch (e) {
      throw signal?.aborted ? new BackendError('canceled') : toBackendError(e)
    } finally {
      input.destroy()
    }
  }

  /** Makes the file visible. */
  async #finish(path: string, ref: string, size: number, etags: Etag[], completion: Completion, signal?: AbortSignal): Promise<WriteResult> {
    const { modified, metadata } = completion
    let uncertain: BackendError | undefined
    for (let polls = 0, failures = 0; ;) {
      let wait: number
      try {
        const response = await this.#client.request({
          method: 'POST', url: `/files${encodePath(path)}`, timeout: LONG_TIMEOUT, retries: 0, ...(signal && { signal }),
          json: { action: 'end', ref, size, ...(etags.length && { etags }), ...(modified !== undefined && { provided_mtime: modified }), ...(metadata && { custom_metadata: metadata }), async_finalize: true },
        })
        if (response.status !== 202) return result(path, await response.json<FilesEntry>(), size)
        // The server passes the file on to a remote mount; the same request asks for the outcome.
        await response.discard()
        wait = Math.min(++polls, 3) * 1000
      } catch (e) {
        const error = toBackendError(e)
        // A completion uses up the reference. When it is gone after a lost answer, the file has to be there.
        if (uncertain && typeOf(e) === 'not-found/file-upload-not-found') return await this.#completed(path, size, completion, signal) ?? fail(uncertain)
        if (!error.retriable || signal?.aborted || ++failures > COMPLETION_RETRIES) throw error
        // A throttled request has certainly not been carried out.
        if (error.status !== 429) uncertain ??= error
        wait = error.retryAfter ?? 500 * 2 ** (failures - 1)
      }
      await sleep(wait, signal)
    }
  }

  /** The file at `path`, if it can be the one that was uploaded. */
  async #completed(path: string, size: number, { modified }: Completion, signal?: AbortSignal): Promise<WriteResult | undefined> {
    const entry = await this.#client.json<FilesEntry>({ url: `/file_actions/metadata${encodePath(path)}`, ...(signal && { signal }) }).catch(() => undefined)
    // The server stores whole seconds.
    const sameTime = modified === undefined || Math.abs(Date.parse(entry?.provided_mtime ?? '') - Date.parse(modified)) < 1000
    return entry?.size === size && sameTime ? result(path, entry, size) : undefined
  }

  async #create(file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
    checkName(file.path)
    const { size, metadata, signal } = options
    if (size === undefined) throw new BackendError('invalid-argument', 'The size of the file has to be known')
    const grant = await this.#grant(file.path, { part: 1, size }, signal)
    // Such destinations get the whole file as one part of ours, which is sent as `write` does it.
    const serial = grant.parallel_parts !== true || Boolean(grant.direct_connection_info)
    return {
      id: grant.ref, file, createdAt: Date.now(), ...(serial && { partSize: Math.max(size, 1), parallel: false }),
      state: { size: String(size), completion: JSON.stringify({ ...modifiedOf(options), ...(metadata && { metadata }) }), ...(serial && { serial: 'true' }) },
    }
  }

  async #uploadPart(upload: MultipartUpload, number: number, source: Readable, { size, signal }: PartOptions): Promise<UploadedPart> {
    const { path } = upload.file
    const grant = await this.#grant(path, { ref: upload.id, part: number }, signal)
    if (upload.state!.serial) {
      const { etags } = await this.#sendAll(path, grant, source, size, signal)
      return { number, size, etag: JSON.stringify(etags) }
    }
    const data = await readAll(abortable(source, signal), size + 1).catch(e => { throw toBackendError(e) })
    if (data.length !== size) throw wrongSize(size, data.length)
    const etag = await this.#sendPart(path, grant, number, data, size, signal)
    return { number, size, ...(etag !== undefined && { etag }) }
  }

  async #complete(upload: MultipartUpload, parts: UploadedPart[], options?: OpOptions): Promise<WriteResult> {
    const { serial, size, completion } = upload.state!
    const etags = serial ? JSON.parse(parts[0]?.etag ?? '[]') as Etag[]
      : [...parts].sort((a, b) => a.number - b.number).flatMap(p => p.etag === undefined ? [] : [{ part: p.number, etag: p.etag }])
    return this.#finish(upload.file.path, upload.id, Number(size), etags, JSON.parse(completion!) as Completion, options?.signal)
  }
}

function fail(error: BackendError): never { throw error }

function result(path: string, entry: FilesEntry, size: number): WriteResult {
  const item = toItem(entry)
  if (item.attributes.size !== undefined && item.attributes.size !== size) throw new BackendError('interoperability', `The server stored ${item.attributes.size} instead of ${size} bytes`, { path })
  return { ref: refOf(item), attributes: item.attributes }
}

function modifiedOf(options: WriteOptions): { modified?: string } { return options.modified === undefined ? {} : { modified: new Date(options.modified).toISOString() } }
