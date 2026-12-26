import { randomUUID } from 'node:crypto'
import type { CopyFeature, DeleteFeature, MkdirOptions, MoveFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { basename, dirname, isFolder } from '../../core/util/paths.ts'
import { DRIVES, FILES, isNotFound, located, quote } from './api.ts'
import type { BatchCall } from './api.ts'
import { driveItem, toItem, toItems } from './items.ts'
import { toName } from './names.ts'
import { corpusOf, DRIVE_FIELDS, inTrash, isFixed, isSharedDrive, parentIdOf, SHARED_DRIVES, SHARED_WITH_ME } from './tree.ts'
import type { DriveTree } from './tree.ts'
import { FILE_FIELDS, FOLDER, GOOGLE_TYPE } from './types.ts'
import type { DriveFile, SharedDrive } from './types.ts'

/** Calls per batch request; also the number of files after which progress is reported. */
const GROUP = 100
const PARALLEL_COPIES = 4
const RESULT = { supportsAllDrives: true, fields: FILE_FIELDS }

type Relocation = OpOptions & { overwrite?: boolean }
const fileUrl = (id: string): string => `${FILES}/${encodeURIComponent(id)}`
const sameFolder = (a: PathRef, b: PathRef): boolean => dirname(a.path) === dirname(b.path)
/** Path of the shared drive, or the top-level folder. */
const driveOf = (path: string): string => path.split('/').slice(0, path.startsWith(SHARED_DRIVES + '/') ? 3 : 2).join('/')

export async function mkdir(tree: DriveTree, ref: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
  const { signal } = options
  const { path } = ref
  try {
    throwIfAborted(signal)
    if (isSharedDrive(path)) return await createDrive(tree, basename(path), signal)
    tree.checkWritable(ref)
    return await tree.cache.exclusive(path, async () => {
      const { fileId: _, ...place } = ref
      if (await tree.occupant({ ...place, type: 'directory' }, signal)) throw new BackendError('conflict', 'A file or folder with the same name already exists')
      const folder = await createFolder(tree, toName(basename(path)), await tree.parent(ref, signal), signal, path)
      tree.checkStored(folder, path)
      return toItem(tree, path, folder)
    }, signal)
  } catch (e) {
    throw located(e, path, signal)
  }
}

async function createFolder(tree: DriveTree, name: string, parent: DriveFile, signal?: AbortSignal, path?: string): Promise<DriveFile> {
  const id = await tree.reserve(path, parent.id, signal)
  const folder = await tree.create(id, () => tree.api.json<DriveFile>({
    method: 'POST', url: FILES, query: RESULT, json: { id, name, mimeType: FOLDER, parents: [parent.id] }, ids: [parent.id], repeat: 'throttled', ...(signal && { signal }),
  }), signal)
  tree.cache.keep(folder)
  return folder
}

async function createDrive(tree: DriveTree, segment: string, signal?: AbortSignal): Promise<RemoteItem> {
  const name = toName(segment)
  const existing = async () => (await tree.drives(signal)).find(d => d.name === name)
  if (await existing()) throw new BackendError('conflict', 'A shared drive with the same name already exists')
  // The request id prevents that a repeated request creates another drive, but the answer is an error then.
  const query = { requestId: randomUUID(), fields: DRIVE_FIELDS }
  const drive = await tree.api.once(() => tree.api.json<SharedDrive>({ method: 'POST', url: DRIVES, query, json: { name }, repeat: 'throttled', ...(signal && { signal }) }), existing, signal)
  return driveItem(SHARED_DRIVES, drive)
}

/** Removes what a move or copy has replaced. Drive accepts equal names, therefore this can wait until the new file is in place. */
async function discard(tree: DriveTree, file: DriveFile, signal?: AbortSignal): Promise<void> {
  const trash = tree.options.getBoolean('browser.delete.trash', true)
  const send = async (toTrash: boolean) => (await tree.api.request({
    ...(toTrash ? { method: 'PATCH', json: { trashed: true }, query: { supportsAllDrives: true, fields: 'id' } } : { method: 'DELETE', query: { supportsAllDrives: true } }),
    url: fileUrl(file.id), ids: [file.id], ...(signal && { signal }),
  })).discard()
  try { await send(trash) } catch (e) {
    if (isNotFound(e)) return
    // Content managers of a shared drive may use the trash, but not delete for good.
    if (trash || toBackendError(e).code !== 'access-denied') throw e
    await send(true)
  }
}

/** The target with the id of its folder, as far as it is known. Ids that were only taken over from the source do not count. */
function placeFor(file: DriveFile, source: PathRef, { fileId, parentId, ...target }: PathRef): PathRef {
  const stays = sameFolder(source, target)
  // An item that stays in its folder tells which one that is, should several folders have the same path.
  const folder = parentId === undefined || (parentId === source.parentId && !stays) ? stays ? file.parents?.[0] : undefined : parentId
  return { ...target, ...(fileId !== undefined && fileId !== file.id && { fileId }), ...(folder !== undefined && { parentId: folder }) }
}

async function replaced(tree: DriveTree, place: PathRef, options: Relocation, self?: string): Promise<DriveFile | undefined> {
  const existing = await tree.occupant(place, options.signal, self)
  if (existing && !options.overwrite) throw new BackendError('conflict', 'A file or folder with the same name already exists')
  return existing
}

function canMove(source: PathRef, target: PathRef): boolean {
  if (source.versionId !== undefined || isFixed(source.path) || isFixed(target.path) || inTrash(target.path)) return false
  if (isSharedDrive(source.path) || isSharedDrive(target.path)) return isSharedDrive(source.path) && isSharedDrive(target.path)
  if (dirname(target.path) === SHARED_WITH_ME) return sameFolder(source, target)
  // Google Drive refuses to move folders into a shared drive.
  return !isFolder(source) || !target.path.startsWith(SHARED_DRIVES + '/') || driveOf(source.path) === driveOf(target.path)
}

function canCopy(source: PathRef, target: PathRef): boolean {
  return source.versionId === undefined && !isFixed(source.path) && !isFixed(target.path) && !isSharedDrive(target.path)
    && !inTrash(target.path) && dirname(target.path) !== SHARED_WITH_ME
}

export function moving(tree: DriveTree): MoveFeature {
  return {
    recursive: true, supported: canMove,
    async run(source, target, options = {}) {
      const { signal } = options
      try {
        throwIfAborted(signal)
        if (!canMove(source, target)) throw new BackendError('unsupported', 'Google Drive cannot move this item to the selected folder')
        if (isSharedDrive(source.path)) return await renameDrive(tree, source, basename(target.path), signal)
        return await move(tree, source, target, options)
      } catch (e) {
        throw located(e, source.path, signal)
      }
    },
  }
}

async function renameDrive(tree: DriveTree, source: PathRef, segment: string, signal?: AbortSignal): Promise<RemoteItem> {
  const { id } = await tree.select(source, signal)
  const name = toName(segment)
  if ((await tree.drives(signal)).some(d => d.name === name && d.id !== id)) throw new BackendError('conflict', 'A shared drive with the same name already exists')
  const drive = await tree.api.json<SharedDrive>({ method: 'PATCH', url: `${DRIVES}/${encodeURIComponent(id)}`, query: { fields: DRIVE_FIELDS }, json: { name }, ...(signal && { signal }) })
  tree.cache.forget(source.path)
  return driveItem(SHARED_DRIVES, drive)
}

async function move(tree: DriveTree, source: PathRef, target: PathRef, options: Relocation): Promise<RemoteItem> {
  const { signal } = options
  const file = await tree.select(source, signal)
  if (file.trashed && !inTrash(source.path)) throw new BackendError('not-found')
  const place = placeFor(file, source, target)
  const existing = await replaced(tree, place, options, file.id)
  const old = file.parents ?? []
  // Two folders with the same path are still two folders.
  const parent = sameFolder(source, target) && place.parentId === old[0] ? undefined : await tree.parent(place, signal)
  const relocated = parent !== undefined && !old.includes(parent.id)
  const name = tree.nameFor(file, basename(target.path))
  const moved = await tree.api.once(() => tree.api.json<DriveFile>({
    method: 'PATCH', url: fileUrl(file.id), ids: [file.id, ...old, ...(parent ? [parent.id] : [])],
    repeat: 'throttled',
    query: { ...RESULT, ...(relocated && { addParents: parent.id, ...(old.length && { removeParents: old.join(',') }) }) },
    json: {
      ...(name !== file.name && { name }), ...(file.trashed && { trashed: false }),
      // Renaming a file does not modify its content.
      ...(file.modifiedTime && file.mimeType !== FOLDER && { modifiedTime: file.modifiedTime }),
    },
    ...(signal && { signal }),
  }), async () => {
    const now = await tree.get(file.id, signal)
    return now.name === name && !now.trashed && (parent === undefined || now.parents?.includes(parent.id)) ? now : undefined
  }, signal)
  tree.checkStored(moved, target.path)
  tree.cache.keep(moved)
  tree.cache.forget(source.path, old[0])
  tree.cache.forget(target.path)
  tree.cache.remember(target.path, moved.id, parentIdOf(target.path, moved))
  if (existing) await discard(tree, existing, signal)
  return (await toItems(tree, dirname(target.path), [moved], signal))[0]!
}

export function copying(tree: DriveTree): CopyFeature {
  return {
    recursive: true, supported: canCopy,
    async run(source, target, options = {}) {
      const { signal } = options
      try {
        throwIfAborted(signal)
        if (!canCopy(source, target)) throw new BackendError('unsupported', 'Google Drive cannot copy this item to the selected folder')
        const file = await tree.find(source, signal)
        if (file.trashed && !inTrash(source.path)) throw new BackendError('not-found')
        const place = placeFor(file, source, target)
        const existing = await replaced(tree, place, options)
        // A copy in its own place would only lose the versions and permissions.
        if (existing?.id === file.id) return (await toItems(tree, dirname(target.path), [file], signal))[0]!
        const parent = await tree.parent(place, signal)
        const name = tree.nameFor(file, basename(target.path))
        const path = existing ? undefined : target.path
        const copy = file.mimeType === FOLDER ? await copyFolder(tree, file, parent, name, signal, path) : await copyFile(tree, file, parent, name, signal, path)
        tree.checkStored(copy, target.path)
        if (existing) await discard(tree, existing, signal)
        tree.cache.keep(copy)
        tree.cache.forget(target.path)
        tree.cache.remember(target.path, copy.id, parentIdOf(target.path, copy))
        return (await toItems(tree, dirname(target.path), [copy], signal))[0]!
      } catch (e) {
        throw located(e, source.path, signal)
      }
    },
  }
}

async function copyFile(tree: DriveTree, file: DriveFile, parent: DriveFile, name: string, signal?: AbortSignal, path?: string): Promise<DriveFile> {
  const send = (id?: string) => tree.api.json<DriveFile>({
    method: 'POST', url: `${fileUrl(file.id)}/copy`, query: RESULT, ids: [file.id, parent.id], repeat: 'throttled', slow: true,
    json: { ...(id !== undefined && { id }), name, parents: [parent.id], ...(file.modifiedTime && { modifiedTime: file.modifiedTime }) }, ...(signal && { signal }),
  })
  // Google documents and shortcuts do not accept reserved ids.
  if (file.mimeType.startsWith(GOOGLE_TYPE)) return send()
  const id = await tree.reserve(path, parent.id, signal)
  return tree.create(id, () => send(id), signal)
}

/** There is no request to copy a folder; it is copied file by file. */
async function copyFolder(tree: DriveTree, folder: DriveFile, parent: DriveFile, name: string, signal?: AbortSignal, path?: string): Promise<DriveFile> {
  const copy = await createFolder(tree, name, parent, signal, path)
  const pending = [{ from: folder, to: copy }]
  try {
    for (let next; (next = pending.pop());) {
      const { from, to } = next
      for await (const page of tree.files({ q: `${quote(from.id)} in parents and trashed = ${from.trashed === true}`, corpus: corpusOf(from), ids: [from.id] }, signal)) {
        await mapLimit(page, PARALLEL_COPIES, async file => {
          // The copy may be inside of the folder that is copied.
          if (file.id === copy.id) return
          if (file.mimeType === FOLDER) pending.push({ from: file, to: await createFolder(tree, file.name, to, signal) })
          else await copyFile(tree, file, to, file.name, signal)
        })
      }
    }
  } catch (e) {
    // An incomplete copy must not be mistaken for a complete one.
    await discard(tree, copy, AbortSignal.timeout(10_000)).catch(() => {})
    throw e
  }
  return copy
}

export function deletion(tree: DriveTree): DeleteFeature {
  return {
    recursive: true,
    run: (items, options) => remove(tree, items, false, options),
    trash: (items, options) => remove(tree, items, true, options),
  }
}

function removal(ref: PathRef, id: string, trash: boolean): BatchCall {
  const ids = [id]
  if (isSharedDrive(ref.path)) return { method: 'DELETE', url: `${DRIVES}/${encodeURIComponent(id)}` }
  if (ref.versionId !== undefined) return { method: 'DELETE', url: `${fileUrl(id)}/revisions/${encodeURIComponent(ref.versionId)}`, ids }
  // What is deleted from the trash is meant to be gone.
  if (trash && !inTrash(ref.path)) return { method: 'PATCH', url: fileUrl(id), query: { supportsAllDrives: true, fields: 'id' }, json: { trashed: true }, ids }
  return { method: 'DELETE', url: fileUrl(id), query: { supportsAllDrives: true }, ids }
}

async function remove(tree: DriveTree, items: PathRef[], trash: boolean, options: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
  const { signal, onDeleted } = options
  throwIfAborted(signal)
  const fixed = items.find(i => isFixed(i.path))
  if (fixed) throw new BackendError('access-denied', 'This folder cannot be deleted', { path: fixed.path })
  // Folders are removed with their contents, and the calls of a batch run in any order.
  const paths = new Set(items.filter(i => i.versionId === undefined).map(i => i.path))
  const nested = new Set(items.filter(i => { for (let p = dirname(i.path); p !== '/'; p = dirname(p)) if (paths.has(p)) return true; return false }))
  const groups = [items.filter(i => !nested.has(i)), [...nested]].flatMap(list => Array.from({ length: Math.ceil(list.length / GROUP) }, (_, n) => list.slice(n * GROUP, (n + 1) * GROUP)))
  for (const group of groups) {
    const found = await mapLimit(group, PARALLEL_COPIES, async ref => {
      try {
        if (ref.fileId !== undefined && !nested.has(ref)) return { ref, id: ref.fileId }
        const file = await tree.select(ref, signal)
        // In the trash already, together with its folder.
        return { ref, id: file.trashed && !inTrash(ref.path) ? undefined : file.id }
      } catch (e) {
        if (nested.has(ref) && isNotFound(e)) return { ref, id: undefined }
        throw located(e, ref.path, signal)
      }
    })
    const present = found.flatMap(({ ref, id }) => id === undefined ? [] : [{ ref, id }])
    const results = await tree.api.batch<unknown>(present.map(({ ref, id }) => removal(ref, id, trash)), signal).catch((e: unknown) => { throw located(e, group[0]!.path, signal) })
    for (const { ref, id } of found) if (id === undefined) onDeleted?.(ref)
    let failure: BackendError | undefined
    for (const [i, { error }] of results.entries()) {
      const { ref } = present[i]!
      // Items that are gone are fine: the reply to an earlier attempt may have been lost.
      if (error && !isNotFound(error)) { failure ??= located(error, ref.path, signal); continue }
      if (ref.versionId === undefined) tree.cache.forget(ref.path, ref.parentId)
      onDeleted?.(ref)
    }
    if (failure) throw failure
  }
}
