import type { PathRef, RemoteItem } from '../core/contracts/index.ts'
import { isDescendant } from '../core/util/paths.ts'

const MAX_FOLDERS = 1000
type Folder = Pick<PathRef, 'path' | 'fileId'>

/** Folder listings of one connection; the folders used least recently are dropped first. */
export class ListingCache {
  readonly #folders = new Map<string, { path: string; items: RemoteItem[] }>()
  /** Counts invalidations, so that a listing that was overtaken by a change is not stored. */
  #generation = 0

  /** Some providers allow several folders with the same path, which differ by id. */
  key({ path, fileId }: Folder, versions: boolean): string { return JSON.stringify([versions, path, fileId]) }

  get generation(): number { return this.#generation }

  get(folder: Folder, versions = false): RemoteItem[] | undefined {
    const key = this.key(folder, versions)
    const known = this.#folders.get(key)
    if (known) { this.#folders.delete(key); this.#folders.set(key, known) }
    return known?.items
  }
  /** Everything listed at a path, whatever the id of the folder. */
  at(path: string): RemoteItem[] { return [...this.#folders.values()].filter(f => f.path === path).flatMap(f => f.items) }

  set(folder: Folder, versions: boolean, items: RemoteItem[], generation = this.#generation): void {
    if (generation !== this.#generation) return
    this.#folders.set(this.key(folder, versions), { path: folder.path, items })
    if (this.#folders.size > MAX_FOLDERS) this.#folders.delete(this.#folders.keys().next().value!)
  }

  #drop(matches: (path: string) => boolean): void {
    this.#generation++
    for (const [key, { path }] of [...this.#folders]) if (matches(path)) this.#folders.delete(key)
  }
  /** Drops the listings of `path` and everything below it. */
  invalidate(path: string): void { this.#drop(p => p === path || isDescendant(p, path)) }
  /** Drops only the listing of the folder itself. */
  invalidateFolder(path: string): void { this.#drop(p => p === path) }
  clear(): void { this.#drop(() => true) }
}
