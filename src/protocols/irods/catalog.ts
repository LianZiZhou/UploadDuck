import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basename, dirname, isRoot, joinPath, makeItem } from '../../core/util/paths.ts'
import { parseChecksum } from './checksum.ts'
import type { IrodsConnection } from './connection.ts'
import type { Column, Row } from './query.ts'
import { query, queryAll } from './query.ts'

/** Longest path, in bytes, that fits into the server's buffers. */
const MAX_PATH = 1087

const DATA = ['DATA_NAME', 'DATA_REPL_NUM', 'DATA_SIZE', 'DATA_REPL_STATUS', 'DATA_CHECKSUM', 'DATA_OWNER_NAME', 'DATA_OWNER_ZONE', 'DATA_CREATE_TIME', 'DATA_MODIFY_TIME', 'DATA_RESC_HIER'] as const satisfies readonly Column[]
const COLLECTION = ['COLL_NAME', 'COLL_OWNER_NAME', 'COLL_OWNER_ZONE', 'COLL_CREATE_TIME', 'COLL_MODIFY_TIME', 'COLL_INHERITANCE'] as const satisfies readonly Column[]
export type Replica = Row<(typeof DATA)[number]>
type Collection = Row<(typeof COLLECTION)[number]>

export const GOOD = '1'
const STATUS: Record<string, string> = { 0: 'stale', [GOOD]: 'good', 2: 'intermediate', 3: 'read-locked', 4: 'write-locked' }

export function checkPath(path: string): string {
  if (Buffer.byteLength(path) > MAX_PATH) throw new BackendError('invalid-filename', `Paths have at most ${MAX_PATH} bytes`, { path })
  return path
}

/** Conditions that select one data object. */
export function dataObject(path: string): { COLL_NAME: string; DATA_NAME: string } {
  return { COLL_NAME: dirname(path), DATA_NAME: basename(path) }
}

export class Catalog {
  readonly #connection: IrodsConnection
  /** Zone of the server. */
  readonly #zone: string

  constructor(connection: IrodsConnection, zone: string) {
    this.#connection = connection
    this.#zone = zone
  }

  async *list(directory: string, signal?: AbortSignal): AsyncGenerator<RemoteItem[]> {
    let empty = true
    const collections = query(this.#connection, { select: COLLECTION, where: { COLL_PARENT_NAME: directory }, path: directory }, { signal })
    for await (const rows of collections) {
      // The root collection is its own parent.
      const items = rows.filter(row => row.COLL_NAME !== directory).map(row => this.#folder(row))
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

  async stat({ path, type }: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    const lookups = [() => this.#findObject(path, signal), () => this.#findCollection(path, signal)]
    if (type !== 'file') lookups.reverse()
    for (const lookup of lookups) {
      const item = await lookup()
      if (item) return item
    }
    throw notFound(path)
  }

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
    return makeItem(row.COLL_NAME, 'directory', {
      ...times(row.COLL_CREATE_TIME, row.COLL_MODIFY_TIME), ...this.#owner(row.COLL_OWNER_NAME, row.COLL_OWNER_ZONE),
      ...(row.COLL_INHERITANCE === '1' && { custom: { 'irods.inheritance': 'true' } }),
    })
  }

  /** Describes the newest intact replica, or the newest one when none is intact. */
  #file(directory: string, replicas: Replica[]): RemoteItem {
    const good = replicas.filter(r => r.DATA_REPL_STATUS === GOOD)
    const best = (good.length ? good : replicas).reduce((a, b) => Number(b.DATA_MODIFY_TIME) > Number(a.DATA_MODIFY_TIME) ? b : a)
    const checksum = parseChecksum(best.DATA_CHECKSUM)
    return makeItem(joinPath(directory, best.DATA_NAME), 'file', {
      size: Number(best.DATA_SIZE), ...times(best.DATA_CREATE_TIME, best.DATA_MODIFY_TIME), ...this.#owner(best.DATA_OWNER_NAME, best.DATA_OWNER_ZONE),
      ...(checksum && { checksum }),
      custom: {
        'irods.replicas': String(replicas.length), 'irods.status': STATUS[best.DATA_REPL_STATUS] ?? best.DATA_REPL_STATUS, 'irods.resource': best.DATA_RESC_HIER,
      },
    })
  }

  #owner(name: string, zone: string): ItemAttributes { return name ? { owner: zone && zone !== this.#zone ? `${name}#${zone}` : name } : {} }
}

/** Seconds since 1970, padded with zeros to eleven digits. */
function times(created: string, modified: string): ItemAttributes {
  return { ...(Number(created) > 0 && { created: Number(created) * 1000 }), ...(Number(modified) > 0 && { modified: Number(modified) * 1000 }) }
}

function notFound(path: string): BackendError { return new BackendError('not-found', undefined, { path }) }
