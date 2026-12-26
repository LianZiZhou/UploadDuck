import type { PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isFolder } from '../../core/util/paths.ts'
import { dataObject } from './catalog.ts'
import type { IrodsConnection } from './connection.ts'
import { pack } from './packing.ts'
import { queryAll } from './query.ts'

/** iRODS metadata are attribute-value-unit triples; an attribute may occur several times. */
interface Avu { attribute: string; value: string; unit: string }
interface Options { signal?: AbortSignal | undefined }

async function triples(connection: IrodsConnection, item: PathRef, options: Options): Promise<Avu[]> {
  const { path } = item
  const rows = isFolder(item)
    ? (await queryAll(connection, { select: ['META_COLL_ID', 'META_COLL_NAME', 'META_COLL_VALUE', 'META_COLL_UNITS'], where: { COLL_NAME: path }, path }, options))
      .map(r => ({ id: r.META_COLL_ID, attribute: r.META_COLL_NAME, value: r.META_COLL_VALUE, unit: r.META_COLL_UNITS }))
    : (await queryAll(connection, { select: ['META_DATA_ID', 'META_DATA_NAME', 'META_DATA_VALUE', 'META_DATA_UNITS'], where: dataObject(path), path }, options))
      .map(r => ({ id: r.META_DATA_ID, attribute: r.META_DATA_NAME, value: r.META_DATA_VALUE, unit: r.META_DATA_UNITS }))
  // A fixed order keeps the names below stable.
  return rows.sort((a, b) => Number(a.id) - Number(b.id))
}

/** Unique names for the editor: `attribute`, `attribute [unit]`, and `attribute (2)` for repetitions. */
function label(avus: Avu[]): Map<string, Avu> {
  const result = new Map<string, Avu>()
  for (const avu of avus) {
    const name = avu.unit ? `${avu.attribute} [${avu.unit}]` : avu.attribute
    let unique = name
    for (let n = 2; result.has(unique); n++) unique = `${name} (${n})`
    result.set(unique, avu)
  }
  return result
}

export async function readMetadata(connection: IrodsConnection, item: PathRef, options: Options): Promise<Record<string, string>> {
  return Object.fromEntries([...label(await triples(connection, item, options))].map(([name, { value }]) => [name, value]))
}

/** Replaces the metadata. Entries that keep their name keep their unit. Additions come first, so that a failure loses nothing. */
export async function writeMetadata(connection: IrodsConnection, item: PathRef, metadata: Record<string, string>, options: Options): Promise<void> {
  const current = label(await triples(connection, item, options))
  const wanted = Object.entries(metadata).map(([name, value]): Avu => {
    if (!value) throw new BackendError('invalid-argument', `The metadata ${name} needs a value`, { path: item.path })
    const known = current.get(name)
    return known ? { ...known, value } : { ...parseLabel(name, metadata), value }
  })
  const key = (a: Avu) => JSON.stringify([a.attribute, a.value, a.unit])
  const before = new Set([...current.values()].map(key))
  const after = new Set(wanted.map(key))
  for (const avu of wanted) if (!before.has(key(avu))) { await modify(connection, item, 'add', avu, options); before.add(key(avu)) }
  for (const avu of current.values()) if (!after.has(key(avu))) await modify(connection, item, 'rm', avu, options)
}

function parseLabel(name: string, all: Record<string, string>): Omit<Avu, 'value'> {
  const repeated = /^(.+) \(\d+\)$/s.exec(name)?.[1]
  const [, attribute = '', unit = ''] = /^(.+?)(?: \[([^[\]]+)\])?$/s.exec(repeated !== undefined && Object.hasOwn(all, repeated) ? repeated : name) ?? []
  if (!attribute.trim()) throw new BackendError('invalid-argument', 'Metadata need a name')
  return { attribute, unit }
}

async function modify(connection: IrodsConnection, item: PathRef, operation: 'add' | 'rm', { attribute, value, unit }: Avu, { signal }: Options): Promise<void> {
  const { path } = item
  await connection.call('MOD_AVU_METADATA', pack('ModAVUMetadataInp_PI', [
    ['arg0', operation], ['arg1', isFolder(item) ? '-C' : '-d'], ['arg2', path], ['arg3', attribute], ['arg4', value], ['arg5', unit],
    ['arg6', ''], ['arg7', ''], ['arg8', ''], ['arg9', ''], ['KeyValPair_PI', [['ssLen', 0]]],
  ]), { signal, path })
}
