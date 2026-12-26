import type { OptionReader, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname } from '../../core/util/paths.ts'
import { DRIVES, FILES, isNotFound, quote, reasonOf } from './api.ts'
import type { DriveApi } from './api.ts'
import type { DriveCache } from './cache.ts'
import { documentViews } from './documents.ts'
import type { DocumentView } from './documents.ts'
import { storedNames, toName, toSegment } from './names.ts'
import { FILE_FIELDS, FOLDER, SHORTCUT } from './types.ts'
import type { DriveFile, SharedDrive } from './types.ts'

export const MY_DRIVE = '/My Drive'
export const SHARED_WITH_ME = '/Shared with me'
export const SHARED_DRIVES = '/Shared Drives'
export const TRASH = '/Trash'

export type Area = 'root' | 'mydrive' | 'shared' | 'drives' | 'trash'
const AREAS: Record<string, Area> = { [MY_DRIVE]: 'mydrive', [SHARED_WITH_ME]: 'shared', [SHARED_DRIVES]: 'drives', [TRASH]: 'trash' }

/** Top-level folder that `path` belongs to and the number of its segments. */
export function placeOf(path: string): { area: Area; depth: number } {
  if (path === '/') return { area: 'root', depth: 0 }
  const parts = path.split('/')
  const area = AREAS['/' + parts[1]]
  if (!area) throw new BackendError('not-found', undefined, { path })
  return { area, depth: parts.length - 1 }
}
/** The root and the folders in it exist only in this client. */
export const isFixed = (path: string): boolean => path.split('/').length <= 2
export const isSharedDrive = (path: string): boolean => path.startsWith(SHARED_DRIVES + '/') && path.split('/').length === 3
/** Id of the folder that `file` is in at `path`. The collections of this client have none, although their items have parents elsewhere. */
export function parentIdOf(path: string, file: DriveFile): string | undefined {
  const parent = dirname(path)
  return isFixed(parent) && parent !== MY_DRIVE ? undefined : file.parents?.[0]
}
export const inTrash = (path: string): boolean => path.startsWith(TRASH + '/')

type Corpus = Record<string, string | boolean>
/** Items of shared drives are only found reliably when the drive is named. */
export const corpusOf = (file: { driveId?: string }): Corpus =>
  file.driveId ? { corpora: 'drive', driveId: file.driveId, includeItemsFromAllDrives: true } : { corpora: 'user', includeItemsFromAllDrives: true }

/** Every shared drive the user is a member of, and My Drive. */
export const EVERYWHERE: Corpus = { corpora: 'allDrives', includeItemsFromAllDrives: true }

/** A query, the folders it mentions, and a condition that the query language cannot express. */
export interface Scope { q: string; corpus: Corpus; ids?: string[]; accept?(file: DriveFile): boolean }

export const DRIVE_FIELDS = 'id,name,createdTime,hidden,capabilities(canAddChildren,canListChildren)'

const RESERVED_IDS = 100

/** The folder in which `ref` is or will be. Without `parentId` only its path is known, which several folders may have. */
const folderOf = ({ path, parentId }: PathRef): PathRef => ({ path: dirname(path), type: 'directory', ...(parentId !== undefined && { fileId: parentId }) })

/** Maps paths to Drive ids. */
export class DriveTree {
  readonly api: DriveApi
  readonly cache: DriveCache
  readonly options: OptionReader
  readonly viewOf: (mimeType: string) => DocumentView | undefined
  /** Top folder of My Drive with its real id, which is what `parents` contains. */
  readonly root: DriveFile

  constructor(api: DriveApi, cache: DriveCache, options: OptionReader, root: DriveFile) {
    this.api = api
    this.root = root
    this.cache = cache
    this.options = options
    this.viewOf = documentViews(options)
  }

  async get(id: string, signal?: AbortSignal, fields = FILE_FIELDS): Promise<DriveFile> {
    const file = await this.api.json<DriveFile>({ url: `${FILES}/${encodeURIComponent(id)}`, query: { fields, supportsAllDrives: true }, ids: [id], ...(signal && { signal }) })
    this.cache.keep(file)
    return file
  }

  /**
   * Id for a new file or folder at `path` in the folder with the id `parent`. The server creates it only once, however often the request is sent. Should its outcome
   * stay unknown, the next attempt finds the file by this id, even while lists do not contain it.
   */
  async reserve(path: string | undefined, parent: string, signal?: AbortSignal): Promise<string> {
    const { ids } = this.cache
    if (!ids.length) ids.push(...(await this.api.json<{ ids: string[] }>({ url: `${FILES}/generateIds`, query: { count: RESERVED_IDS, fields: 'ids' }, ...(signal && { signal }) })).ids)
    const id = ids.pop()!
    if (path !== undefined) this.cache.remember(path, id, parent)
    return id
  }
  /** Sends the request that creates the file with the reserved `id`. */
  create(id: string, send: () => Promise<DriveFile>, signal?: AbortSignal, fields?: string): Promise<DriveFile> {
    return this.api.once(send, () => this.get(id, signal, fields), signal)
  }

  /** Pages of files matching a query. */
  async *files(scope: Scope, signal?: AbortSignal): AsyncGenerator<DriveFile[]> {
    const drive = scope.corpus.driveId as string | undefined
    const { foreignDrives } = this.cache
    if (drive === undefined || foreignDrives.has(drive)) return void (yield* this.#pages(drive === undefined ? scope : { ...scope, corpus: corpusOf({}) }, signal))
    let started = false
    try {
      for await (const page of this.#pages(scope, signal)) { started = true; yield page }
      return
    } catch (e) {
      // Only members can search a shared drive, but others may have access to single folders in it.
      if (started || !(isNotFound(e) || reasonOf(e) === 'teamDriveMembershipRequired')) throw e
    }
    for await (const page of this.#pages({ ...scope, corpus: corpusOf({}) }, signal)) {
      if (page.length) foreignDrives.add(drive)
      yield page
    }
  }

  async *#pages(scope: Scope, signal?: AbortSignal): AsyncGenerator<DriveFile[]> {
    const { q, corpus, ids, accept } = scope
    const pageSize = Math.min(1000, Math.max(1, Math.trunc(this.options.getNumber('googledrive.list.limit', 1000))))
    const pages = this.api.pages<DriveFile>('files', FILE_FIELDS, { url: FILES, query: { q, pageSize, supportsAllDrives: true, ...corpus }, ...(ids && { ids }), ...(signal && { signal }) })
    for await (const page of pages) {
      for (const file of page) this.cache.keep(file)
      yield accept ? page.filter(accept) : page
    }
  }

  /** Pages of files in the folder at `ref`, optionally only those that match `condition`. */
  async *children(ref: PathRef, signal?: AbortSignal, condition?: string): AsyncGenerator<DriveFile[]> {
    const remembered = ref.fileId === undefined && this.cache.recent(ref.path, ref.parentId) !== undefined
    let started = false
    try {
      for await (const page of this.#children(ref, signal, condition)) { started = true; yield page }
    } catch (e) {
      // Somebody else has replaced the folder since its id was looked up.
      if (started || !remembered || !isNotFound(e)) throw e
      this.cache.forget(ref.path, ref.parentId)
      yield* this.#children(ref, signal, condition)
    }
  }

  async *#children(ref: PathRef, signal: AbortSignal | undefined, condition: string | undefined): AsyncGenerator<DriveFile[]> {
    const scope = await this.#contents(ref, signal)
    yield* this.files(condition ? { ...scope, q: `${scope.q} and (${condition})` } : scope, signal)
  }

  async drives(signal?: AbortSignal): Promise<SharedDrive[]> {
    const drives: SharedDrive[] = []
    for await (const page of this.api.pages<SharedDrive>('drives', DRIVE_FIELDS, { url: DRIVES, query: { pageSize: 100 }, ...(signal && { signal }) })) drives.push(...page)
    return drives
  }

  /** Name shown for a file: Google documents get the extension of the format they are read in. */
  title(file: DriveFile): string {
    const extension = this.#view(file)?.extension
    return extension === undefined || file.name.toLowerCase().endsWith('.' + extension) ? file.name : `${file.name}.${extension}`
  }
  segment(file: DriveFile): string { return toSegment(this.title(file)) }
  /** Name to store so that `file` appears as `segment`. */
  nameFor(file: DriveFile, segment: string): string {
    if (segment === this.segment(file)) return file.name
    const suffix = this.#view(file) && '.' + this.#view(file)!.extension
    return toName(suffix && segment.length > suffix.length && segment.toLowerCase().endsWith(suffix) ? segment.slice(0, -suffix.length) : segment)
  }
  #view(file: DriveFile): DocumentView | undefined { return this.viewOf(file.mimeType === SHORTCUT ? file.shortcutDetails?.targetMimeType ?? '' : file.mimeType) }

  /** The item at `ref`, shortcuts not followed. Rejects with `not-found`. `cached` accepts remembered properties. */
  async find(ref: PathRef, signal?: AbortSignal, cached = false): Promise<DriveFile> {
    const { area, depth } = placeOf(ref.path)
    if (depth === 1 && area === 'mydrive') return this.root
    if (depth < 2) throw new BackendError('unsupported', 'This is only possible in My Drive or in a shared drive', { path: ref.path })
    if (isSharedDrive(ref.path)) return this.#sharedDrive(ref, signal)
    if (ref.fileId !== undefined) return (cached ? this.cache.file(ref.fileId) : undefined) ?? this.get(ref.fileId, signal)
    const found = await this.lookup(ref, signal)
    if (!found.length) throw new BackendError('not-found', undefined, { path: ref.path })
    return this.#choose(ref, found)
  }

  /** The item that is to be changed. Unlike `find` this does not guess when several items have the path. */
  async select(ref: PathRef, signal?: AbortSignal): Promise<DriveFile> {
    if (ref.fileId !== undefined || isFixed(ref.path)) return this.find(ref, signal)
    let found: { id: string }[]
    if (isSharedDrive(ref.path)) found = (await this.drives(signal)).filter(d => toSegment(d.name) === basename(ref.path))
    else {
      const files = await this.lookup(ref, signal)
      const best = Math.max(...files.map(f => this.#fit(ref, f)))
      found = files.filter(f => this.#fit(ref, f) === best)
    }
    if (found.length > 1) throw new BackendError('conflict', 'Several items have this name. Select the one you mean in its folder', { path: ref.path })
    if (!found.length) throw new BackendError('not-found', undefined, { path: ref.path })
    return this.find({ ...ref, fileId: found[0]!.id }, signal)
  }

  /** Items named like the last segment of `ref` in its folder; Drive allows several. */
  async lookup(ref: PathRef, signal?: AbortSignal): Promise<DriveFile[]> {
    const segment = basename(ref.path)
    const wanted = segment.normalize('NFC')
    // Stored names are compared again, because the `=` operator ignores case.
    const names = storedNames(segment, this.#extensions).map(name => `name = ${quote(name)}`).join(' or ')
    const found: DriveFile[] = []
    for await (const page of this.children(folderOf(ref), signal, names)) found.push(...page.filter(f => this.segment(f).normalize('NFC') === wanted))
    if (!found.length) {
      const file = await this.#lagging(ref, signal)
      if (file) found.push(file)
    }
    return found
  }

  /** Lists can be a little behind. A file that was just stored here is still available by its id. */
  async #lagging(ref: PathRef, signal?: AbortSignal): Promise<DriveFile | undefined> {
    const directory = dirname(ref.path)
    if (isFixed(directory) && directory !== MY_DRIVE) return undefined
    const parent = await this.parent(ref, signal)
    const id = this.cache.last(ref.path, parent.id)
    if (id === undefined) return undefined
    const file = await this.get(id, signal).catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
    if (!file || Boolean(file.trashed) !== inTrash(ref.path) || this.segment(file) !== basename(ref.path)) return undefined
    return file.parents?.[0] === parent.id ? file : undefined
  }

  /**
   * What an operation that writes to `ref` would replace. A `fileId` counts only while the file still has that name, so that
   * a reference derived from another file cannot hit the wrong one.
   */
  async occupant(ref: PathRef, signal?: AbortSignal, self?: string): Promise<DriveFile | undefined> {
    if (ref.fileId !== undefined && ref.fileId !== self) {
      const file = await this.get(ref.fileId, signal).catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
      if (file && !file.trashed && this.segment(file).normalize('NFC') === basename(ref.path).normalize('NFC')) return file
    }
    const found = (await this.lookup(ref, signal)).filter(f => f.id !== self)
    return found.length ? this.#choose(ref, found) : undefined
  }

  /** Rejects places in which neither files nor folders can be created. */
  checkWritable(ref: PathRef): void {
    if (isFixed(ref.path) || inTrash(ref.path) || dirname(ref.path) === SHARED_WITH_ME || isSharedDrive(ref.path)) {
      throw new BackendError('access-denied', 'Files and folders can only be created in My Drive and in shared drives')
    }
  }

  /** `file` was stored at `path`. Its folder may have been trashed since it was looked up, and Drive stores it there nevertheless. */
  checkStored(file: DriveFile, path: string): void {
    if (!file.trashed) return
    this.cache.forget(dirname(path))
    for (const id of file.parents ?? []) this.cache.drop(id)
    throw new BackendError('not-found', 'The folder is in the trash', { path })
  }

  /** Folder that contains or will contain `ref`. */
  parent(ref: PathRef, signal?: AbortSignal): Promise<DriveFile> { return this.folder(folderOf(ref), signal) }

  /** Folder at `ref` with shortcuts followed; cached. */
  async folder(ref: PathRef, signal?: AbortSignal): Promise<DriveFile> {
    const recent = ref.fileId === undefined ? this.cache.recent(ref.path, ref.parentId) : undefined
    // A file with the same name may have been used in the meantime.
    const found = recent?.mimeType === FOLDER || recent?.mimeType === SHORTCUT ? recent : await this.find(ref, signal, true)
    const folder = await this.follow(found, signal)
    if (folder.mimeType !== FOLDER) throw new BackendError('not-found', 'This is not a folder', { path: ref.path })
    if (folder.trashed && !inTrash(ref.path)) throw new BackendError('not-found', 'The folder is in the trash', { path: ref.path })
    // Work in a folder named by its id does not change which one the path stands for.
    if (ref.fileId === undefined) this.cache.remember(ref.path, found.id, parentIdOf(ref.path, found))
    return folder
  }

  /** Target of a shortcut, or the file itself. `fresh` does not accept remembered properties. */
  async follow(file: DriveFile, signal?: AbortSignal, fresh = false): Promise<DriveFile> {
    if (file.mimeType !== SHORTCUT) return file
    const id = file.shortcutDetails?.targetId
    const known = id === undefined || fresh ? undefined : this.cache.file(id)
    if (known) return known
    try {
      if (id !== undefined) return await this.get(id, signal)
    } catch (e) {
      if (!isNotFound(e)) throw e
    }
    throw new BackendError('not-found', 'The target of the shortcut does not exist or is not shared with you anymore')
  }

  /** Current properties of the targets of all shortcuts in `files`, by id. Broken ones are missing. */
  async targets(files: DriveFile[], signal?: AbortSignal): Promise<Map<string, DriveFile>> {
    const ids = [...new Set(files.flatMap(f => f.mimeType === SHORTCUT && f.shortcutDetails?.targetId ? [f.shortcutDetails.targetId] : []))]
    return this.getAll(ids, signal)
  }

  /** Properties of many files, by id. Files that are gone or not accessible are missing. */
  async getAll(ids: string[], signal?: AbortSignal): Promise<Map<string, DriveFile>> {
    const found = new Map<string, DriveFile>()
    const results = await this.api.batch<DriveFile>(ids.map(id => ({ method: 'GET', url: `${FILES}/${encodeURIComponent(id)}`, query: { fields: FILE_FIELDS, supportsAllDrives: true }, ids: [id] })), signal)
    for (const [i, { value, error }] of results.entries()) {
      if (value) { this.cache.keep(value); found.set(ids[i]!, value) } else if (error && error.code !== 'not-found' && error.code !== 'access-denied') throw error
    }
    return found
  }

  async #contents(ref: PathRef, signal?: AbortSignal): Promise<Scope> {
    if (ref.path === SHARED_WITH_ME) return { q: 'sharedWithMe = true and trashed = false', corpus: corpusOf({}) }
    // Contents of trashed folders are trashed as well, but not explicitly. Files of others stay visible in their trash.
    if (ref.path === TRASH) return { q: 'trashed = true', corpus: EVERYWHERE, accept: f => f.explicitlyTrashed !== false && (f.driveId !== undefined || f.ownedByMe !== false) }
    const folder = await this.folder(ref, signal)
    return { q: `${quote(folder.id)} in parents and trashed = ${inTrash(ref.path)}`, corpus: corpusOf(folder), ids: [folder.id] }
  }

  async #sharedDrive(ref: PathRef, signal?: AbortSignal): Promise<DriveFile> {
    const segment = basename(ref.path)
    const id = ref.fileId ?? this.cache.recent(ref.path)?.id ?? (await this.drives(signal)).find(d => toSegment(d.name) === segment)?.id
    if (id === undefined) throw new BackendError('not-found', undefined, { path: ref.path })
    // A shared drive has the same id as its top folder.
    const folder: DriveFile = { id, name: toName(segment), mimeType: FOLDER, driveId: id }
    this.cache.keep(folder)
    return folder
  }

  /** How well a file with the wanted name matches: the exact spelling first, then the type. */
  #fit({ path, type }: PathRef, f: DriveFile): number {
    const sameType = type === 'file' ? f.mimeType !== FOLDER : f.mimeType === (type === 'symlink' ? SHORTCUT : FOLDER)
    return (this.segment(f) === basename(path) ? 4 : 0) + (sameType ? 2 : 0)
  }
  /** Among files that match equally the one used last, then the newest. */
  #choose(ref: PathRef, files: DriveFile[]): DriveFile {
    const last = this.cache.last(ref.path, parentIdOf(ref.path, files[0]!))
    const rank = (f: DriveFile): number => this.#fit(ref, f) + (f.id === last ? 1 : 0)
    return files.reduce((best, f) => rank(f) > rank(best) || (rank(f) === rank(best) && (f.modifiedTime ?? '') > (best.modifiedTime ?? '')) ? f : best)
  }

  /** Extensions that may have been added to the name of a Google document. */
  get #extensions(): string[] {
    return ['document', 'spreadsheet', 'presentation', 'drawing', 'script', 'form'].map(type => this.viewOf(`application/vnd.google-apps.${type}`)!.extension)
  }
}
