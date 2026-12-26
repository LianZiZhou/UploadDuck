import { randomUUID } from 'node:crypto'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { mapLimit, sleep } from '../../core/util/async.ts'
import { basename, dirname, joinPath } from '../../core/util/paths.ts'
import { abandon, call, closeFile, closing, copyContents, creation, getStatus, on, once, openAndClose, openDirectory, openFile, readDirectory, setTimes, settle, truncate } from './files.ts'
import type { OpenFile, Parameters } from './files.ts'
import { Access, Attribute, close, Disposition, Options, parseSecurity, querySecurity, RELATED_FILE, setBasicInfo, setDeletion, setRename, setSecurity, Share } from './messages.ts'
import type { DirectoryEntry } from './messages.ts'
import { isEntryName } from './names.ts'
import type { Place } from './namespace.ts'
import { DFS_LINK, isLink } from './reparse.ts'
import { hasOwnPermissions } from './security.ts'
import { expectStatus, interruptible } from './server.ts'
import { hasStatus, SmbError, Status } from './status.ts'

/** Renaming, replacing and deleting: whatever happens on the way, either the old or the new file has to exist. */

/** Attributes that clients may change ([MS-FSCC] 2.6). */
const SETTABLE = Attribute.READONLY | Attribute.HIDDEN | Attribute.SYSTEM | Attribute.ARCHIVE

const refused = (place: Place) => new SmbError(Status.ACCESS_DENIED, { path: place.path, message: 'The server refuses the change. Another program may have the file, or one inside of the folder, in use' })
const writeProtected = (place: Place) => new SmbError(Status.ACCESS_DENIED, { path: place.path, message: 'The existing file is write-protected' })

/** With `replace`, resolves with false when the server could move the file but does not replace what is at the target. */
export async function rename(place: Place, target: Place, replace: boolean, signal?: AbortSignal): Promise<boolean> {
  const p: Parameters = { access: Access.DELETE | Access.READ_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT }
  const [opened, done] = await closing(place, [creation(place, p), on(place, setRename(RELATED_FILE, target.name, replace)), on(place, close(RELATED_FILE))], signal)
  expectStatus(opened!, place.path)
  if (replace && (done!.status === Status.ACCESS_DENIED || done!.status === Status.OBJECT_NAME_COLLISION)) return false
  if (done!.status === Status.ACCESS_DENIED) throw refused(place)
  expectStatus(done!, place.path)
  return true
}

/** New name in the folder of `place` for what is prepared or put aside there. */
const besides = (place: Place): Place => {
  const name = `.uduck-${randomUUID()}`
  return { ...place, name: [...place.name.split('\\').slice(0, -1), name].join('\\'), path: joinPath(dirname(place.path), name) }
}

/** Renames, and deletes what is at the target only when its replacement is in place. */
export async function replaceWith(place: Place, target: Place, signal?: AbortSignal): Promise<void> {
  if (await rename(place, target, true, signal)) return
  const existing = await getStatus(target, signal).catch(ignoreMissing)
  // The server does not replace folders.
  if (existing && existing.attributes & Attribute.DIRECTORY && place.name.toLowerCase() !== target.name.toLowerCase()) return replaceFolder(place, target, signal)
  if (existing && existing.attributes & Attribute.READONLY) throw writeProtected(target)
  // It does not replace open files either. Asking for exclusive access tells whether that is the reason.
  if (existing) await openAndClose(target, { access: Access.DELETE, share: Share.NONE, options: Options.OPEN_REPARSE_POINT }, signal)
  throw refused(target)
}

/** Puts the old folder aside and deletes it at the end. An abort ends the waiting, not the work: the folder must not stay under another name. */
function replaceFolder(place: Place, folder: Place, signal?: AbortSignal): Promise<void> {
  if (`${place.name}\\`.toLowerCase().startsWith(`${folder.name}\\`.toLowerCase())) throw new BackendError('conflict', 'A folder cannot be replaced by its own contents', { path: folder.path })
  const aside = besides(folder)
  const swap = async () => {
    await rename(folder, aside, false)
    try {
      await rename(place, folder, false)
    } catch (e) {
      const { code, message } = toBackendError(e)
      await rename(aside, folder, false).catch(() => { throw new BackendError(code, `${message}. The old folder is now called ${basename(aside.path)}`, { path: folder.path, cause: e }) })
      throw e
    }
    await removeTree(aside).catch(e => { throw new BackendError(toBackendError(e).code, 'The folder was replaced, but its old contents could not be deleted completely', { path: aside.path, cause: e }) })
  }
  return interruptible(swap(), signal)
}

/** Deletes a file, an empty folder or a link, including files with the read-only attribute. */
export async function remove(place: Place, signal?: AbortSignal): Promise<void> {
  const deletion = () => once(place, { access: Access.DELETE | Access.READ_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT }, setDeletion(RELATED_FILE), signal)
  try {
    await deletion()
  } catch (e) {
    if (!hasStatus(e, Status.CANNOT_DELETE)) throw e
    const { attributes } = await getStatus(place, signal)
    if (!(attributes & Attribute.READONLY)) throw e
    const setAttributes = (value: number, s?: AbortSignal) => once(place, { access: Access.WRITE_ATTRIBUTES, options: Options.OPEN_REPARSE_POINT }, setBasicInfo(RELATED_FILE, { attributes: value }), s)
    const settable = attributes & SETTABLE
    await setAttributes(settable & ~Attribute.READONLY || Attribute.NORMAL, signal)
    try { await deletion() } catch (error) {
      await settle(setAttributes(settable), signal)
      throw error
    }
  }
}

/** Deletes a folder with its contents. Links inside are removed, not followed. */
export async function removeTree(place: Place, signal?: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await remove(place, signal)
    } catch (e) {
      if (!hasStatus(e, Status.DIRECTORY_NOT_EMPTY)) throw e
      // Deleted files stay visible while another program has them open.
      if (attempt > 3) throw e
      if (attempt > 0) await sleep(100 * 2 ** attempt, signal)
    }
    const children: DirectoryEntry[] = []
    for await (const page of readDirectory(await openDirectory(place, signal), signal)) children.push(...page)
    // Checked before anything is deleted, because the folder has to stay in these cases.
    for (const { name, reparseTag } of children) {
      const path = joinPath(place.path, name)
      if (!isEntryName(name)) throw new BackendError('invalid-filename', `The folder contains an entry with the invalid name ${JSON.stringify(name)}`, { path: place.path })
      if (reparseTag === DFS_LINK) throw new BackendError('unsupported', 'The folder contains a DFS link, which can only be deleted on the server', { path })
    }
    const isFolder = (child: DirectoryEntry) => (child.attributes & Attribute.DIRECTORY) !== 0 && !isLink(child.reparseTag)
    await mapLimit(children.filter(c => !isFolder(c)), 16, child => remove(childOf(place, child.name), signal).catch(ignoreMissing))
    for (const child of children.filter(isFolder)) await removeTree(childOf(place, child.name), signal).catch(ignoreMissing)
  }
}
const ignoreMissing = (e: unknown): undefined => { if (toBackendError(e).code !== 'not-found') throw e }
/** `name` is the one that the server knows. */
export const childOf = (parent: Place, name: string): Place => ({ ...parent, name: parent.name ? `${parent.name}\\${name}` : name, path: `${parent.path}/${name}` })

/**
 * Replaces an existing file by a copy of `from`, so that it has either the old or the new contents, whatever happens.
 * Permissions, attributes and date of creation stay the same. `p` allows reading and writing.
 */
export async function replaceContents(from: OpenFile, place: Place, p: Parameters, signal?: AbortSignal): Promise<void> {
  // A link is followed here, so that its target is replaced.
  const old = await openFile(place, { access: Access.READ_ATTRIBUTES | Access.READ_CONTROL, options: Options.NON_DIRECTORY }, signal)
  let security: Buffer | 'inherited' | 'unknown'
  try {
    if (old.status.attributes & Attribute.READONLY) throw writeProtected(place)
    security = await permissionsOf(old, signal)
  } finally {
    await abandon(old, signal)
  }
  const { modified } = from.status
  if (security === 'unknown') {
    // A new file could be open to more people than the old one, so this one is overwritten like by an upload.
    const file = await openFile(place, { ...p, disposition: Disposition.OPEN }, signal)
    try {
      await copyContents(from, file, signal)
      await truncate(file, from.status.size, signal)
      await setTimes(file, { modified }, signal)
      await closeFile(file, signal)
    } catch (e) {
      await abandon(file, signal)
      throw e
    }
    return
  }
  const own = security === 'inherited' ? undefined : security
  const temporary = besides(place)
  const file = await openFile(temporary, { ...p, access: p.access | (own ? Access.WRITE_DAC : 0), share: Share.NONE, disposition: Disposition.CREATE }, signal)
    .catch(e => { throw own && hasStatus(e, Status.ACCESS_DENIED) ? new SmbError(Status.ACCESS_DENIED, { path: place.path, cause: e, message: 'The existing file has its own permissions, which cannot be transferred to a new one' }) : e })
  try {
    if (own) await call(file, setSecurity(file.id, own), signal)
    await copyContents(from, file, signal)
    await setTimes(file, { modified, created: old.status.created, attributes: old.status.attributes & SETTABLE || Attribute.NORMAL }, signal)
    await closeFile(file, signal)
    await replaceWith(temporary, place, signal)
  } catch (e) {
    await settle(abandon(file).then(() => remove(temporary)), signal)
    throw e
  }
}

/** The access control list of a file, unless it merely has what every new file in the folder gets. */
async function permissionsOf(file: OpenFile, signal?: AbortSignal): Promise<Buffer | 'inherited' | 'unknown'> {
  try {
    const descriptor = Buffer.from(parseSecurity(await call(file, querySecurity(file.id), signal)))
    return hasOwnPermissions(descriptor) ? descriptor : 'inherited'
  } catch (e) {
    if (toBackendError(e).code === 'unsupported') return 'unknown'
    throw e
  }
}
