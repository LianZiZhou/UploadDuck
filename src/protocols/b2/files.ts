import type { ListOptions, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { ROOT, isFolder, isRoot, joinPath, keyOf, makeItem, volumeOf } from '../../core/util/paths.ts'
import type { Buckets } from './buckets.ts'
import type { B2Client } from './client.ts'
import { attributesOf } from './metadata.ts'
import type { B2File } from './types.ts'

/** B2 has no folders. Its web console keeps empty ones with this file. */
export const PLACEHOLDER = '.bzEmpty'

/** A version together with its position in the history of the file. */
export interface Version { file: B2File; current: boolean }
interface Query { bucketId: string; prefix: string; delimiter?: string; startFileName?: string; maxFileCount?: number }
interface Page { files: B2File[]; nextFileName: string | null; nextFileId?: string | null }

/** Splits the path of a file or folder inside a bucket. */
export function locate(ref: PathRef): { bucket: string; key: string } {
  const bucket = volumeOf(ref.path)
  const key = keyOf(ref.path)
  if (!bucket || !key) throw new BackendError('unsupported', 'Files are stored in buckets', { path: ref.path })
  return { bucket, key }
}

export function versionItem(bucket: string, { file, current }: Version): RemoteItem {
  const incomplete = file.action === 'start'
  return makeItem(`/${bucket}/${file.fileName}`, 'file', {
    ...attributesOf(file), ...(incomplete ? { incompleteUpload: true } : !current && { previousVersion: true }), ...(file.action === 'hide' && { deleteMarker: true }),
    // The current version is addressed by name, so that deleting it hides the file and keeps its history.
  }, current ? {} : { versionId: file.fileId })
}

/** Finds the current version of each file in a listing that is sorted by name and descending date. */
function versionMarker(): (file: B2File) => Version {
  let last: string | undefined
  return file => {
    // Unfinished uploads neither hide nor replace other versions.
    if (file.action === 'start') return { file, current: false }
    const newest = file.fileName !== last
    last = file.fileName
    return { file, current: newest && file.action !== 'hide' }
  }
}

export class Files {
  readonly #client: B2Client
  readonly #buckets: Buckets
  readonly #pageSize: number

  constructor(client: B2Client, buckets: Buckets, pageSize: number) {
    this.#client = client
    this.#buckets = buckets
    this.#pageSize = pageSize
  }

  async *list(directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    const { signal } = options
    throwIfAborted(signal)
    if (isRoot(directory)) {
      const buckets = await this.#buckets.list(signal)
      if (buckets.length) yield buckets.map(b => this.#buckets.item(b))
      return
    }
    const bucket = volumeOf(directory.path)!
    const prefix = folderPrefix(directory)
    const scope = this.#scope(prefix, directory.path)
    if (scope.folder !== undefined) { yield [makeItem(joinPath(directory.path, scope.folder), 'directory')]; return }
    const bucketId = await this.#buckets.id(bucket, signal)
    const mark = versionMarker()
    let exists = prefix === ''
    for await (const files of this.#pages(options.versions === true, { bucketId, prefix: scope.prefix, delimiter: '/' }, signal)) {
      exists ||= files.length > 0
      const items = files.flatMap(file => {
        const name = file.fileName.slice(prefix.length)
        if (file.action === 'folder') return name.length > 1 ? [makeItem(joinPath(directory.path, name.slice(0, -1)), 'directory')] : []
        return name && name !== PLACEHOLDER ? [versionItem(bucket, options.versions ? mark(file) : { file, current: true })] : []
      })
      if (items.length) yield items
    }
    if (!exists) throw notFound(directory)
  }

  async stat(ref: PathRef, options: OpOptions = {}): Promise<RemoteItem> {
    const { signal } = options
    throwIfAborted(signal)
    if (isRoot(ref)) return makeItem('/', 'directory')
    if (ref.type === 'volume' || !keyOf(ref.path)) return this.#buckets.item(await this.#buckets.read(volumeOf(ref.path)!, signal))
    if (!isFolder(ref)) return versionItem(volumeOf(ref.path)!, await this.find(ref, signal))
    if (!await this.folderExists(ref, signal)) throw notFound(ref)
    return makeItem(ref.path, 'directory')
  }

  async folderExists(ref: PathRef, signal?: AbortSignal): Promise<boolean> {
    const { bucket } = locate(ref)
    const scope = this.#scope(folderPrefix(ref), ref.path)
    if (scope.folder !== undefined) return true
    const query: Query = { bucketId: await this.#buckets.id(bucket, signal), prefix: scope.prefix, maxFileCount: 1 }
    return (await this.#page(false, query, signal)).files.length > 0
  }

  /** Everything below a folder or bucket, without folders. `versions` includes old versions, hide markers and unfinished uploads. */
  async *tree(ref: PathRef, versions: boolean, signal?: AbortSignal): AsyncGenerator<B2File[]> {
    const { prefix } = this.#scope(folderPrefix(ref), ref.path)
    yield* this.#pages(versions, { bucketId: await this.#buckets.id(volumeOf(ref.path)!, signal), prefix }, signal)
  }

  /** The version a ref stands for: the given one, or the current one. */
  async find(ref: PathRef, signal?: AbortSignal): Promise<Version> {
    if (ref.versionId === undefined) {
      const file = await this.current(ref, signal)
      if (!file) throw notFound(ref)
      return { file, current: true }
    }
    for await (const version of this.history(ref, signal)) if (version.file.fileId === ref.versionId) return version
    throw notFound(ref)
  }

  /** Version that is found by name; undefined when there is none or the file is hidden. */
  async current(ref: PathRef, signal?: AbortSignal): Promise<B2File | undefined> {
    const { bucket, key } = locate(ref)
    const { files } = await this.#page(false, { bucketId: await this.#buckets.id(bucket, signal), prefix: key, startFileName: key, maxFileCount: 1 }, signal)
    return files[0]?.fileName === key ? files[0] : undefined
  }

  /** All versions, hide markers and unfinished uploads of one file, newest first. */
  async *history(ref: PathRef, signal?: AbortSignal): AsyncGenerator<Version> {
    const { bucket, key } = locate(ref)
    const mark = versionMarker()
    for await (const files of this.#pages(true, { bucketId: await this.#buckets.id(bucket, signal), prefix: key, startFileName: key, maxFileCount: 100 }, signal)) {
      for (const file of files) {
        // Other names with the same prefix sort behind.
        if (file.fileName !== key) return
        yield mark(file)
      }
    }
  }

  /** Reads the names of the whole tree, which is a lot faster than visiting every folder. */
  async *search(directory: PathRef, query: string, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    const { signal } = options
    throwIfAborted(signal)
    const pattern = globToRegExp(query)
    if (isRoot(directory)) {
      const buckets = await this.#buckets.list(signal)
      const found = buckets.filter(b => pattern.test(b.bucketName))
      if (found.length) yield found.map(b => this.#buckets.item(b))
      for (const b of buckets) yield* this.search({ path: joinPath(ROOT.path, b.bucketName), type: 'volume' }, query, options)
      return
    }
    const bucket = volumeOf(directory.path)!
    const base = folderPrefix(directory)
    const { prefix: allowed } = this.#client.authorization
    this.#scope(base, directory.path)
    const mark = versionMarker()
    let parents: string[] = []
    const all = { bucketId: await this.#buckets.id(bucket, signal), prefix: base.startsWith(allowed) ? base : allowed }
    for await (const files of this.#pages(options.versions === true, all, signal)) {
      const items: RemoteItem[] = []
      for (const file of files) {
        const folders = file.fileName.slice(base.length).split('/')
        const name = folders.pop()!
        if (folders.includes('')) continue
        // The files of a folder follow each other, so comparing with the previous one finds new folders.
        let depth = 0
        while (depth < folders.length && folders[depth] === parents[depth]) depth++
        for (; depth < folders.length; depth++) {
          if (pattern.test(folders[depth]!)) items.push(makeItem([directory.path, ...folders.slice(0, depth + 1)].join('/'), 'directory'))
        }
        parents = folders
        const version = options.versions ? mark(file) : { file, current: true }
        if (name && name !== PLACEHOLDER && pattern.test(name)) items.push(versionItem(bucket, version))
      }
      if (items.length) yield items
    }
  }

  /**
   * Keys restricted to a name prefix can only list below it. The folders above show nothing but the way there:
   * either the next `folder`, or files that match the rest of the prefix.
   */
  #scope(prefix: string, path: string): { prefix: string; folder?: string } {
    const allowed = this.#client.authorization.prefix
    if (prefix.startsWith(allowed)) return { prefix }
    if (!allowed.startsWith(prefix)) throw new BackendError('access-denied', `The application key only gives access to files starting with ${allowed}`, { path })
    const rest = allowed.slice(prefix.length)
    const slash = rest.indexOf('/')
    return { prefix: allowed, ...(slash >= 0 && { folder: rest.slice(0, slash) }) }
  }

  async *#pages(versions: boolean, query: Query, signal?: AbortSignal): AsyncGenerator<B2File[]> {
    let next: Pick<Query, 'startFileName'> & { startFileId?: string } = {}
    for (;;) {
      const page = await this.#page(versions, { ...query, ...next }, signal)
      yield page.files
      if (page.nextFileName === null || page.nextFileName === undefined) return
      next = { startFileName: page.nextFileName, ...(page.nextFileId && { startFileId: page.nextFileId }) }
    }
  }

  #page(versions: boolean, query: Query, signal?: AbortSignal): Promise<Page> {
    return this.#client.call<Page>(versions ? 'b2_list_file_versions' : 'b2_list_file_names', { maxFileCount: this.#pageSize, ...query }, { ...(signal && { signal }) })
  }
}

function folderPrefix(ref: PathRef): string {
  const key = keyOf(ref.path)
  return key && key + '/'
}

export function notFound(ref: PathRef): BackendError {
  return new BackendError('not-found', undefined, { path: ref.path })
}
