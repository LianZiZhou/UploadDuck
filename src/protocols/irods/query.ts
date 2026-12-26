import type { CallOptions, IrodsConnection } from './connection.ts'
import { hasStatus, NO_ROWS_FOUND } from './errors.ts'
import type { Field } from './packing.ts'
import { keyValues, numberOf, pack } from './packing.ts'

/** Column numbers of the general query interface. */
export const COLUMN = {
  USER_ID: 201, USER_NAME: 202, USER_TYPE: 203, USER_ZONE: 204,
  DATA_NAME: 403, DATA_REPL_NUM: 404, DATA_SIZE: 407, DATA_OWNER_NAME: 411, DATA_OWNER_ZONE: 412, DATA_REPL_STATUS: 413, DATA_CHECKSUM: 415,
  DATA_CREATE_TIME: 419, DATA_MODIFY_TIME: 420, DATA_RESC_HIER: 422,
  COLL_NAME: 501, COLL_PARENT_NAME: 502, COLL_OWNER_NAME: 503, COLL_OWNER_ZONE: 504, COLL_INHERITANCE: 506, COLL_CREATE_TIME: 508, COLL_MODIFY_TIME: 509, COLL_TYPE: 510, COLL_INFO1: 511,
  META_DATA_NAME: 600, META_DATA_VALUE: 601, META_DATA_UNITS: 602, META_DATA_ID: 603, META_COLL_NAME: 610, META_COLL_VALUE: 611, META_COLL_UNITS: 612, META_COLL_ID: 613,
  DATA_ACCESS_NAME: 701, DATA_TOKEN_NAMESPACE: 702, DATA_ACCESS_USER_ID: 703, COLL_ACCESS_NAME: 711, COLL_TOKEN_NAMESPACE: 712, COLL_ACCESS_USER_ID: 713,
} as const
export type Column = keyof typeof COLUMN
export type Row<C extends Column> = Record<C, string>

/** The server never returns more rows at once. */
const PAGE = 256
const SELECT = 1
const ORDER_BY = 0x400

export interface Query<C extends Column> {
  select: readonly C[]
  /** Required value, or a list of permitted ones. */
  where: Partial<Record<Column, string | readonly string[]>>
  orderBy?: readonly C[]
  /** Any path of the zone that has to answer. */
  path: string
}

/** Behind an apostrophe inside the value, the server takes these for operators, and there is no way to escape them. */
const OPERATORS = /'.*(&&|\|\|)/s

/**
 * The value extends to the last apostrophe, so that apostrophes inside need no escaping. Values with operators are
 * replaced by a pattern that matches a little more; `query` drops the surplus.
 */
function condition(value: string | readonly string[]): string {
  if (typeof value !== 'string') return `in (${value.map(v => `'${v}'`).join(',')})`
  return OPERATORS.test(value) ? `like '${value.replace(/[&|\\%']/g, '_')}'` : `= '${value}'`
}

/** Yields the result page by page. A result without rows is no error. */
export async function* query<C extends Column>(connection: IrodsConnection, q: Query<C>, options: Pick<CallOptions, 'signal'> = {}): AsyncGenerator<Row<C>[]> {
  const patterns = Object.entries(q.where).filter((e): e is [Column, string] => typeof e[1] === 'string' && OPERATORS.test(e[1]))
  const select: Column[] = [...new Set<Column>([...q.select, ...patterns.map(([c]) => c)])]
  let next = 0
  try {
    do {
      const { body } = await connection.call('GEN_QUERY', message(q, select, PAGE, next), { ...options, path: q.path })
      // Some versions answer -1 when they closed the statement themselves.
      next = Math.max(0, numberOf(body, 'continueInx'))
      const rows = Array.from({ length: numberOf(body, 'rowCnt') }, () => ({}) as Row<Column>)
      // The list is padded with empty columns up to the maximum.
      const columns = body?.children.filter(c => c.name === 'SqlResult_PI').slice(0, numberOf(body, 'attriCnt')) ?? []
      for (const column of columns) {
        const id = numberOf(column, 'attriInx')
        const name = select.find(c => COLUMN[c] === id)
        const values = column.children.filter(c => c.name === 'value')
        if (name) rows.forEach((row, i) => { row[name] = values[i]?.text ?? '' })
      }
      const matching = rows.filter(row => patterns.every(([c, value]) => row[c] === value))
      if (matching.length) yield matching
    } while (next)
  } catch (e) {
    if (!hasStatus(e, NO_ROWS_FOUND)) throw e
    next = 0
  } finally {
    // Statements stay open on the server until they are read to the end or closed.
    if (next) await connection.call('GEN_QUERY', message(q, select, 0, next)).catch(() => undefined)
  }
}

export async function queryAll<C extends Column>(connection: IrodsConnection, q: Query<C>, options: Pick<CallOptions, 'signal'> = {}): Promise<Row<C>[]> {
  const rows: Row<C>[] = []
  for await (const page of query(connection, q, options)) rows.push(...page)
  return rows
}

function message(q: Query<Column>, select: readonly Column[], maxRows: number, continueInx: number): string {
  const conditions = Object.entries(q.where) as [Column, string | readonly string[]][]
  const zone = q.path.split('/')[1]
  return pack('GenQueryInp_PI', [
    ['maxRows', maxRows], ['continueInx', continueInx], ['partialStartIndex', 0], ['options', 0],
    keyValues({ zone: zone || undefined }),
    ['InxIvalPair_PI', [
      ['iiLen', select.length],
      ...select.map((c): Field => ['inx', COLUMN[c]]),
      ...select.map((c): Field => ['ivalue', q.orderBy?.includes(c) ? ORDER_BY : SELECT]),
    ]],
    ['InxValPair_PI', [
      ['isLen', conditions.length],
      ...conditions.map(([c]): Field => ['inx', COLUMN[c]]),
      ...conditions.map(([, v]): Field => ['svalue', condition(v)]),
    ]],
  ])
}
