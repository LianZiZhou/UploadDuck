import type { Struct } from './codec.ts'
import type { Avu, Collection, DataObject, Replica, Store, User } from './store.ts'
import { ACCESS, parentOf, Status } from './store.ts'

interface Joined { object?: DataObject; replica?: Replica; collection?: Collection; user?: User; avu?: Avu; grant?: { user: number; level: number }; grantee?: User; entity?: { id: number } }

const time = (seconds: number): string => String(seconds).padStart(11, '0')

/** Column numbers of `rodsGenQuery.h`. */
const COLUMNS: Record<number, (row: Joined, names: (level: number) => string) => string | number> = {
  201: r => r.user!.id, 202: r => r.user!.name, 203: r => r.user!.type, 204: r => r.user!.zone, 206: () => '', 207: () => '', 208: () => time(1), 209: () => time(1),
  401: r => r.object!.id, 402: r => r.collection!.id, 403: r => r.object!.name, 404: r => r.replica!.number, 405: () => '', 406: () => 'generic', 407: r => r.replica!.size,
  409: r => r.replica!.resource, 410: r => `/var/lib/irods/Vault/${r.object!.id}`, 411: r => r.object!.owner.name, 412: r => r.object!.owner.zone, 413: r => r.replica!.status, 414: () => '',
  415: r => r.replica!.checksum, 416: () => time(0), 417: () => 0, 418: () => '', 419: r => time(r.replica!.created), 420: r => time(r.replica!.modified), 421: () => 33188, 422: r => r.replica!.resource, 423: () => 10014, 424: () => time(1),
  500: r => r.collection!.id, 501: r => r.collection!.path, 502: r => parentOf(r.collection!.path), 503: r => r.collection!.owner.name, 504: r => r.collection!.owner.zone, 505: () => 0,
  506: r => r.collection!.inherit ? 1 : '', 507: () => '', 508: r => time(r.collection!.created), 509: r => time(r.collection!.modified), 510: r => r.collection!.type ?? '', 511: r => r.collection!.target ?? '', 512: () => '',
  600: r => r.avu!.attribute, 601: r => r.avu!.value, 602: r => r.avu!.units, 603: r => r.avu!.id, 604: () => time(1), 605: () => time(1),
  610: r => r.avu!.attribute, 611: r => r.avu!.value, 612: r => r.avu!.units, 613: r => r.avu!.id, 614: () => time(1), 615: () => time(1),
  700: r => r.grant!.level, 701: (r, n) => n(r.grant!.level), 702: () => 'access_type', 703: r => r.grant!.user, 704: r => r.object!.id,
  710: r => r.grant!.level, 711: (r, n) => n(r.grant!.level), 712: () => 'access_type', 713: r => r.grant!.user, 714: r => r.collection!.id,
  1300: r => r.grantee!.name, 1301: r => r.grantee!.zone,
}

export interface QueryOptions {
  /** `rods4.3` and later write level names with underscores. */
  underscores: boolean
  /** Only rows the user may read, like servers with `STRICT` access control. */
  strictFor?: User | undefined
}

/** Rows of a general query; every row holds the values in the order of the selected columns. */
export function select(store: Store, input: Struct, options: QueryOptions): { columns: number[]; rows: string[][] } {
  const columns: number[] = input.InxIvalPair_PI.inx
  const flags: number[] = input.InxIvalPair_PI.ivalue
  const conditions = (input.InxValPair_PI.inx as number[]).map((column, i) => ({ column, test: condition(input.InxValPair_PI.svalue[i]) }))
  const all = [...columns, ...conditions.map(c => c.column)]
  for (const c of all) if (!COLUMNS[c]) throw new Status(-823000, `column ${c} is not simulated`)
  const names = (level: number) => { const name = Object.keys(ACCESS).find(n => ACCESS[n] === level)!; return options.underscores ? name : name.replaceAll('_', ' ') }
  const value = (row: Joined, column: number) => String(COLUMNS[column]!(row, names))

  let rows = join(store, all, options).filter(row => conditions.every(c => c.test(value(row, c.column))))
  // Without ORDER BY the database may return any order.
  rows.reverse()
  const order = columns.filter((_, i) => flags[i]! & 0x400)
  rows = order.length ? rows.sort((a, b) => order.reduce((r, c) => r || compare(value(a, c), value(b, c)), 0)) : rows
  const distinct = new Map(rows.map(row => { const v = columns.map(c => value(row, c)); return [JSON.stringify(v), v] }))
  return { columns, rows: [...distinct.values()] }
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }

function join(store: Store, columns: number[], { strictFor }: QueryOptions): Joined[] {
  const uses = (from: number, to: number) => columns.some(c => c >= from && c <= to)
  const visible = (e: Collection | DataObject) => !strictFor || store.level(e, strictFor) >= ACCESS.read_object!
  let rows: Joined[]
  if (uses(400, 499) || uses(600, 609) || uses(700, 709)) {
    rows = [...store.objects.values()].filter(visible).flatMap(object => object.replicas.map((replica): Joined => ({ object, replica, collection: store.collections.get(object.collection)!, entity: object })))
  } else if (uses(500, 599) || uses(610, 619) || uses(710, 719) || uses(1300, 1301)) {
    rows = [...store.collections.values()].filter(visible).map(collection => ({ collection, entity: collection }))
  } else return store.users.map(user => ({ user }))
  const entity = (r: Joined) => r.entity as Collection | DataObject
  if (uses(600, 619)) rows = rows.flatMap(r => entity(r).avus.map(avu => ({ ...r, avu })))
  if (uses(700, 719) || uses(1300, 1301)) {
    rows = rows.flatMap(r => [...entity(r).acl].map(([user, level]) => ({ ...r, grant: { user, level }, grantee: store.users.find(u => u.id === user)! })))
    if (uses(200, 299)) rows = rows.map(r => ({ ...r, user: r.grantee! }))
  }
  return rows
}

/** Reads a condition like `insertWhere` and `compoundConditionSpecified` of the server. */
function condition(text: string): (value: string) => boolean {
  const outside = text.split("'").filter((_, i) => i % 2 === 0).join(' ')
  if (/&&|\|\|/.test(outside)) throw new Status(-816000, 'compound conditions are not simulated')
  const first = text.indexOf("'")
  const last = text.lastIndexOf("'")
  if (first < 0 || last === first || first > 10) throw new Status(-816000)
  const operand = text.slice(first + 1, last)
  const operator = text.slice(0, first).trim().toLowerCase()
  switch (operator) {
    case '=': return v => v === operand
    case '<>': case '!=': return v => v !== operand
    case 'like': { const pattern = like(operand); return v => pattern.test(v) }
    case 'in (': { const values = [...text.matchAll(/'([^']*)'/g)].map(m => m[1]!); return v => values.includes(v) }
    default: throw new Status(-816000, `operator ${operator}`)
  }
}

function like(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('%', '.*').replaceAll('_', '.')}$`, 's')
}
