import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import mime from 'mime'
import type { OptionReader } from '../contracts/context.ts'
import type { ItemAttributes, PathRef, RemoteItem } from '../contracts/item.ts'
import type { CustomVersioning } from '../contracts/services.ts'
import type { Session, WriteOptions } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { basename, dirname, joinPath, refOf } from '../util/paths.ts'

/** Whether two observations show the same content. Uses the strongest property both have. */
export function sameRevision(a: ItemAttributes, b: ItemAttributes): boolean {
  if (a.checksum && b.checksum && a.checksum.algorithm === b.checksum.algorithm) return a.checksum.hash === b.checksum.hash
  if (a.etag !== undefined && b.etag !== undefined) return a.etag === b.etag
  if (a.revision !== undefined && b.revision !== undefined) return a.revision === b.revision
  return a.size === b.size && a.modified === b.modified
}

/** The current file, without the version a listing may have pinned. */
export function currentRef(file: PathRef): PathRef {
  const { versionId: _, ...ref } = refOf(file)
  return ref
}

export async function statOrUndefined(session: Session, file: PathRef, signal?: AbortSignal): Promise<RemoteItem | undefined> {
  try { return await session.features.stat(file, signal ? { signal } : {}) } catch (e) {
    if (toBackendError(e).code === 'not-found') return undefined
    throw e
  }
}

export interface ReplaceOptions { options: OptionReader; versioning: CustomVersioning; signal?: AbortSignal }

/** Uploads a local file over `file` and keeps what the server knows about it. `current` is undefined when it was deleted meanwhile. */
export async function replaceFile(session: Session, file: PathRef, current: RemoteItem | undefined, source: { path: string; size: number }, o: ReplaceOptions): Promise<void> {
  const { features, descriptor } = session
  if (!features.write) throw new BackendError('unsupported', 'The connection is read-only', { path: file.path })
  const signal = o.signal ? { signal: o.signal } : {}
  const write = async (target: PathRef, exists: boolean, attributes: Partial<WriteOptions>) => {
    const content = createReadStream(source.path)
    try { await features.write!(target, content, { ...attributes, size: source.size, exists, ...signal }) } finally { content.destroy() }
  }
  const known = current?.attributes
  const contentType = known?.contentType ?? mime.getType(file.path) ?? undefined
  // Uploads replace the access control list; it is not part of ordinary listings.
  const acl = current && descriptor.category === 'storage' ? known?.acl ?? await features.acl?.get(file, signal).catch(() => undefined) : undefined
  const attributes: Partial<WriteOptions> = {
    ...(contentType !== undefined && { contentType }), ...(known?.metadata && { metadata: known.metadata }), ...(known?.mode !== undefined && { mode: known.mode }),
    ...(known?.storageClass !== undefined && { storageClass: known.storageClass }), ...(known?.encryption && { encryption: known.encryption }), ...(acl && { acl }),
  }
  /** A repeated attempt may find that the previous one has moved the file already. */
  const saveVersion = async () => {
    if (current && o.versioning.enabled(session, file) && await statOrUndefined(session, file, o.signal)) await o.versioning.save(session, file, o.signal)
  }

  // Servers with plain files show half-written content during an upload. Renaming would replace a link by a file.
  const temporary: PathRef = { type: 'file', path: joinPath(dirname(file.path), o.options.getString('queue.upload.file.temporary.format', '{0}-{1}').replace('{0}', () => basename(file.path)).replace('{1}', () => randomUUID())) }
  const indirect = current?.type === 'file' && (descriptor.category === 'server' || descriptor.category === 'local')
    && o.options.getBoolean('editor.upload.temporary', true) && features.delete && features.move?.supported(temporary, file)
  if (indirect) {
    try {
      await write(temporary, false, attributes)
      await saveVersion()
      await features.move!.run(temporary, file, { overwrite: true, ...signal })
      return
    } catch (e) {
      await features.delete!.run([temporary]).catch(() => undefined)
      // The folder may not allow new files although the file itself is writable.
      const { code } = toBackendError(e)
      if (o.signal?.aborted || !['access-denied', 'unsupported', 'conflict'].includes(code)) throw e
    }
  }
  await saveVersion().catch(e => { if (toBackendError(e).code !== 'access-denied') throw e })
  await write(file, current !== undefined, attributes)
}
