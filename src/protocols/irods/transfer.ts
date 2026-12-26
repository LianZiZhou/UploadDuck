import { Readable } from 'node:stream'
import type { ReadOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { sleep, throwIfAborted } from '../../core/util/async.ts'
import { chunked } from '../../core/util/streams.ts'
import type { IrodsConnection } from './connection.ts'
import { hasStatus, HIERARCHY_ERROR } from './errors.ts'
import type { Interrupted } from './interrupted.ts'
import { O_CREAT, O_RDONLY, O_TRUNC, O_WRONLY, ObjectHandle, PUT } from './objects.ts'

/** Fetches one block ahead. The connection can be used for other requests between two blocks. */
export async function readObject(connection: IrodsConnection, path: string, { offset = 0, length = Infinity, signal }: ReadOptions, blockSize: number): Promise<Readable> {
  const handle = await ObjectHandle.open(connection, path, { flags: O_RDONLY }, { signal })
  let position = offset
  let left = length
  let pending: Promise<void> = Promise.resolve()
  const next = async (): Promise<void> => {
    const data = left > 0 ? await handle.read(position, Math.min(left, blockSize), { signal }) : undefined
    position += data?.length ?? 0
    left -= data?.length ?? 0
    if (!stream.destroyed) stream.push(data?.length ? data : null)
  }
  const stream = new Readable({
    highWaterMark: blockSize,
    read() { pending = next().catch(e => { stream.destroy(toBackendError(e, { path })) }) },
    destroy(error, done) {
      signal?.removeEventListener('abort', onAbort)
      // Closing waits for its turn behind a block that is still on its way.
      void pending.then(() => handle.close()).catch(() => undefined)
      done(error)
    },
  })
  const onAbort = (): void => { stream.destroy(new BackendError('canceled')) }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  return stream
}

/** Codes for files that are open elsewhere. */
const LOCKED = [-405000, -406000, HIERARCHY_ERROR]
/** How long to wait for the server to notice that an interrupted upload is over. */
const UNLOCK_ATTEMPTS = 20
const UNLOCK_INTERVAL = 500

export interface Upload {
  /** Bytes of the complete file, when known. */
  size?: number | undefined
  /** Position of the first byte of an appended file; undefined replaces it. */
  append?: number | undefined
  /** The file is known to exist. */
  exists?: boolean | undefined
  /** In catalog notation; verified by the server. */
  checksum?: string | undefined
  resource?: string | undefined
  blockSize: number
  /** Additional connections for large files. */
  parallel?: { connections: number; open(): Promise<IrodsConnection> } | undefined
  /** Receives an entry when the upload fails. */
  interrupted: Map<string, Interrupted>
  signal?: AbortSignal | undefined
}

/** `end` is the position behind the last block, `pending` holds the positions of blocks that are not confirmed. */
interface Progress { end: number; pending: Set<number> }

/** Returns the number of bytes in the file. */
export async function writeObject(connection: IrodsConnection, path: string, source: Readable, upload: Upload): Promise<number> {
  const { append = 0, interrupted, signal } = upload
  const primary = await openTarget(connection, path, upload)
  const secondary: ObjectHandle[] = []
  const progress: Progress = { end: append, pending: new Set() }
  const onAbort = (): void => { source.destroy(new BackendError('canceled')) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (upload.parallel) await share(primary, path, upload, upload.parallel, secondary)
    await distribute(source, [primary, ...secondary], progress, upload)
    // The first descriptor updates the catalog and has to be closed last.
    await Promise.all(secondary.map(h => h.closeShared({ signal })))
    await primary.close({ signal })
    interrupted.delete(path)
    return progress.end
  } catch (e) {
    remember(primary, path, upload, progress)
    if (signal?.aborted) throw new BackendError('canceled')
    throw toBackendError(e, { path })
  } finally {
    signal?.removeEventListener('abort', onAbort)
    const released = release(primary, secondary)
    if (!signal?.aborted) await released
  }
}

async function openTarget(connection: IrodsConnection, path: string, upload: Upload): Promise<ObjectHandle> {
  const { append, signal } = upload
  const open = (create: boolean) => ObjectHandle.open(connection, path, {
    flags: O_WRONLY | (append === undefined ? O_TRUNC : 0) | (create ? O_CREAT : 0),
    // Zero meant `unknown` until 4.3.1.
    size: upload.size ?? (connection.atLeast(4, 3, 1) ? -1 : 0),
    operation: PUT,
    keywords: { ...(create && { dataType: 'generic', destRescName: upload.resource }), verifyChksum: upload.checksum },
  }, { signal })
  // The server would create a second replica of an existing file when its resource is not the one for new files.
  const update = append !== undefined || upload.exists === true
  for (let attempt = 1; ; attempt++) {
    try {
      return await open(!update).catch(e => {
        if (append === undefined && update && e instanceof BackendError && e.code === 'not-found') return open(true)
        throw e
      })
    } catch (e) {
      if (!upload.interrupted.has(path) || attempt === UNLOCK_ATTEMPTS || !LOCKED.some(code => hasStatus(e, code))) throw e
      await sleep(UNLOCK_INTERVAL, signal)
    }
  }
}

function remember(primary: ObjectHandle, path: string, { append = 0, size, interrupted }: Upload, { end, pending }: Progress): void {
  // A file that the server has examined and rejected is worth nothing.
  const rejected = !primary.isOpen && primary.connection.alive
  // At least one byte has to be sent again, since only a regular end makes the file complete.
  const contiguous = rejected || size === undefined ? 0 : Math.max(0, Math.min(end, ...pending, size - 1))
  interrupted.set(path, { contiguous, end: Math.max(end, append && interrupted.get(path)?.end || 0) })
}

/**
 * Ends an upload. Closing a descriptor in the regular way declares the file complete, whatever is missing. Only when the
 * connection breaks the server marks the file as incomplete, and gives intact older replicas their status back.
 */
async function release(primary: ObjectHandle, secondary: ObjectHandle[]): Promise<void> {
  if (primary.isOpen) primary.connection.destroy()
  await Promise.all(secondary.map(async h => { if (h.isOpen) h.connection.destroy(); else await h.connection.close() }))
}

/** Opens the replica on further connections. The upload continues with those that work. */
async function share(primary: ObjectHandle, path: string, upload: Upload, { connections, open }: NonNullable<Upload['parallel']>, handles: ObjectHandle[]): Promise<void> {
  const { signal } = upload
  const token = await primary.share({ signal }).catch(e => { if (primary.connection.alive) return undefined; throw e })
  throwIfAborted(signal)
  if (!token) return
  const keywords = { ...token, numThreads: String(connections), dataSize: String(upload.size ?? 0) }
  // Failures are no reason to give up: behind a load balancer a connection may end at a server that does not know the token.
  await Promise.allSettled(Array.from({ length: connections - 1 }, async () => {
    const connection = await open()
    try {
      handles.push(await ObjectHandle.open(connection, path, { flags: O_WRONLY, size: upload.size ?? 0, operation: PUT, keywords }, { signal }))
    } catch (e) {
      await connection.close()
      throw e
    }
  }))
  throwIfAborted(signal)
}

/** Sends every block over the next idle connection. At most one block per connection is in memory. */
async function distribute(source: Readable, handles: ObjectHandle[], progress: Progress, { size, blockSize, signal }: Upload): Promise<void> {
  const lanes = handles.map(handle => ({ handle, ready: Promise.resolve() }))
  // The first descriptor takes the first block: the server would treat a file it wrote nothing to as unchanged.
  let lane = lanes[0]!
  let failure: { error: unknown } | undefined
  for await (const block of chunked(source, blockSize)) {
    const offset = progress.end
    if (size !== undefined && offset + block.length > size) throw changed(size)
    if (progress.pending.size) lane = await Promise.race(lanes.map(l => l.ready.then(() => l)))
    if (failure) throw failure.error
    progress.pending.add(offset)
    progress.end += block.length
    lane.ready = lane.handle.write(offset, block, { signal }).then(() => { progress.pending.delete(offset) })
    lane.ready.catch(error => { failure ??= { error } })
  }
  await Promise.all(lanes.map(l => l.ready))
  if (size !== undefined && progress.end !== size) throw changed(size)
}

function changed(size: number): BackendError { return new BackendError('local-io', `The source does not have the announced ${size} bytes`) }
