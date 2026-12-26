import { mkdir, rm, stat, symlink } from 'node:fs/promises'
import { dirname as localDirname, join, resolve } from 'node:path'
import type { PathRef, SessionFeatures } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { basename, dirname, joinPath, normalizePath, refOf } from '../util/paths.ts'
import { compareTime, sameVersion } from './compare.ts'
import { lookUp, renames, resolveConflict } from './conflicts.ts'
import { download, isUndisturbed, obtain, partialPath, readsWhole } from './download.ts'
import { isMissing, localError } from './errors.ts'
import { lstatLocal, renameLocal } from './files.ts'
import type { Unit } from './model.ts'
import { begunKey, journalKey, parentId, sibling, targetPath } from './model.ts'
import { PARTIAL, temporaryName } from './names.ts'
import { originOf } from './origins.ts'
import type { FileProgress } from './progress.ts'
import type { Run } from './run.ts'
import { attempt, guard } from './run.ts'
import { attemptId, scratchName, store } from './store.ts'
import { localSource } from './streams.ts'
import { LocalNames } from './walk.ts'

const MESSAGES = { down: 'Downloading {0}', up: 'Uploading {0}', copy: 'Copying {0}' }
/** Milliseconds after which a listing no longer tells whether somebody's file would be replaced. */
const STALE = 60_000

export function displayName(unit: Unit): string { return unit.way === 'up' ? unit.local! : unit.remote.path }

/** Same for everything that writes to one file, whichever transfer it belongs to. */
function targetKey(run: Run, unit: Unit): string {
  if (unit.way === 'down') return LocalNames.key(resolve(unit.local!))
  const { host, descriptor } = run.target.pool
  return JSON.stringify([host.protocol, host.hostname.toLowerCase(), host.port || descriptor.defaultPort, targetPath(unit).normalize('NFC').toLowerCase()])
}

/** Whether an earlier run has completed the file and it is still there. The user may have changed it since. */
export async function isFinished(run: Run, unit: Unit): Promise<boolean> { return run.journal.has(journalKey(unit)) && await lookUp(run, unit) !== null }

/** Transfers one file or link that was announced to the progress. */
export async function transferUnit(run: Run, unit: Unit): Promise<void> {
  const key = journalKey(unit), path = displayName(unit)
  const file = run.progress.begin(path.slice(Math.max(path.lastIndexOf('/'), unit.way === 'up' ? path.lastIndexOf('\\') : -1) + 1), unit.source.size)
  run.message(MESSAGES[unit.way])
  let wanted = false
  try {
    const done = await guard(run, path, () => run.targets.use(targetKey(run, unit), run.signal, async waited => {
      file.reset()
      if (run.request.kind === 'sync') await confirm(run, unit)
      else if (waited || isOutdated(run, unit)) { forgetTarget(unit); wanted = false }
      if (await isFinished(run, unit)) { file.move(unit.source.size ?? 0); wanted = true; return }
      if (unit.behind && unit.link === undefined) await readTarget(run, unit)
      wanted ||= await resolveConflict(run, unit)
      if (!wanted) return
      if (unit.link !== undefined && await createLink(run, unit)) return
      run.pending.set(unit.id, targetPath(unit))
      // Downloads leave nothing incomplete at the target, and waiting for the disk would halve the speed of small files. Only new
      // names must not get lost, otherwise the next run would choose others.
      const begun = begunKey(unit, targetPath(unit))
      if (unit.way === 'down' && !renames(run)) run.journal.add(begun); else await run.journal.begin(begun)
      if (unit.way === 'down') wanted = await download(run, unit, file)
      else if (unit.way === 'up') await store(run, unit, file, originOf(run, unit))
      else await copy(run, unit, file)
      run.pending.delete(unit.id)
    }))
    if (!done) return file.failed()
    if (!wanted) return file.skipped()
    file.done()
    run.journal.add(key)
  } finally { file.release() }
}

// ---- what has changed since the listing

function forgetTarget(unit: Unit): void {
  unit.existing = undefined
  delete unit.decision
  delete unit.seen
}

/** Replacing files needs no second look when the user has chosen that for all of them. */
function isOutdated(run: Run, unit: Unit): boolean { return unit.seen !== undefined && unit.way !== 'down' && run.action !== 'overwrite' && Date.now() - unit.seen > STALE }

/** The direction was chosen for the files as they were compared. Others may have changed them while the user decided. */
async function confirm(run: Run, unit: Unit): Promise<void> {
  if (unit.seen === undefined || run.pending.has(unit.id)) return
  const planned = unit.existing ?? null
  if (unit.way === 'down') { if (await isUndisturbed(unit)) return } else {
    unit.existing = undefined
    const now = await lookUp(run, unit)
    if (planned && now ? sameVersion(planned, now) : planned === now) return
    unit.existing = planned
  }
  throw changedSince(targetPath(unit))
}

function changedSince(path: string): BackendError { return new BackendError('conflict', 'The file has changed since it was compared', { path }) }

// ---- links

function folderInTheWay(path: string): BackendError { return new BackendError('conflict', 'A folder with the name of the link already exists', { path }) }

/** False when links cannot be created here and the contents have to be transferred instead. */
async function createLink(run: Run, unit: Unit): Promise<boolean> {
  const path = targetPath(unit), link = unit.link!
  if (unit.way === 'down') {
    const found = await lstatLocal(path)
    if (found?.folder) throw folderInTheWay(path)
    if (parentId(unit.id) === undefined) await mkdir(localDirname(path), { recursive: true }).catch(e => { throw localError(e, path) })
    const temporary = partialPath(path)
    await rm(temporary, { force: true }).catch(e => { throw localError(e, temporary) })
    // Junctions work without the privilege that Windows requires for links, but need an absolute target.
    const junction = process.platform === 'win32' && unit.folder
    let created = true
    try { await symlink(junction ? resolve(localDirname(path), link) : link, temporary, junction ? 'junction' : 'file') } catch (e) {
      if (!['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'ENOTSUP'].includes(String((e as NodeJS.ErrnoException).code))) throw localError(e, path)
      created = false
    }
    if (created) {
      if (found && !found.link) await run.deps.trash?.(path).catch(e => run.deps.log.warn('Cannot move the replaced file to the trash', { path, error: String(e) }))
      // Windows does not replace a junction by renaming.
      if (found?.link) await rm(path, { force: true }).catch(e => { throw localError(e, path) })
      await renameLocal(temporary, path)
      return true
    }
  } else {
    const target = refOf(unit.target ?? unit.remote)
    if (unit.existing?.folder && target.type !== 'symlink') throw folderInTheWay(path)
    if (await attempt(run, n => run.target.use(run.signal, s => linkOnServer(run, unit, s.features, target, n)))) return true
  }
  delete unit.link
  if (!unit.folder) {
    if (unit.way !== 'up') await readTarget(run, unit)
    return false
  }
  if (unit.real === undefined) throw new BackendError('unsupported', 'The target system cannot store this symbolic link', { path })
  run.workers.addFolder(unit)
  return true
}

/** Creates a link. What exists there stays until the link can take its place. */
async function linkOnServer(run: Run, unit: Unit, features: SessionFeatures, target: PathRef, n: number): Promise<boolean> {
  const o = { signal: run.signal }
  const create = async (at: PathRef) => {
    try { await features.symlink!(at, unit.link!, o); return true } catch (e) {
      if (toBackendError(e).code !== 'unsupported') throw e
      return false
    }
  }
  const remove = (file: PathRef) => features.delete?.run([file], o).catch(e => { if (!isMissing(e)) throw e })
  if (!features.symlink) return false
  if (!unit.existing || target.type === 'symlink') {
    // A link holds no data. After a lost answer the new one may be there already.
    if (unit.existing || n) if (target.type === 'symlink' || (await features.stat(target, o).catch(() => undefined))?.type === 'symlink') await remove({ ...target, type: 'symlink' })
    return create(target)
  }
  const temporary = sibling(target, joinPath(dirname(target.path), temporaryName(basename(target.path), '{0}-{1}' + PARTIAL, attemptId(run, unit, n))), 'symlink')
  if (!features.move?.supported(temporary, target)) return false
  await remove(temporary)
  if (!await create(temporary)) return false
  try { await features.move.run(temporary, target, { ...o, overwrite: true }) } catch (e) {
    // After a lost answer the server may still rename it.
    if (!toBackendError(e).retriable) await remove(temporary)?.catch(() => undefined)
    throw e
  }
  return true
}

/** The listing describes the link, not the file it leads to. */
async function readTarget(run: Run, unit: Unit): Promise<void> {
  const { type, attributes, ...ref } = await attempt(run, () => run.source.use(run.signal, async ({ features }) => {
    const item = await features.stat(unit.remote, { signal: run.signal })
    if (item.type !== 'symlink' || !item.linkTarget) return item
    const path = item.linkTarget.startsWith('/') ? item.linkTarget : `${dirname(unit.remote.path)}/${item.linkTarget}`
    return features.stat({ path: normalizePath(path), type: 'file' }, { signal: run.signal })
  }))
  const { size, modified, checksum, etag } = attributes
  const { checksum: _, etag: __, ...link } = unit.source
  unit.source = { ...link, ...(size !== undefined && { size }), ...(modified !== undefined && { modified }), ...(checksum && { checksum }), ...(etag !== undefined && { etag }) }
  if (type === 'file' && ref.path !== unit.remote.path) unit.remote = refOf({ ...ref, type })
  delete unit.behind
}

// ---- copies

/** Copies on the server when that is possible, otherwise through this computer. */
async function copy(run: Run, unit: Unit, file: FileProgress): Promise<void> {
  if (run.source === run.target && await copyOnServer(run, unit)) { file.move(unit.source.size ?? 0); return }
  const { concurrent, whole } = await attempt(run, () => run.source.use(run.signal, async s => ({ concurrent: s.concurrent, whole: await readsWhole(run, s, unit) })))
  if (!whole && !maybeSame(run, unit) && (run.source !== run.target || concurrent)) return store(run, unit, file, originOf(run, unit))
  // One connection cannot read and write at the same time, and waiting for a second one could wait forever. Files that can
  // only be checked as a whole must not reach the target before.
  const local = join(run.deps.paths.temp, `uploadduck-copy-${run.id}-${scratchName(unit.id)}`)
  try {
    const part: Unit = { ...unit, way: 'down', local }
    await obtain(run, part, file, local, { mode: 0o600 })
    const { size } = await stat(local).catch(e => { throw localError(e, local) })
    unit.source = { ...part.source, size }
    file.reset()
    await store(run, unit, file, { local, use: (signal, fn) => run.target.use(signal, session => fn(session, localSource(local, size))) })
  } finally { for (const f of [local, local + '.json']) await rm(f, { force: true }).catch(() => undefined) }
}

/** Two host names can lead to the same server, where writing would destroy the file before it was read. */
function maybeSame(run: Run, { remote, target, source, existing }: Unit): boolean {
  return run.source !== run.target && !!existing && remote.path === target!.path && existing.size === source.size && !compareTime(existing.modified, source.modified)
}

/** Copies a file or, for `folder` units, a whole folder without transferring the contents. */
export async function copyOnServer(run: Run, unit: Unit): Promise<boolean> {
  const source = refOf(unit.remote), target = refOf(unit.target!)
  return attempt(run, n => run.source.use(run.signal, async session => {
    const { copy: feature } = session.features
    if (!feature || (unit.folder && !feature.recursive) || !feature.supported(source, target)) return false
    const { versioning } = run.deps
    if (unit.existing && versioning.enabled(session, target)) { await versioning.save(session, target, run.signal); unit.existing = null }
    if (unit.folder) {
      // After a lost answer nobody knows how much of the folder was copied.
      if (unit.partial) { unit.existing = undefined; return false }
      unit.partial = true
      await run.journal.begin(begunKey(unit, targetPath(unit)))
    }
    try { await feature.run(source, target, { overwrite: !!unit.existing || n > 0, signal: run.signal }); return true } catch (e) {
      if (toBackendError(e).code !== 'unsupported') throw e
      delete unit.partial
      return false
    }
  }))
}
