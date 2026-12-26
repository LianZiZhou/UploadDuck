import type { DeleteFeature, OpOptions, PathRef } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep, throwIfAborted } from '../../core/util/async.ts'
import { backoff, bucketUrl, isBucket, locate, locateObject, objectUrl, withSignal } from './api.ts'
import type { Location, StorageApi } from './api.ts'
import { folderObjects } from './copy.ts'
import { needsUserProject, storageError } from './errors.ts'

/** Documented maximum of calls in one batch request. */
const BATCH_SIZE = 100
const RETRIES = 5

interface Deletion extends Location {
  /** Deletes this version permanently. */
  generation?: string
  /** Reported to the caller; also makes a missing object an error. */
  item?: PathRef
}
interface Reply { status: number; body: string; retryAfter: string | undefined }

const query = (api: StorageApi, d: Deletion) => ({ generation: d.generation, userProject: api.billedProject([d.bucket]) })

async function sendBatch(api: StorageApi, deletions: Deletion[], signal?: AbortSignal): Promise<Reply[]> {
  const boundary = 'batch_uploadduck'
  const parts = deletions.map((d, i) => {
    const search = new URLSearchParams(Object.entries(query(api, d)).filter((e): e is [string, string] => e[1] !== undefined)).toString()
    return [
      `--${boundary}`, 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', `Content-ID: <${i}>`, '',
      `DELETE ${objectUrl(d)}${search && '?' + search} HTTP/1.1`, 'Content-Length: 0', '',
      // Ends the line that belongs to the next delimiter; the empty one before it ends the embedded request.
      '', '',
    ].join('\r\n')
  })
  const response = await api.request({
    method: 'POST', url: '/batch/storage/v1', headers: { 'content-type': `multipart/mixed; boundary=${boundary}` }, retries: 0,
    body: `${parts.join('')}--${boundary}--\r\n`, ...withSignal(signal),
  })
  const separator = /boundary="?([^";]+)"?/i.exec(response.header('content-type') ?? '')?.[1]
  const text = await response.text()
  const replies = new Map<number, Reply>()
  for (const part of separator ? text.split(`--${separator}`) : []) {
    // Headers of the part, response head and response body are separated by empty lines.
    const [, id, status, head, body] = /content-id:\s*<?response-<?(\d+)>?[^]*?\r?\n\r?\nHTTP\/1\.\d (\d{3})([^]*?)(?:\r?\n\r?\n([^]*))?$/i.exec(part) ?? []
    if (id !== undefined) replies.set(Number(id), { status: Number(status), body: body ?? '', retryAfter: /^retry-after:\s*(\d+)/im.exec(head ?? '')?.[1] })
  }
  return deletions.map((_, i) => {
    const reply = replies.get(i)
    if (!reply) throw new BackendError('interoperability', 'Incomplete reply to a batch request')
    return reply
  })
}

/** Outcome of every deletion; undefined for success. */
async function attempt(api: StorageApi, deletions: Deletion[], signal?: AbortSignal): Promise<(BackendError | undefined)[]> {
  if (deletions.length === 1) {
    const [d] = deletions as [Deletion]
    try {
      await api.remove({ url: objectUrl(d), query: { generation: d.generation }, buckets: [d.bucket], ...withSignal(signal) })
      return [undefined]
    } catch (e) {
      const error = toBackendError(e)
      if (error.code === 'canceled') throw error
      return [error]
    }
  }
  try {
    return (await sendBatch(api, deletions, signal)).map(r => r.status < 300 ? undefined : storageError(r.status, r.body, r.retryAfter))
  } catch (e) {
    const error = toBackendError(e)
    if (!error.retriable) throw error
    return deletions.map(() => error)
  }
}

async function deleteObjects(api: StorageApi, all: Deletion[], options: OpOptions & { onDeleted?: (item: PathRef) => void }): Promise<void> {
  let failure: BackendError | undefined
  for (let start = 0; start < all.length && !failure; start += BATCH_SIZE) {
    let pending = all.slice(start, start + BATCH_SIZE)
    /** Failed in a way that leaves open whether the server has deleted them. */
    const uncertain = new Set<Deletion>()
    for (let retries = 0; pending.length; retries++) {
      throwIfAborted(options.signal)
      const billed = pending.map(d => api.billedProject([d.bucket]))
      const outcome = await attempt(api, pending, options.signal)
      const again: Deletion[] = []
      let delay = 0
      for (const [i, d] of pending.entries()) {
        const error = outcome[i]
        // Contents of a folder may be gone already, which is what was asked for.
        if (!error || (error.code === 'not-found' && (!d.item || uncertain.has(d)))) { if (d.item) options.onDeleted?.(d.item); continue }
        // The number of repetitions after a broken connection is up to the user.
        const broken = ['connection-lost', 'connection-timeout', 'connection-refused'].includes(error.code)
        const repeat = retries < (broken ? api.retries : RETRIES) && pending.length > 1
        if (error.retriable) uncertain.add(d)
        if (repeat && needsUserProject(error) && api.project && !billed[i]) {
          api.chargesCaller(d.bucket)
          again.push(d)
        } else if (repeat && (error.retriable || error.status === 401)) {
          again.push(d)
          delay = Math.max(delay, error.retryAfter ?? (error.status === 401 ? 0 : backoff(retries)))
        } else failure ??= new BackendError(error.code, error.message, { path: `/${d.bucket}/${d.key}`, cause: error, ...(error.status !== undefined && { status: error.status }) })
      }
      if (again.length && outcome.some(e => e?.status === 401)) await api.tokens.renew()
      pending = again
      if (delay) await sleep(delay, options.signal)
    }
  }
  if (failure) throw failure
}

export function deleteFeature(api: StorageApi): DeleteFeature {
  return {
    recursive: true,
    async run(items, options = {}) {
      let files: Deletion[] = []
      const flush = async () => { const batch = files; files = []; await deleteObjects(api, batch, options) }
      for (const item of items) {
        if (item.type !== 'directory' && !isBucket(item)) {
          files.push({ ...locateObject(item), item, ...(item.versionId && { generation: item.versionId }) })
          continue
        }
        // The order is kept, so that a folder is empty already when the caller passes its contents first.
        await flush()
        const folder = locate({ ...item, type: 'directory' })
        for await (const objects of folderObjects(api, folder, options.signal)) await deleteObjects(api, objects.map(o => ({ bucket: folder.bucket, key: o.name })), withSignal(options.signal))
        if (!folder.key) await deleteBucket(api, folder.bucket, options.signal)
        options.onDeleted?.(item)
      }
      await flush()
    },
  }
}

async function deleteBucket(api: StorageApi, bucket: string, signal?: AbortSignal): Promise<void> {
  try {
    await api.remove({ url: bucketUrl(bucket), buckets: [bucket], ...withSignal(signal) })
  } catch (e) {
    const error = toBackendError(e)
    if (error.code !== 'conflict') throw error
    throw new BackendError('conflict', 'The bucket still contains previous versions of files. Show all versions and delete them first.', { path: `/${bucket}`, status: 409, cause: e })
  }
}
