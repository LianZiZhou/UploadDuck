import type { DriveFile } from './types.ts'

const LIMIT = 50_000
/** Milliseconds. Folders can be moved or trashed by others; their paths are looked up again after this time. */
const LIFETIME = 60_000

/** What is known about ids and paths. Sizes and dates are not kept; they always come from the server. */
export class DriveCache {
  /** Resource keys by file id. */
  readonly resourceKeys = new Map<string, string>()
  /** Reserved ids for new files. */
  readonly ids: string[] = []
  /** Shared drives that the user is not a member of, although some of their folders are shared with the user. */
  readonly foreignDrives = new Set<string>()
  readonly #files = new Map<string, DriveFile>()
  readonly #paths = new Map<string, { id: string; since: number }>()

  file(id: string): DriveFile | undefined { return this.#files.get(id) }

  keep(file: DriveFile): void {
    const { id, name, mimeType, driveId, parents, shortcutDetails, webViewLink } = file
    put(this.#files, id, { id, name, mimeType, ...(driveId && { driveId }), ...(parents && { parents }), ...(shortcutDetails && { shortcutDetails }), ...(webViewLink && { webViewLink }) })
    if (file.resourceKey) put(this.resourceKeys, id, file.resourceKey)
    if (shortcutDetails?.targetId && shortcutDetails.targetResourceKey) put(this.resourceKeys, shortcutDetails.targetId, shortcutDetails.targetResourceKey)
  }

  /** Item seen at `path` a short time ago. */
  recent(path: string): DriveFile | undefined {
    const entry = this.#paths.get(path)
    return entry && entry.since + LIFETIME > Date.now() ? this.#files.get(entry.id) : undefined
  }

  /** Id of the item last used at `path`, however long ago. */
  last(path: string): string | undefined { return this.#paths.get(path)?.id }

  remember(path: string, id: string): void { put(this.#paths, path, { id, since: Date.now() }) }

  /** Drops a path and everything below it. */
  forget(path: string): void {
    for (const known of this.#paths.keys()) if (known === path || known.startsWith(path + '/')) this.#paths.delete(known)
  }
}

function put<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > LIMIT) map.delete(map.keys().next().value!)
}

/**
 * All sessions of an account share one cache. A folder renamed by the browser session would otherwise keep its old path in the
 * transfer sessions, and of several folders with the same name uploads go to the one that was opened last.
 */
const shared = new Map<string, { cache: DriveCache; users: number }>()

/** `account` is the id of its My Drive folder. */
export function acquireCache(account: string): DriveCache {
  const entry = shared.get(account) ?? { cache: new DriveCache(), users: 0 }
  entry.users++
  shared.set(account, entry)
  return entry.cache
}

export function releaseCache(account: string): void {
  const entry = shared.get(account)
  if (entry && --entry.users === 0) shared.delete(account)
}
