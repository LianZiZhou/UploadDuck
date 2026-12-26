import type { ListOptions, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { dirname, isDescendant, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { DRIVES, located, quote } from './api.ts'
import { driveItem, revisionItem, toItem, toItems } from './items.ts'
import { corpusOf, DRIVE_FIELDS, EVERYWHERE, inTrash, isFixed, isSharedDrive, MY_DRIVE, placeOf, SHARED_DRIVES, SHARED_WITH_ME, TRASH } from './tree.ts'
import type { DriveTree } from './tree.ts'
import { toSegment } from './names.ts'
import type { DriveFile, SharedDrive } from './types.ts'
import { getRevision, previousVersions } from './versions.ts'

function fixedItem(tree: DriveTree, path: string): RemoteItem {
  if (isRoot(path)) return makeItem(path, 'directory', { writable: false })
  if (path === MY_DRIVE) return makeItem(path, 'volume', toItem(tree, path, tree.root).attributes, { fileId: tree.root.id })
  return makeItem(path, 'volume', { writable: path === SHARED_DRIVES })
}

export async function* list(tree: DriveTree, directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const { signal, versions } = options
  const { path } = directory
  try {
    throwIfAborted(signal)
    if (isRoot(path)) return void (yield [MY_DRIVE, SHARED_WITH_ME, SHARED_DRIVES, ...(versions ? [TRASH] : [])].map(p => fixedItem(tree, p)))
    placeOf(path)
    if (path === SHARED_DRIVES) return void (yield (await tree.drives(signal)).map(drive => driveItem(path, drive)))
    let empty = true
    for await (const files of tree.children(directory, signal)) {
      // References without the id of their folder mean the one that was opened last.
      if (directory.fileId !== undefined) tree.cache.remember(path, directory.fileId)
      if (!files.length) continue
      empty = false
      yield await toItems(tree, path, files, signal)
      if (versions) yield await previousVersions(tree, path, files, signal)
    }
    // A remembered folder that somebody else has deleted looks empty.
    if (empty && !isFixed(path)) await stat(tree, directory, options)
  } catch (e) {
    throw located(e, path, signal)
  }
}

export async function stat(tree: DriveTree, ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
  const { signal } = options
  const { path } = ref
  try {
    throwIfAborted(signal)
    placeOf(path)
    if (isFixed(path)) return fixedItem(tree, path)
    const file = await tree.find(ref, signal)
    if (ref.versionId !== undefined) return revisionItem(ref, file.id, await getRevision(tree, file.id, ref.versionId, signal))
    if (isSharedDrive(path)) {
      return driveItem(SHARED_DRIVES, await tree.api.json<SharedDrive>({ url: `${DRIVES}/${encodeURIComponent(file.id)}`, query: { fields: DRIVE_FIELDS }, ...(signal && { signal }) }))
    }
    // A file keeps its id when it is moved to the trash, but it is gone from its folder.
    if (Boolean(file.trashed) !== inTrash(path)) throw new BackendError('not-found')
    return (await toItems(tree, dirname(path), [file], signal))[0]!
  } catch (e) {
    throw located(e, path, signal)
  }
}

/**
 * Searches with the index of the server, which finds words by their beginning in names and contents. Queries with wildcards
 * only refer to names.
 */
export async function* search(tree: DriveTree, directory: PathRef, query: string, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const { signal } = options
  const { path } = directory
  try {
    throwIfAborted(signal)
    const text = query.trim()
    if (!text) return
    const trashed = path === TRASH || inTrash(path)
    placeOf(path)
    const folder = isFixed(path) && path !== MY_DRIVE ? undefined : await tree.folder(directory, signal)
    const corpus = trashed || isRoot(path) || path === SHARED_DRIVES ? EVERYWHERE : corpusOf(folder ?? {})
    const wildcards = /[*?]/.test(text)
    const pattern = globToRegExp(text)
    const paths = new SearchPaths(tree, directory, folder)
    const terms = [`trashed = ${trashed}`, ...(wildcards ? prefixes(text).map(p => `name contains ${quote(p)}`) : [`(name contains ${quote(text)} or fullText contains ${quote(text)})`])]
    for await (const page of tree.files({ q: terms.join(' and '), corpus }, signal)) {
      const files = wildcards ? page.filter(f => pattern.test(tree.title(f))) : page
      const found = await paths.locate(files, signal)
      const targets = await tree.targets(found.map(f => f.file), signal)
      if (found.length) yield found.map(f => toItem(tree, f.path, f.file, targets.get(f.file.shortcutDetails?.targetId ?? '') ?? null))
    }
  } catch (e) {
    throw located(e, path, signal)
  }
}

/**
 * Literal pieces of a pattern that the index can find: those at the beginning of a word, which an underscore does not end. The
 * others are only compared here.
 */
function prefixes(pattern: string): string[] {
  return pattern.split(/[*?]+/).filter((piece, i) => piece.trim() && (i === 0 || /^[^\p{L}\p{N}_]/u.test(piece)))
}

/** Results only name their parent folder. The paths are put together from the folders above, which are fetched level by level. */
class SearchPaths {
  readonly #tree: DriveTree
  readonly #directory: PathRef
  readonly #folder: DriveFile | undefined
  /** Folders with a known path, by id. */
  readonly #bases: Map<string, string>
  /** Undefined for folders that the user cannot access. */
  readonly #parents = new Map<string, DriveFile | undefined>()
  #drives = false

  /** `folder` is the one at `directory`, or undefined for a collection such as `Shared with me`. */
  constructor(tree: DriveTree, directory: PathRef, folder: DriveFile | undefined) {
    this.#tree = tree
    this.#directory = directory
    this.#folder = folder
    this.#bases = new Map([[tree.root.id, MY_DRIVE]])
    if (folder) this.#bases.set(folder.id, directory.path)
  }

  /** Files below the directory with their paths. */
  async locate(files: DriveFile[], signal?: AbortSignal): Promise<{ file: DriveFile; path: string }[]> {
    if (!this.#drives && files.some(f => f.driveId)) {
      this.#drives = true
      for (const d of await this.#tree.drives(signal)) if (!this.#bases.has(d.id)) this.#bases.set(d.id, joinPath(SHARED_DRIVES, toSegment(d.name)))
    }
    const missing = (list: Iterable<DriveFile | undefined>) => [...new Set([...list].flatMap(f => f?.parents?.slice(0, 1) ?? []))].filter(id => !this.#bases.has(id) && !this.#parents.has(id))
    for (let ids = missing(files); ids.length;) {
      const folders = await this.#tree.getAll(ids, signal)
      for (const id of ids) this.#parents.set(id, folders.get(id))
      ids = missing(folders.values())
    }
    return files.flatMap(file => { const path = this.#path(file); return path === undefined ? [] : [{ file, path }] })
  }

  #path(file: DriveFile): string | undefined {
    let path = ''
    for (let f: DriveFile | undefined = file; f; f = this.#parents.get(f.parents?.[0] ?? '')) {
      path = `/${this.#tree.segment(f)}${path}`
      const parent = f.parents?.[0] ?? ''
      const base = f.trashed && f.explicitlyTrashed !== false && parent !== this.#folder?.id ? TRASH : this.#bases.get(parent)
      if (base === undefined) continue
      // Several folders may have the same path, therefore the id decides.
      if (this.#folder) return parent === this.#folder.id ? base + path : undefined
      return isDescendant(base + path, this.#directory.path) ? base + path : undefined
    }
    return !this.#folder && isDescendant(SHARED_WITH_ME + path, this.#directory.path) ? SHARED_WITH_ME + path : undefined
  }
}

