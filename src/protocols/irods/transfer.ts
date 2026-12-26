import { Readable } from 'node:stream'
import type { ReadOptions } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { chunked } from '../../core/util/streams.ts'
import type { IrodsConnection } from './connection.ts'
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
  signal?: AbortSignal | undefined
}

/** Returns the number of bytes in the file. */
export async function writeObject(connection: IrodsConnection, path: string, source: Readable, upload: Upload): Promise<number> {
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
  const primary = await open(!update).catch(e => {
    if (append === undefined && update && e instanceof BackendError && e.code === 'not-found') return open(true)
    throw e
  })
  const secondary: ObjectHandle[] = []
  const onAbort = (): void => { source.destroy(new BackendError('canceled')) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (upload.parallel) await share(primary, path, upload, upload.parallel, secondary)
    const end = await distribute(source, [primary, ...secondary], append ?? 0, upload.blockSize, signal)
    // The first descriptor updates the catalog and has to be closed last.
    await Promise.all(secondary.map(h => h.closeShared({ signal })))
    await primary.close({ signal })
    return end
  } catch (e) {
    if (signal?.aborted) throw new BackendError('canceled')
    throw toBackendError(e, { path })
  } finally {
    signal?.removeEventListener('abort', onAbort)
    const released = release(primary, secondary)
    if (!signal?.aborted) await released
  }
}

/** Closes whatever is still open after a failure, which unlocks the file, and ends the additional connections. */
async function release(primary: ObjectHandle, secondary: ObjectHandle[]): Promise<void> {
  await Promise.all(secondary.map(async h => {
    await h.closeShared().catch(() => undefined)
    await h.connection.close()
  }))
  await primary.close().catch(() => undefined)
}

/** Opens the replica on further connections. The upload continues with those that work. */
async function share(primary: ObjectHandle, path: string, upload: Upload, { connections, open }: NonNullable<Upload['parallel']>, handles: ObjectHandle[]): Promise<void> {
  const { signal } = upload
  const token = await primary.share({ signal })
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
async function distribute(source: Readable, handles: ObjectHandle[], start: number, blockSize: number, signal: AbortSignal | undefined): Promise<number> {
  const idle = handles.map(handle => ({ handle, ready: Promise.resolve() }))
  let offset = start
  for await (const block of chunked(source, blockSize)) {
    // The first descriptor takes the first block: the server would treat a file it wrote nothing to as unchanged.
    const lane = offset === start ? idle[0]! : await Promise.race(idle.map(l => l.ready.then(() => l)))
    lane.ready = lane.handle.write(offset, block, { signal })
    // Reported by the race above or at the end.
    lane.ready.catch(() => undefined)
    offset += block.length
  }
  await Promise.all(idle.map(l => l.ready))
  return offset
}
