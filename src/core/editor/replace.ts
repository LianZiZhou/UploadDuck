import { createReadStream } from 'node:fs'
import mime from 'mime'
import type { OptionReader } from '../contracts/context.ts'
import type { ItemAttributes, PathRef, RemoteItem } from '../contracts/item.ts'
import type { CustomVersioning } from '../contracts/services.ts'
import type { Session, WriteOptions } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { temporaryName } from '../transfer/names.ts'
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

export interface ReplaceOptions {
  options: OptionReader
  versioning: CustomVersioning
  /** Part of the name of the temporary file, the same for all attempts of one upload. */
  temporaryId: string
  /** An earlier attempt has failed and may have done a part of the work. */
  repeated?: boolean
}

/**
 * Uploads a local file over `file`, keeps what the server knows about it and returns its new address. `current` is undefined
 * when it was deleted meanwhile.
 */
export async function replaceFile(session: Session, file: PathRef, current: RemoteItem | undefined, source: { path: string; size: number }, o: ReplaceOptions): Promise<PathRef> {
  const { features, descriptor } = session, { versioning } = o
  if (!features.write) throw new BackendError('unsupported', 'The connection is read-only', { path: file.path })
  const write = async (target: PathRef, exists: boolean, attributes: Partial<WriteOptions>): Promise<PathRef> => {
    const content = createReadStream(source.path)
    // Whoever reads learns about a failure. Without a listener, one that comes after the end of the upload would end the program.
    content.on('error', () => undefined)
    try { return (await features.write!(target, content, { ...attributes, size: source.size, exists })).ref } finally { content.destroy() }
  }
  const known = current?.attributes
  const contentType = known?.contentType ?? mime.getType(file.path) ?? undefined
  // Uploads replace the access control list; it is not part of ordinary listings.
  const acl = current && descriptor.category === 'storage' ? known?.acl ?? await features.acl?.get(file).catch(() => undefined) : undefined
  const attributes: Partial<WriteOptions> = {
    ...(contentType !== undefined && { contentType }), ...(known?.metadata && { metadata: known.metadata }), ...(known?.mode !== undefined && { mode: known.mode }),
    ...(known?.storageClass !== undefined && { storageClass: known.storageClass }), ...(known?.encryption && { encryption: known.encryption }), ...(acl && { acl }),
  }
  /** Keeps the current file as a version while `replace` puts the new one in its place. */
  const keepingVersion = async <T>(replace: () => Promise<T>): Promise<T> => {
    const present = current && versioning.enabled(session, file) ? await statOrUndefined(session, file) : undefined
    // The earlier attempt has moved the old file already, or even stored the new one.
    if (!present || (o.repeated && !sameRevision(present.attributes, current!.attributes))) return replace()
    await versioning.save(session, file)
    try { return await replace() } catch (e) {
      // Nothing is lost, but the file would be missing at its place.
      await restore().catch(() => undefined)
      throw e
    }
  }
  const restore = async () => {
    const [latest] = await versioning.list(session, file)
    if (!latest) return
    if (await statOrUndefined(session, file)) await features.delete!.run([file])
    await versioning.revert(session, latest)
  }

  // Servers with plain files show half-written content during an upload. Renaming would replace a link by a file.
  const temporary: PathRef = { type: 'file', ...(file.parentId !== undefined && { parentId: file.parentId }), path: joinPath(dirname(file.path), temporaryName(basename(file.path), o.options.getString('queue.upload.file.temporary.format', '{0}-{1}'), o.temporaryId)) }
  const indirect = current?.type === 'file' && (descriptor.category === 'server' || descriptor.category === 'local')
    && o.options.getBoolean('editor.upload.temporary', true) && features.delete && features.move?.supported(temporary, file)
  if (indirect) {
    try {
      await write(temporary, o.repeated === true, attributes)
      await keepingVersion(() => features.move!.run(temporary, file, { overwrite: true }))
      return currentRef(file)
    } catch (e) {
      await features.delete!.run([temporary]).catch(() => undefined)
      // The folder may not allow new files although the file itself is writable.
      if (!['access-denied', 'unsupported', 'conflict'].includes(toBackendError(e).code)) throw e
    }
  }
  const direct = () => write(file, current !== undefined, attributes)
  try { return await keepingVersion(direct) } catch (e) {
    // Versions are refused where the folder does not allow new files.
    if (toBackendError(e).code !== 'access-denied') throw e
    return direct()
  }
}
