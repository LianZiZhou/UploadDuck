import { stat } from 'node:fs/promises'
import { dirname as localDirname } from 'node:path'
import type { PathRef } from '../contracts/index.ts'
import { toNativePath } from '../../protocols/local/paths.ts'
import { isDescendant } from '../util/paths.ts'
import { compareTime } from './compare.ts'
import type { Connection } from './connections.ts'
import type { Unit } from './model.ts'
import type { Run } from './run.ts'

/** How the target of a unit relates to its source: the same file or folder, inside of it, or around it. */
export type Relation = 'same' | 'below' | 'above' | undefined

/** Path on this computer when the connection leads to the local disk. */
function nativePath({ pool }: Connection, file: PathRef): string | undefined {
  if (pool.descriptor.category !== 'local') return undefined
  try { return toNativePath(file.path) } catch { return undefined }
}

/** Device and file number: the same for all spellings, links and network paths of a file. */
async function identity(path: string): Promise<string | undefined> {
  try { const s = await stat(path, { bigint: true }); return s.ino ? `${s.dev}:${s.ino}` : undefined } catch { return undefined }
}

async function isInside(path: string, folder: string): Promise<boolean> {
  for (let at = localDirname(path), previous = path; at !== previous; previous = at, at = localDirname(at)) if (await identity(at) === folder) return true
  return false
}

async function relateLocal(source: string, target: string): Promise<Relation> {
  const from = await identity(source), to = await identity(target)
  if (from !== undefined && from === to) return 'same'
  if (from !== undefined && await isInside(target, from)) return 'below'
  return to !== undefined && await isInside(source, to) ? 'above' : undefined
}

/** Whether two bookmarks lead to the same files. An unknown user name counts as the same one. */
function sameAccount(a: Connection, b: Connection): boolean {
  if (a === b) return true
  const [x, y] = [a.pool, b.pool].map(({ host, descriptor }) => ({
    server: [host.protocol, host.hostname.toLowerCase().replace(/\.$/, ''), host.port || descriptor.defaultPort].join(' '), user: host.anonymous ? 'anonymous' : host.username,
  })) as [{ server: string; user?: string }, { server: string; user?: string }]
  return x.server === y.server && (x.user === y.user || x.user === undefined || y.user === undefined)
}

function relateRemote(run: Run, source: Unit['remote'], target: PathRef): Relation {
  if (!sameAccount(run.source, run.target)) return undefined
  if (source.fileId !== undefined && source.fileId === target.fileId) return 'same'
  const fold = (path: string) => run.source.pool.descriptor.caseSensitive ? path : path.toLowerCase()
  const from = fold(source.path), to = fold(target.path)
  // Several files may share a path where files have identifiers.
  if (from === to) return source.fileId !== undefined && target.fileId !== undefined ? undefined : 'same'
  return isDescendant(to, from) ? 'below' : isDescendant(from, to) ? 'above' : undefined
}

export async function relate(run: Run, unit: Unit): Promise<Relation> {
  const source = unit.way === 'up' ? unit.local! : nativePath(run.source, unit.remote)
  const target = unit.way === 'down' ? unit.local! : nativePath(run.target, unit.target ?? unit.remote)
  if (source !== undefined && target !== undefined) return relateLocal(source, target)
  if (unit.way !== 'copy') return undefined
  const relation = relateRemote(run, unit.remote, unit.target!)
  if (relation || unit.folder || !unit.existing) return relation
  // The same disk may be reached with two protocols, for example FTP and SFTP. Nothing is lost by skipping an equal file.
  const { source: a, existing: b } = unit, host = (c: Connection) => c.pool.host.hostname.toLowerCase()
  return host(run.source) === host(run.target) && unit.remote.path === unit.target!.path && a.size === b.size && compareTime(a.modified, b.modified) === 0 ? 'same' : undefined
}
