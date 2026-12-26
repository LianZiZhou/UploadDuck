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
  /** What the attempts of one upload have done so far; one object for all of them. */
  progress: Progress
}
export interface Progress {
  /** An earlier attempt has failed and may have done a part of the work. */
  repeated?: boolean
  /** Uploaded, but not in its place yet. */
  temporary?: PathRef
  /** The old file is among the versions, or may be there because the answer was lost. */
  archived?: 'yes' | 'maybe'
}

/**
 * Uploads a local file over `file`, keeps what the server knows about it and returns its new address. `current` is undefined
 * when it was deleted meanwhile. Leaves everything as it is when it fails, for the next attempt; the last one is followed by
 * `undoReplace`.
 */
export async function replaceFile(session: Session, file: PathRef, current: RemoteItem | undefined, source: { path: string; size: number }, o: ReplaceOptions): Promise<PathRef> {
  const { features, descriptor } = session, { versioning, progress } = o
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
    const present = current && progress.archived !== 'yes' && versioning.enabled(session, file) ? await statOrUndefined(session, file) : undefined
    // The earlier attempt has moved the old file already, or even stored the new one.
    if (!present || (progress.repeated && !sameRevision(present.attributes, current!.attributes))) return replace()
    progress.archived = 'maybe'
    await versioning.save(session, file)
    progress.archived = 'yes'
    return replace()
  }

  // Servers with plain files show half-written content during an upload. Renaming would replace a link by a file.
  const temporary: PathRef = { type: 'file', ...(file.parentId !== undefined && { parentId: file.parentId }), path: joinPath(dirname(file.path), temporaryName(basename(file.path), o.options.getString('queue.upload.file.temporary.format', '{0}-{1}'), o.temporaryId)) }
  const indirect = current?.type === 'file' && (descriptor.category === 'server' || descriptor.category === 'local')
    && o.options.getBoolean('editor.upload.temporary', true) && features.delete && features.move?.supported(temporary, file)
  if (indirect) {
    const exists = progress.temporary !== undefined
    progress.temporary = temporary
    try {
      await write(temporary, exists, attributes)
      await keepingVersion(() => features.move!.run(temporary, file, { overwrite: true }))
      delete progress.temporary
      return currentRef(file)
    } catch (e) {
      // The folder may not allow new files although the file itself is writable. The server has answered, so that no other
      // request is on its way.
      if (!['access-denied', 'unsupported', 'conflict'].includes(toBackendError(e).code)) throw e
      await features.delete!.run([temporary]).then(() => { delete progress.temporary }, () => undefined)
    }
  }
  const direct = () => write(file, current !== undefined, attributes)
  try { return await keepingVersion(direct) } catch (e) {
    // Versions are refused where the folder does not allow new files.
    if (toBackendError(e).code !== 'access-denied') throw e
    return direct()
  }
}

/**
 * Puts everything back after the last attempt has failed. Never between two attempts: a server may carry out a deletion late,
 * when its connection is long broken, and would delete what the next attempt has stored.
 */
export async function undoReplace(session: Session, file: PathRef, { versioning, progress }: ReplaceOptions): Promise<void> {
  const { features } = session
  if (progress.temporary) await features.delete?.run([progress.temporary]).catch(() => undefined)
  if (!progress.archived) return
  const present = await statOrUndefined(session, file)
  // As long as the file is there, it may be the old one, and the latest version much older.
  if (present && progress.archived === 'maybe') return
  // Nothing is lost, but the file would be missing at its place.
  const [latest] = await versioning.list(session, file)
  if (!latest) return
  if (present) await features.delete!.run([file])
  await versioning.revert(session, latest)
}
