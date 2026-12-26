import { untilAborted } from '../../core/session/gate.ts'
import { basename } from '../../core/util/paths.ts'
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
  /** By path, and by folder id and name, since several folders may have the same path. */
  readonly #paths = new Map<string, { id: string; since: number }>()
  readonly #busy = new Map<string, Promise<unknown>>()

  file(id: string): DriveFile | undefined { return this.#files.get(id) }

  keep(file: DriveFile): void {
    const { id, name, mimeType, driveId, parents, shortcutDetails, webViewLink } = file
    // Trashed folders have to be noticed whenever they are used, and may be restored.
    if (file.trashed) this.drop(id)
    else put(this.#files, id, { id, name, mimeType, ...(driveId && { driveId }), ...(parents && { parents }), ...(shortcutDetails && { shortcutDetails }), ...(webViewLink && { webViewLink }) })
    if (file.resourceKey) put(this.resourceKeys, id, file.resourceKey)
    if (shortcutDetails?.targetId && shortcutDetails.targetResourceKey) put(this.resourceKeys, shortcutDetails.targetId, shortcutDetails.targetResourceKey)
  }

  drop(id: string): void { this.#files.delete(id) }

  /** Item seen at `path` a short time ago. With `parent`, the id of its folder, those in other folders with the same path do not count. */
  recent(path: string, parent?: string): DriveFile | undefined {
    const entry = this.#paths.get(keyOf(path, parent))
    return entry && entry.since + LIFETIME > Date.now() ? this.#files.get(entry.id) : undefined
  }

  /** Id of the item last used at `path`, however long ago. */
  last(path: string, parent?: string): string | undefined { return this.#paths.get(keyOf(path, parent))?.id }

  remember(path: string, id: string, parent?: string): void {
    const entry = { id, since: Date.now() }
    put(this.#paths, path, entry)
    if (parent !== undefined) put(this.#paths, keyOf(path, parent), entry)
  }

  /** Lets operations that create something at `path` wait for each other: Drive would store both under the same name. */
  exclusive<T>(path: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = (this.#busy.get(path) ?? Promise.resolve()).then(fn)
    const settled: Promise<unknown> = run.catch(() => undefined).finally(() => { if (this.#busy.get(path) === settled) this.#busy.delete(path) })
    this.#busy.set(path, settled)
    return untilAborted(run, signal)
  }

  /** Drops a path and everything below it. */
  forget(path: string, parent?: string): void {
    this.#paths.delete(keyOf(path, parent))
    for (const known of this.#paths.keys()) if (known === path || known.startsWith(path + '/')) this.#paths.delete(known)
  }
}

const keyOf = (path: string, parent: string | undefined): string => parent === undefined ? path : `${parent}/${basename(path)}`

function put<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > LIMIT) map.delete(map.keys().next().value!)
}

/**
 * All sessions of an account share one cache. A folder renamed by the browser session would otherwise keep its old path in the
 * transfer sessions. References without `parentId` mean the folder opened last if several have the same path.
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
