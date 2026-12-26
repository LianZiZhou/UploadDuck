import type { RemoteItem } from '../core/contracts/index.ts'
import { isDescendant } from '../core/util/paths.ts'

const MAX_FOLDERS = 1000

/** Folder listings of one connection; the folders used least recently are dropped first. */
export class ListingCache {
  readonly #folders = new Map<string, RemoteItem[]>()
  /** Counts invalidations, so that a listing that was overtaken by a change is not stored. */
  #generation = 0

  #key(path: string, versions: boolean): string { return (versions ? 'v' : 'c') + path }

  get generation(): number { return this.#generation }

  get(path: string, versions = false): RemoteItem[] | undefined {
    const key = this.#key(path, versions)
    const items = this.#folders.get(key)
    if (items) { this.#folders.delete(key); this.#folders.set(key, items) }
    return items
  }

  set(path: string, versions: boolean, items: RemoteItem[], generation = this.#generation): void {
    if (generation !== this.#generation) return
    this.#folders.set(this.#key(path, versions), items)
    if (this.#folders.size > MAX_FOLDERS) this.#folders.delete(this.#folders.keys().next().value!)
  }

  /** Drops the listings of `path` and everything below it. */
  invalidate(path: string): void {
    this.#generation++
    for (const key of [...this.#folders.keys()]) { const p = key.slice(1); if (p === path || isDescendant(p, path)) this.#folders.delete(key) }
  }
  /** Drops only the listing of the folder itself. */
  invalidateFolder(path: string): void {
    this.#generation++
    this.#folders.delete(this.#key(path, true))
    this.#folders.delete(this.#key(path, false))
  }
  clear(): void { this.#generation++; this.#folders.clear() }
}
