import type { Acl, AclEntry, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { isFolder } from '../../core/util/paths.ts'
import { dataObject } from './catalog.ts'
import type { IrodsConnection } from './connection.ts'
import { pack } from './packing.ts'
import { queryAll } from './query.ts'

/** Editor entry that stands for the inheritance flag of a collection. */
export const INHERIT = 'inherit'
export const LEVELS = ['read', 'write', 'own']
/** Finer levels since 4.3, in ascending order together with the ones above. */
export const DETAILED_LEVELS = ['read_metadata', 'read', 'create_metadata', 'modify_metadata', 'delete_metadata', 'create_object', 'write', 'delete_object', 'own']

const ALIASES: Record<string, string> = { read_object: 'read', modify_object: 'write' }
/** User ids per query. */
const BATCH = 50

interface Options { signal?: AbortSignal | undefined }

export async function readAcl(connection: IrodsConnection, item: PathRef, zone: string, options: Options): Promise<Acl> {
  const { path } = item
  const grants = isFolder(item)
    ? (await queryAll(connection, { select: ['COLL_ACCESS_USER_ID', 'COLL_ACCESS_NAME'], where: { COLL_NAME: path, COLL_TOKEN_NAMESPACE: 'access_type' }, path }, options))
      .map(r => ({ id: r.COLL_ACCESS_USER_ID, level: r.COLL_ACCESS_NAME }))
    : (await queryAll(connection, { select: ['DATA_ACCESS_USER_ID', 'DATA_ACCESS_NAME'], where: { ...dataObject(path), DATA_TOKEN_NAMESPACE: 'access_type' }, path }, options))
      .map(r => ({ id: r.DATA_ACCESS_USER_ID, level: r.DATA_ACCESS_NAME }))
  const users = new Map<string, { name: string; group: boolean }>()
  const ids = [...new Set(grants.map(g => g.id))]
  for (let i = 0; i < ids.length; i += BATCH) {
    const rows = await queryAll(connection, { select: ['USER_ID', 'USER_NAME', 'USER_TYPE', 'USER_ZONE'], where: { USER_ID: ids.slice(i, i + BATCH) }, path }, options)
    for (const r of rows) users.set(r.USER_ID, { name: r.USER_ZONE === zone ? r.USER_NAME : `${r.USER_NAME}#${r.USER_ZONE}`, group: r.USER_TYPE === 'rodsgroup' })
  }
  const entries: AclEntry[] = []
  for (const { id, level } of grants) {
    const user = users.get(id)
    // Names have blanks before 4.3 and underscores since. Grants of deleted users stay in the catalog.
    const role = level.replaceAll(' ', '_')
    if (user && role !== 'null') entries.push({ kind: user.group ? 'group' : 'user', identifier: user.name, role: ALIASES[role] ?? role })
  }
  if (isFolder(item) && await inherits(connection, path, options)) entries.push({ kind: 'other', identifier: INHERIT, displayName: 'Inheritance', role: INHERIT })
  return { entries }
}

async function inherits(connection: IrodsConnection, path: string, options: Options): Promise<boolean> {
  const [row] = await queryAll(connection, { select: ['COLL_INHERITANCE'], where: { COLL_NAME: path }, path }, options)
  return row?.COLL_INHERITANCE === '1'
}

/** Applies the differences; grants before revocations, so that a failure rather leaves too much than too little. */
export async function writeAcl(connection: IrodsConnection, item: PathRef, acl: Acl, zone: string, self: string, options: Options): Promise<void> {
  const isFlag = (e: AclEntry) => e.identifier === INHERIT && e.role === INHERIT
  const current = (await readAcl(connection, item, zone, options)).entries
  const wanted = new Map<string, string>()
  for (const e of acl.entries.filter(e => !isFlag(e))) {
    if (!e.identifier.trim() || !e.role) throw new BackendError('invalid-argument', 'Access rights need a user or group and a level', { path: item.path })
    if (e.kind === 'other') throw new BackendError('invalid-argument', `Access rights cannot be granted to ${e.identifier}`, { path: item.path })
    wanted.set(e.identifier.trim(), e.role)
  }
  const existing = new Map(current.filter(e => !isFlag(e)).map(e => [e.identifier, e.role]))
  const changes = [...[...wanted].filter(([user, role]) => existing.get(user) !== role), ...[...existing.keys()].filter(user => !wanted.has(user)).map(user => [user, 'null'] as const)]
  // One's own level goes last, since the other changes need it.
  changes.sort(([a], [b]) => Number(a === self) - Number(b === self))
  const flag = acl.entries.some(isFlag)
  if (isFolder(item) && flag !== current.some(isFlag)) await modify(connection, item.path, flag ? 'inherit' : 'noinherit', '', '', options)
  for (const [identifier, level] of changes) {
    const [user = '', userZone = zone] = identifier.split('#')
    await modify(connection, item.path, level, user, userZone, options)
  }
}

async function modify(connection: IrodsConnection, path: string, level: string, user: string, zone: string, { signal }: Options): Promise<void> {
  await connection.call('MOD_ACCESS_CONTROL', pack('modAccessControlInp_PI', [
    ['recursiveFlag', 0], ['accessLevel', level], ['userName', user], ['zone', zone], ['path', path],
  ]), { signal, path }).catch(e => {
    // The code of a failed login, but here it is about the grantee.
    if (e instanceof BackendError && e.code === 'login-failure') throw new BackendError('invalid-argument', `There is no user or group ${user}#${zone}`, { path, ...(e.status !== undefined && { status: e.status }), cause: e })
    throw e
  })
}
