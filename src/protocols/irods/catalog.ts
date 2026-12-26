import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { parseChecksum } from './checksum.ts'
import type { IrodsConnection } from './connection.ts'
import type { Interrupted } from './interrupted.ts'
import type { Column, Row } from './query.ts'
import { query, queryAll } from './query.ts'

/** Longest path, in bytes, that fits into the server's buffers. */
const MAX_PATH = 1087

const DATA = ['DATA_NAME', 'DATA_REPL_NUM', 'DATA_SIZE', 'DATA_REPL_STATUS', 'DATA_CHECKSUM', 'DATA_OWNER_NAME', 'DATA_OWNER_ZONE', 'DATA_CREATE_TIME', 'DATA_MODIFY_TIME', 'DATA_RESC_HIER'] as const satisfies readonly Column[]
const COLLECTION = ['COLL_NAME', 'COLL_OWNER_NAME', 'COLL_OWNER_ZONE', 'COLL_CREATE_TIME', 'COLL_MODIFY_TIME', 'COLL_INHERITANCE', 'COLL_TYPE', 'COLL_INFO1'] as const satisfies readonly Column[]
export type Replica = Row<(typeof DATA)[number]>
type Collection = Row<(typeof COLLECTION)[number]>

export const GOOD = '1'
const STATUS: Record<string, string> = { 0: 'stale', [GOOD]: 'good', 2: 'intermediate', 3: 'read-locked', 4: 'write-locked' }
const isLocked = (r: Replica) => r.DATA_REPL_STATUS === '3' || r.DATA_REPL_STATUS === '4'
/** Type of a collection that leads to another one, whose path is in `COLL_INFO1`. */
const LINK = 'linkPoint'

export function checkPath(path: string): string {
  if (path.includes('\0')) throw new BackendError('invalid-filename', 'Names must not contain the character NUL', { path })
  if (Buffer.byteLength(path) > MAX_PATH) throw new BackendError('invalid-filename', `Paths have at most ${MAX_PATH} bytes`, { path })
  return path
}

/** Links count as collections: everything that can be said about them is said about the collection. */
export function isCollection({ type }: PathRef): boolean { return type !== 'file' }

/** Conditions that select one data object. */
export function dataObject(path: string): { COLL_NAME: string; DATA_NAME: string } {
  return { COLL_NAME: dirname(path), DATA_NAME: basename(path) }
}

export class Catalog {
  readonly #connection: IrodsConnection
  /** Zone of the server. */
  readonly #zone: string
  readonly #interrupted: ReadonlyMap<string, Interrupted>

  constructor(connection: IrodsConnection, zone: string, interrupted: ReadonlyMap<string, Interrupted>) {
    this.#connection = connection
    this.#zone = zone
    this.#interrupted = interrupted
  }

  async *list(directory: string, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
    let empty = true
    const collections = query(this.#connection, { select: COLLECTION, where: { COLL_PARENT_NAME: directory }, path: directory }, { signal })
    for await (const rows of collections) {
      // The root collection is its own parent.
      const items = rows.filter(row => row.COLL_NAME !== directory && dirname(row.COLL_NAME) === directory).map(row => this.#folder(row))
      if (items.length) { empty = false; yield items }
    }
    if (isRoot(directory)) {
      // Servers with strict access control hide the zone collection from ordinary users.
      if (empty) yield [makeItem(`/${this.#zone}`, 'directory')]
      return
    }
    // Every replica is a row. Sorting makes those of one object neighbours, possibly across two pages.
    let group: Replica[] = []
    const objects = query(this.#connection, { select: DATA, where: { COLL_NAME: directory }, orderBy: ['DATA_NAME', 'DATA_REPL_NUM'], path: directory }, { signal })
    for await (const rows of objects) {
      empty = false
      const items: RemoteItem[] = []
      for (const row of rows) {
        if (group.length && group[0]!.DATA_NAME !== row.DATA_NAME) { items.push(this.#file(directory, group)); group = [] }
        group.push(row)
      }
      if (items.length) yield items
    }
    if (group.length) yield [this.#file(directory, group)]
    if (empty && !await this.#findCollection(directory, signal)) throw notFound(directory)
  }

  async stat(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    const item = await this.find(ref, signal)
    if (!item) throw notFound(ref.path)
    return item
  }

  async find({ path, type }: PathRef, signal?: AbortSignal): Promise<RemoteItem | undefined> {
    checkPath(path)
    return type === 'file' ? await this.#findObject(path, signal) ?? this.#findCollection(path, signal) : await this.#findCollection(path, signal) ?? this.#findObject(path, signal)
  }

  /** Whether the item is a link or a mount point. The server follows it, while the catalog knows nothing of its contents. */
  leadsElsewhere({ type, attributes }: RemoteItem): boolean { return type === 'symlink' || attributes.custom?.['irods.type'] !== undefined }

  /** All replicas of a data object; empty when there is none. */
  replicas(path: string, signal?: AbortSignal): Promise<Replica[]> {
    return queryAll(this.#connection, { select: DATA, where: dataObject(path), path }, { signal })
  }

  async #findObject(path: string, signal?: AbortSignal): Promise<RemoteItem | undefined> {
    const replicas = isRoot(path) ? [] : await this.replicas(path, signal)
    return replicas.length ? this.#file(dirname(path), replicas) : undefined
  }

  async #findCollection(path: string, signal?: AbortSignal): Promise<RemoteItem | undefined> {
    const [row] = await queryAll(this.#connection, { select: COLLECTION, where: { COLL_NAME: path }, path }, { signal })
    if (row) return this.#folder(row)
    // These always exist, but strict access control may hide them.
    return ['/', `/${this.#zone}`, `/${this.#zone}/home`].includes(path) ? makeItem(path, 'directory') : undefined
  }

  #folder(row: Collection): RemoteItem {
    const custom = { ...(row.COLL_INHERITANCE === '1' && { 'irods.inheritance': 'true' }), ...(row.COLL_TYPE && { 'irods.type': row.COLL_TYPE }) }
    const attributes = {
      ...times(row.COLL_CREATE_TIME, row.COLL_MODIFY_TIME), ...this.#owner(row.COLL_OWNER_NAME, row.COLL_OWNER_ZONE), ...(Object.keys(custom).length && { custom }),
    }
    return row.COLL_TYPE === LINK ? makeItem(row.COLL_NAME, 'symlink', attributes, { linkTarget: row.COLL_INFO1, linkTargetType: 'directory' }) : makeItem(row.COLL_NAME, 'directory', attributes)
  }

  /**
   * Describes the newest intact replica; locked ones still have the previous contents. When there is neither, the file is
   * incomplete. Its date is that of the interruption and must not be shown: a synchronisation would take the rest for a
   * newer version, and replace the original with it.
   */
  #file(directory: string, replicas: Replica[]): RemoteItem {
    const [good, locked] = [replicas.filter(r => r.DATA_REPL_STATUS === GOOD), replicas.filter(isLocked)]
    const best = (good.length ? good : locked.length ? locked : replicas).reduce((a, b) => Number(b.DATA_MODIFY_TIME) > Number(a.DATA_MODIFY_TIME) ? b : a)
    const path = joinPath(directory, best.DATA_NAME)
    const checksum = parseChecksum(best.DATA_CHECKSUM)
    const complete = good.length + locked.length > 0
    const size = complete ? Number(best.DATA_SIZE) : this.#usable(path, Number(best.DATA_SIZE))
    return makeItem(path, 'file', {
      ...(size !== undefined && { size }), ...times(best.DATA_CREATE_TIME, complete ? best.DATA_MODIFY_TIME : ''), ...this.#owner(best.DATA_OWNER_NAME, best.DATA_OWNER_ZONE),
      ...(checksum && { checksum }),
      custom: {
        'irods.replicas': String(replicas.length), 'irods.status': STATUS[best.DATA_REPL_STATUS] ?? best.DATA_REPL_STATUS, 'irods.resource': best.DATA_RESC_HIER,
      },
    })
  }

  /** Size of the part of an incomplete file that can be continued. A size that includes gaps must not be shown to anybody. */
  #usable(path: string, size: number): number | undefined {
    const upload = this.#interrupted.get(path)
    return upload && upload.contiguous > 0 && size >= upload.contiguous && size <= upload.end ? upload.contiguous : undefined
  }

  #owner(name: string, zone: string): ItemAttributes { return name ? { owner: zone && zone !== this.#zone ? `${name}#${zone}` : name } : {} }
}

/** Seconds since 1970, padded with zeros to eleven digits. */
function times(created: string, modified: string): ItemAttributes {
  return { ...(Number(created) > 0 && { created: Number(created) * 1000 }), ...(Number(modified) > 0 && { modified: Number(modified) * 1000 }) }
}

function notFound(path: string): BackendError { return new BackendError('not-found', undefined, { path }) }
