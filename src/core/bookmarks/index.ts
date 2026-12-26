import type { AppPaths, HostCollection } from '../contracts/services.ts'
import { createCollection } from './collection.ts'
import type { HostCollectionOptions } from './collection.ts'

export type { HostCollectionOptions } from './collection.ts'
export { buildDuck, parseDuck, readDuckFile, writeDuckFile } from './duck.ts'

/** Any folder of `.duck` files, e.g. `paths.sessions`. Call `load()` before use and `close()` at the end. */
export function createHostCollection(directory: string, options: HostCollectionOptions = {}): HostCollection {
  return createCollection(directory, options)
}

export function createBookmarks(paths: AppPaths, options: HostCollectionOptions = {}): HostCollection {
  return createCollection(paths.bookmarks, options)
}

/** Recently used servers, newest first. Saving a server again replaces its previous entry. */
export function createHistory(paths: AppPaths, { limit = 50, ...options }: HostCollectionOptions & { limit?: number } = {}): HostCollection {
  return createCollection(paths.history, { ...options, recent: Math.max(1, limit) })
}
