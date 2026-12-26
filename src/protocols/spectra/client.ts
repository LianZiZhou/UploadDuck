import { randomUUID } from 'node:crypto'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { childrenOf, parseXml } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { sleep, throwIfAborted } from '../../core/util/async.ts'
import type { S3Request } from '../s3/types.ts'
import { objectsXml, parseBucket, parseJob, parsePlacement, parsePolicy } from './messages.ts'
import type { Blob, BucketInfo, DataPolicy, JobList, ObjectSpec, Placement } from './messages.ts'

/** Signs and sends; rejects with a `BackendError` that carries the HTTP status. */
export type Send = (request: S3Request) => Promise<HttpResponse>

/** Job descriptions of large transfers exceed the default limit for protocol messages. */
const MAX_RESPONSE = 256 * 1024 * 1024
/** Used when the gateway names no delay. */
const DEFAULT_DELAY = 5
/** Bodies from this size on are sent after the server agreed to receive them. */
const EXPECT_CONTINUE = 1024 * 1024
/** The gateway drops a PUT job after 24 hours without activity. */
const KEEP_ALIVE = 3_600_000

/** The job was completed, canceled or dropped by the server. A retry needs a new one. */
export class JobEndedError extends BackendError {
  constructor(cause?: unknown) { super('retriable', 'The transfer job is no longer active on the server', { cause }) }
}

/** For requests that release something after the operation itself was aborted. */
export const cleanupSignal = (): AbortSignal => AbortSignal.timeout(30_000)

export interface WaitOptions { signal?: AbortSignal; /** Called before every pause. */ onWait?: (seconds: number) => void }

/** The DS3 specific requests below `/_rest_/`. Chunks, jobs and blobs are explained in `messages.ts`. */
export class Ds3Client {
  readonly #send: Send
  constructor(send: Send) { this.#send = send }

  async #rest(method: string, path: string, query: S3Request['query'], signal?: AbortSignal, body?: string): Promise<HttpResponse> {
    return this.#send({ method, bucket: '_rest_', key: path, ...(query && { query }), ...(body !== undefined && { body, headers: { 'content-type': 'application/xml' } }), ...(signal && { signal }) })
  }
  async #xml(method: string, path: string, query: S3Request['query'], signal?: AbortSignal, body?: string): Promise<XmlNode> {
    return parseXml(await (await this.#rest(method, path, query, signal, body)).buffer(MAX_RESPONSE))
  }
  async #void(method: string, path: string, query: S3Request['query'], signal?: AbortSignal): Promise<void> {
    await (await this.#rest(method, path, query, signal)).discard()
  }

  // ---- jobs
  async createPutJob(bucket: string, objects: ObjectSpec[], signal?: AbortSignal): Promise<JobList> {
    return this.#create(bucket, { operation: 'start_bulk_put' }, objects, signal)
  }
  /**
   * No order guarantee: in order, a chunk is only released after all earlier ones were read completely. A file that
   * continues in a later chunk would then wait for other files of its first chunk, which in turn wait for a free worker.
   */
  async createGetJob(bucket: string, objects: ObjectSpec[], signal?: AbortSignal): Promise<JobList> {
    return this.#load(bucket, { operation: 'start_bulk_get', chunk_client_processing_order_guarantee: 'NONE' }, objects, signal)
  }
  /** Copies objects from tape or a replication target to the cache or a temporary disk pool. */
  async stage(bucket: string, objects: ObjectSpec[], signal?: AbortSignal): Promise<JobList> {
    return this.#load(bucket, { operation: 'start_bulk_stage' }, objects, signal)
  }
  async #load(bucket: string, query: S3Request['query'], objects: ObjectSpec[], signal?: AbortSignal): Promise<JobList> {
    try { return await this.#create(bucket, query, objects, signal) } catch (e) {
      const error = toBackendError(e)
      // The message of the server names the tapes that have to be brought back into the library.
      if (error.status === 409) throw new BackendError('access-denied', error.message, { title: 'Data is offline', status: 409, cause: e })
      throw e
    }
  }
  /** Not simply aborted with the signal: that would leave a job behind whose id nobody knows. */
  async #create(bucket: string, query: S3Request['query'], objects: ObjectSpec[], signal?: AbortSignal): Promise<JobList> {
    throwIfAborted(signal)
    const job = this.#xml('PUT', `bucket/${bucket}`, query, undefined, objectsXml(objects)).then(parseJob)
    if (!signal) return job
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(new BackendError('canceled'))
        job.then(({ jobId }) => this.cancel(jobId, cleanupSignal())).catch(() => { /* there is no job, or no connection to cancel it */ })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      job.finally(() => signal.removeEventListener('abort', onAbort)).then(resolve, reject)
    })
  }
  /**
   * Rejects when the gateway would not take an object of this size under any name. Its own check only covers the state of
   * the storage, neither permissions nor sizes, so a job is created under an unused name and canceled again.
   */
  async checkPut(bucket: string, size: number, signal?: AbortSignal): Promise<void> {
    await this.#void('PUT', `bucket/${bucket}`, { operation: 'verify_safe_to_start_bulk_put' }, signal)
    const { jobId } = await this.createPutJob(bucket, [{ name: `uploadduck-${randomUUID()}`, size }], signal)
    await this.cancel(jobId, cleanupSignal())
  }
  /** Resets the idle timer without changing the job. */
  async keepAlive(job: string, signal?: AbortSignal): Promise<void> { await this.#void('PUT', `job/${job}`, undefined, signal) }
  /** Drops the job together with objects that are not on permanent storage yet. */
  async cancel(job: string, signal?: AbortSignal): Promise<void> { await this.#endJob(job, { force: '' }, signal) }
  /** Ends the job but keeps every object that was received completely. */
  async truncate(job: string, signal?: AbortSignal): Promise<void> { await this.#endJob(job, undefined, signal) }
  async #endJob(job: string, query: S3Request['query'], signal?: AbortSignal): Promise<void> {
    try { await this.#void('DELETE', `job/${job}`, query, signal) } catch (e) {
      if (!isGone(e)) throw e
    }
  }

  /** Resolves when the gateway has cache space for the chunk (PUT) or has loaded it into the cache (GET). */
  async waitForChunk(job: string, chunk: string, options: WaitOptions = {}): Promise<void> {
    const { signal, onWait } = options
    for (let active = Date.now(); ;) {
      let response: HttpResponse
      try {
        response = await this.#rest('GET', 'job_chunk', { job, job_chunk: chunk }, signal)
      } catch (e) {
        throw isGone(e) ? new JobEndedError(e) : e
      }
      const delay = Number(response.header('retry-after') || NaN)
      const list = parseJob(parseXml(await response.buffer(MAX_RESPONSE)))
      if (list.chunks.some(c => c.id === chunk)) return
      if (/^(canceled|completed)$/i.test(list.status)) throw new JobEndedError()
      const seconds = Number.isFinite(delay) && delay > 0 ? delay : DEFAULT_DELAY
      onWait?.(seconds)
      await sleep(seconds * 1000, signal)
      if (Date.now() - active > KEEP_ALIVE) { await this.keepAlive(job, signal); active = Date.now() }
    }
  }

  // ---- buckets
  async bucket(name: string, signal?: AbortSignal): Promise<BucketInfo> { return parseBucket(await this.#xml('GET', `bucket/${name}`, undefined, signal)) }
  async bucketsOfPolicy(policy: string, signal?: AbortSignal): Promise<BucketInfo[]> {
    return childrenOf(await this.#xml('GET', 'bucket', { data_policy_id: policy }, signal), 'Bucket').map(parseBucket)
  }
  async createBucket(name: string, policy: string | undefined, signal?: AbortSignal): Promise<void> {
    await this.#void('POST', 'bucket', { name, ...(policy && { data_policy_id: policy }) }, signal)
  }
  /** Deletes the bucket with everything in it. */
  async deleteBucket(name: string, signal?: AbortSignal): Promise<void> { await this.#void('DELETE', `bucket/${name}`, { force: '' }, signal) }
  async policy(id: string, signal?: AbortSignal): Promise<DataPolicy> { return parsePolicy(await this.#xml('GET', `data_policy/${id}`, undefined, signal)) }
  async setVersioning(policy: string, versioning: string, signal?: AbortSignal): Promise<void> {
    await this.#void('PUT', `data_policy/${policy}`, { versioning }, signal)
  }
  /** Elements of a DS3 collection such as `data_policy`. */
  async collection(type: string, element: string, signal?: AbortSignal): Promise<XmlNode[]> { return childrenOf(await this.#xml('GET', type, undefined, signal), element) }

  // ---- objects
  /** Removes everything below the folder. `folder` has no trailing slash. */
  async deleteFolder(bucket: string, folder: string, signal?: AbortSignal): Promise<void> {
    await this.#void('DELETE', `folder/${folder}`, { bucket_id: bucket, recursive: '' }, signal)
  }
  async undelete(bucket: string, name: string, version: string | undefined, signal?: AbortSignal): Promise<void> {
    await this.#void('PUT', 'object', { bucket_id: bucket, name, ...(version && { version_id: version }) }, signal)
  }
  async placement(bucket: string, objects: ObjectSpec[], signal?: AbortSignal): Promise<Map<string, Placement>> {
    return parsePlacement(await this.#xml('PUT', `bucket/${bucket}`, { operation: 'get_physical_placement', full_details: '' }, signal, objectsXml(objects)))
  }
  async putBlob(bucket: string, job: string, blob: Blob, request: Pick<S3Request, 'headers' | 'body' | 'signal'>): Promise<void> {
    const response = await this.#blob({
      ...request, method: 'PUT', bucket, key: blob.name, query: { job, offset: blob.offset }, contentLength: blob.length, expectContinue: blob.length >= EXPECT_CONTINUE,
    })
    await response.discard()
  }
  async getBlob(bucket: string, job: string, blob: Blob, options: { range?: string; versionId?: string; signal?: AbortSignal }): Promise<HttpResponse> {
    return this.#blob({
      bucket, key: blob.name, query: { job, offset: blob.offset, version_id: options.versionId },
      ...(options.range && { headers: { range: options.range } }), ...(options.signal && { signal: options.signal }),
    })
  }
  async #blob(request: S3Request): Promise<HttpResponse> {
    try { return await this.#send(request) } catch (e) {
      if (isGone(e)) throw new JobEndedError(e)
      // The blob is neither in the cache nor allocated any more.
      if (toBackendError(e).status === 307) throw new BackendError('retriable', 'The server is not ready for the data yet', { status: 307, cause: e })
      throw e
    }
  }
}

function isGone(e: unknown): boolean {
  const { status } = toBackendError(e)
  return status === 404 || status === 410
}
