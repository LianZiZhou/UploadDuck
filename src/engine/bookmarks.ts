import type { Host, HostCollection } from '../core/contracts/index.ts'
import { Mutex } from '../core/util/async.ts'

/**
 * Bookmarks whose changes take effect in the order in which they were asked for. Windows send several of them without waiting
 * for the disk, and `get` and `list` do not know those that are still being saved.
 */
export interface Bookmarks extends HostCollection {
  /** Looks at the bookmarks when all changes that were asked for before are done. */
  after<T>(look: (bookmarks: HostCollection) => T): Promise<T>
  /** Changes a bookmark, if it exists, without losing what a window has just saved. */
  update(uuid: string, change: (bookmark: Host) => Host): Promise<void>
}

export function inOrder(collection: HostCollection): Bookmarks {
  const queue = new Mutex()
  return {
    ...collection,
    save: host => queue.run(() => collection.save(host)),
    remove: uuids => queue.run(() => collection.remove(uuids)),
    reorder: uuids => queue.run(() => collection.reorder(uuids)),
    importFiles: paths => queue.run(() => collection.importFiles(paths)),
    after: look => queue.run(async () => look(collection)),
    update: (uuid, change) => queue.run(async () => {
      const bookmark = collection.get(uuid), next = bookmark && change(bookmark)
      if (next && JSON.stringify(next) !== JSON.stringify(bookmark)) await collection.save(next)
    }),
  }
}
