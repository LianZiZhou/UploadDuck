import type { PathRef } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname, isDescendant, isRoot, joinPath } from '../../core/util/paths.ts'
import type { BoxClient } from './client.ts'
import { boxType, fieldsOf, RESOURCE } from './items.ts'
import type { BoxItem, BoxType } from './types.ts'

export interface Known { id: string; type: BoxType }
const ROOT_ID = '0'
const LIMIT = 50_000

export const isMissing = (e: unknown): boolean => e instanceof BackendError && e.code === 'not-found'

/** Finds the ids of paths. Box has no lookup by path, so folders are listed from the closest known ancestor. */
export class IdResolver {
  readonly #client: BoxClient
  /** Keyed by lower-case path, since names are unique regardless of case. */
  readonly #known = new Map<string, Known>()

  constructor(client: BoxClient) { this.#client = client }

  #get(path: string): Known | undefined { return isRoot(path) ? { id: ROOT_ID, type: 'folder' } : this.#known.get(path.toLowerCase()) }

  remember(path: string, item: Known): void {
    if (this.#known.size >= LIMIT) this.#known.clear()
    this.#known.set(path.toLowerCase(), { id: item.id, type: item.type })
  }

  /** Drops a path and everything below it. */
  forget(path: string): void {
    const key = path.toLowerCase()
    for (const k of this.#known.keys()) if (k === key || isDescendant(k, key)) this.#known.delete(k)
  }

  /** Drops children that are missing in a complete listing, given as lower-case names. */
  prune(directory: string, names: Set<string>): void {
    const parent = directory.toLowerCase()
    for (const k of [...this.#known.keys()]) if (dirname(k) === parent && !names.has(basename(k))) this.forget(k)
  }

  /** Looks for `path` in the listing of its parent. */
  async find(path: string, signal?: AbortSignal): Promise<BoxItem> {
    const directory = dirname(path)
    const name = basename(path)
    const { id, result } = await this.inFolder({ path: directory, type: 'directory' }, id => this.#client.page(id, undefined, signal), signal)
    let similar: BoxItem | undefined
    for await (const entries of this.#client.pages(id, result, signal)) {
      for (const item of entries) this.remember(joinPath(directory, item.name), item)
      const exact = entries.find(i => i.name === name)
      if (exact) return exact
      similar ??= entries.find(i => i.name.toLowerCase() === name.toLowerCase())
    }
    if (!similar) throw new BackendError('not-found', undefined, { path })
    return similar
  }

  /** Runs `fn` with the id of a folder. A remembered id that is gone is looked up again. */
  async inFolder<T>(folder: PathRef, fn: (id: string) => Promise<T>, signal?: AbortSignal): Promise<{ id: string; result: T }> {
    if (folder.fileId !== undefined) return { id: folder.fileId, result: await fn(folder.fileId) }
    const known = this.#get(folder.path)
    if (known?.type === 'folder') {
      try {
        return { id: known.id, result: await fn(known.id) }
      } catch (e) {
        if (isRoot(folder) || !isMissing(e)) throw e
        this.forget(folder.path)
      }
    }
    const item = await this.find(folder.path, signal)
    if (item.type !== 'folder') throw new BackendError('not-found', 'Not a folder', { path: folder.path })
    return { id: item.id, result: await fn(item.id) }
  }

  /**
   * Current state of an item. A remembered id is only trusted when the item still has the expected name and parent;
   * otherwise an item that somebody else moved away would be found under its old path.
   */
  async item(ref: PathRef, signal?: AbortSignal): Promise<BoxItem> {
    const known = ref.fileId !== undefined ? { id: ref.fileId, type: boxType(ref.type) } : this.#get(ref.path)
    if (known) {
      try {
        const item = await this.#client.http.json<BoxItem>({ url: `/${RESOURCE[known.type]}/${known.id}`, query: fieldsOf(known.type), ...(signal && { signal }) })
        if (ref.fileId !== undefined || this.#matches(ref.path, item)) return item
      } catch (e) {
        if (ref.fileId !== undefined || !isMissing(e)) throw e
      }
      this.forget(ref.path)
    }
    return this.find(ref.path, signal)
  }

  #matches(path: string, item: BoxItem): boolean {
    // The parent is hidden when only the item itself was shared with the user.
    return item.name.toLowerCase() === basename(path).toLowerCase() && (!item.parent || item.parent.id === this.#get(dirname(path))?.id)
  }

  /** Id and type for an operation on the item. Paths are verified because the operation may be destructive. */
  async locate(ref: PathRef, signal?: AbortSignal): Promise<Known> {
    if (isRoot(ref)) return { id: ROOT_ID, type: 'folder' }
    return ref.fileId !== undefined ? { id: ref.fileId, type: boxType(ref.type) } : this.item(ref, signal)
  }
}
