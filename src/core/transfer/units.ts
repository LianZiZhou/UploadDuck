import { mkdir, rm, stat, symlink } from 'node:fs/promises'
import { dirname as localDirname, join, resolve } from 'node:path'
import type { Session } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { dirname, normalizePath, refOf } from '../util/paths.ts'
import { resolveConflict, targetPath } from './conflicts.ts'
import { download, fetch, partialPath, readsWhole } from './download.ts'
import { localError } from './errors.ts'
import { lstatLocal, renameLocal } from './files.ts'
import type { Unit } from './model.ts'
import { parentId } from './model.ts'
import type { FileProgress } from './progress.ts'
import type { Run } from './run.ts'
import { attempt, guard } from './run.ts'
import type { Origin } from './store.ts'
import { localSource, scratchName, store } from './store.ts'
import { RemoteSource } from './streams.ts'

const MESSAGES = { down: 'Downloading {0}', up: 'Uploading {0}', copy: 'Copying {0}' }

/** A completed file is recognised by its place and by the version that was transferred. */
export function journalKey(unit: Unit): string { return JSON.stringify([unit.id, unit.source.size, unit.source.modified]) }

export function displayName(unit: Unit): string { return unit.way === 'up' ? unit.local! : unit.remote.path }

/** Transfers one file or link that was announced to the progress. */
export async function transferUnit(run: Run, unit: Unit): Promise<void> {
  const key = journalKey(unit), path = displayName(unit)
  const file = run.progress.begin(path.slice(Math.max(path.lastIndexOf('/'), unit.way === 'up' ? path.lastIndexOf('\\') : -1) + 1), unit.source.size)
  run.message(MESSAGES[unit.way])
  let wanted = false
  try {
    const done = await guard(run, path, async () => {
      file.reset()
      wanted ||= await resolveConflict(run, unit)
      if (!wanted) return
      if (unit.link !== undefined && await createLink(run, unit)) return
      run.pending.set(unit.id, targetPath(unit))
      if (unit.way === 'down') await download(run, unit, file)
      else if (unit.way === 'up') await store(run, unit, file, localOrigin(run, unit))
      else await copy(run, unit, file)
      run.pending.delete(unit.id)
    })
    if (!done) return file.failed()
    if (!wanted) return file.skipped()
    file.done()
    run.journal.add(key)
  } finally { file.release() }
}

function localOrigin(run: Run, unit: Unit): Origin {
  const path = unit.local!
  return { local: path, use: (signal, fn) => run.target.use(signal, session => fn(session, localSource(path, unit.source.size!))) }
}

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
    const created = await attempt(run, () => run.target.use(run.signal, async ({ features }) => {
      if (!features.symlink) return false
      if (unit.existing) await features.delete?.run([target], { signal: run.signal })
      unit.existing = null
      try { await features.symlink(target, link, { signal: run.signal }); return true } catch (e) {
        if (toBackendError(e).code !== 'unsupported') throw e
        return false
      }
    }))
    if (created) return true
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

/** The listing describes the link, not the file it leads to. */
async function readTarget(run: Run, unit: Unit): Promise<void> {
  const { attributes } = await attempt(run, () => run.source.use(run.signal, async ({ features }) => {
    const item = await features.stat(unit.remote, { signal: run.signal })
    if (item.type !== 'symlink' || !item.linkTarget) return item
    const path = item.linkTarget.startsWith('/') ? item.linkTarget : `${dirname(unit.remote.path)}/${item.linkTarget}`
    return features.stat({ path: normalizePath(path), type: 'file' }, { signal: run.signal })
  }))
  unit.source = { ...unit.source, ...(attributes.size !== undefined && { size: attributes.size }), ...(attributes.modified !== undefined && { modified: attributes.modified }) }
}

// ---- copies

/** Copies on the server when that is possible, otherwise through this computer. */
async function copy(run: Run, unit: Unit, file: FileProgress): Promise<void> {
  if (run.source === run.target && await copyOnServer(run, unit)) { file.move(unit.source.size ?? 0); return }
  const { concurrent, whole } = await attempt(run, () => run.source.use(run.signal, async s => ({ concurrent: s.concurrent, whole: await readsWhole(run, s, unit) })))
  if (!whole && (run.source !== run.target || concurrent)) return store(run, unit, file, relay(run, unit))
  // One connection cannot read and write at the same time, and waiting for a second one could wait forever. Files that can
  // only be checked as a whole must not reach the target before.
  const local = join(run.deps.paths.temp, `uploadduck-copy-${run.id}-${scratchName(unit.id)}`)
  try {
    await fetch(run, { ...unit, way: 'down', local }, file, local, false)
    const { size } = await stat(local).catch(e => { throw localError(e, local) })
    unit.source = { ...unit.source, size }
    file.reset()
    await store(run, unit, file, { local, use: (signal, fn) => run.target.use(signal, session => fn(session, localSource(local, size))) })
  } finally { for (const f of [local, local + '.json']) await rm(f, { force: true }).catch(() => undefined) }
}

/** Copies a file or, for `folder` units, a whole folder without transferring the contents. */
export async function copyOnServer(run: Run, unit: Unit): Promise<boolean> {
  const source = refOf(unit.remote), target = refOf(unit.target!)
  return attempt(run, () => run.source.use(run.signal, async session => {
    const { copy: feature } = session.features
    if (!feature || (unit.folder && !feature.recursive) || !feature.supported(source, target)) return false
    const { versioning } = run.deps
    if (unit.existing && versioning.enabled(session, target)) { await versioning.save(session, target, run.signal); unit.existing = null }
    try { await feature.run(source, target, { overwrite: !!unit.existing, signal: run.signal }); return true } catch (e) {
      if (toBackendError(e).code !== 'unsupported') throw e
      return false
    }
  }))
}

/** Reads from one server while writing to another, or on one session that can do both. */
function relay(run: Run, unit: Unit): Origin {
  const { source, target } = run
  const size = unit.source.size ?? Infinity
  return {
    use: (signal, fn) => {
      const join = async (from: Session, to: Session) => {
        const data = new RemoteSource(from, unit.remote, size, signal)
        try { return await fn(to, data) } finally { await data.closed() }
      }
      if (source === target) return source.use(signal, s => join(s, s))
      // Always taking the connections in the same order prevents two opposite copies from waiting for each other.
      return source.key < target.key ? source.use(signal, from => target.use(signal, to => join(from, to))) : target.use(signal, to => source.use(signal, from => join(from, to)))
    },
  }
}
