import { chmod, mkdir, utimes } from 'node:fs/promises'
import type { PathRef } from '../contracts/index.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { dirname, isFolder, refOf } from '../util/paths.ts'
import { localError } from './errors.ts'
import { statLocal } from './files.ts'
import type { Unit } from './model.ts'
import { inFolder } from './model.ts'
import type { Run } from './run.ts'
import { attempt } from './run.ts'

/** A folder whose attributes are set after its contents, which would change the date again. */
export type FinishedFolder = Pick<Unit, 'way' | 'local' | 'remote' | 'target' | 'source'>

/** Creates the target of a folder unless it exists. True when it is new. */
export async function enterFolder(run: Run, unit: Unit): Promise<boolean> {
  if (unit.way === 'down') return createLocal(unit.local!)
  if (unit.existing?.folder) return false
  const target = unit.target ?? unit.remote
  const created = await createRemote(run, target)
  if (unit.target) unit.target = created.ref; else unit.remote = created.ref
  unit.existing = created.isNew ? null : { folder: true }
  return created.isNew
}

async function createLocal(path: string): Promise<boolean> {
  try { return await mkdir(path, { recursive: true }) !== undefined } catch (e) {
    const found = await statLocal(path).catch(() => undefined)
    if (found && !found.folder) throw new BackendError('conflict', 'A file with the name of the folder already exists', { path })
    throw localError(e, path)
  }
}

async function createRemote(run: Run, folder: PathRef, depth = 0): Promise<{ ref: PathRef; isNew: boolean }> {
  const { descriptor } = run.target.pool
  const volume = descriptor.volumesAtRoot && dirname(folder.path) === '/'
  const ref: PathRef = { ...folder, type: volume ? 'volume' : 'directory' }
  const stat = () => run.target.use(run.signal, s => s.features.stat(ref, { signal: run.signal })).catch(() => undefined)
  try {
    return await attempt(run, async () => ({
      ref: refOf(await run.target.use(run.signal, async s => {
        if (!s.features.mkdir) throw new BackendError('unsupported', 'The server does not allow new folders', { path: ref.path })
        return s.features.mkdir(ref, { signal: run.signal })
      })),
      isNew: true,
    }))
  } catch (e) {
    if (run.signal.aborted) throw e
    // Servers report an existing folder and a missing parent in many different ways, so look instead of guessing.
    const found = await stat()
    if (found && isFolder(found)) return { ref: refOf(found), isNew: false }
    if (found) throw new BackendError('conflict', 'A file with the name of the folder already exists', { path: ref.path, cause: e })
    const parent: PathRef = { path: dirname(ref.path), type: 'directory' }
    if (depth > 100 || parent.path === '/' || !['not-found', 'conflict', 'access-denied', 'invalid-argument', 'unknown'].includes(toBackendError(e).code)) throw e
    const created = await createRemote(run, parent, depth + 1)
    if (!created.isNew) throw e
    return createRemote(run, inFolder(created.ref, folder), depth + 1)
  }
}

/** Creates the folder in which a selected item is to be stored. */
export async function ensureParent(run: Run, path: string): Promise<PathRef> {
  const parent: PathRef = { path: dirname(path), type: 'directory' }
  return parent.path === '/' ? parent : (await createRemote(run, parent)).ref
}

/** Permissions and modification date. Not worth failing for. */
export async function finishFolder(run: Run, folder: FinishedFolder): Promise<void> {
  const settings = folder.way === 'down' ? run.down : run.up, { source } = folder
  const mode = settings.permissions.folder ?? (settings.permissions.preserve ? source.mode : undefined)
  const modified = settings.timestamps ? source.modified : undefined
  try {
    if (folder.way === 'down') {
      // The owner has to be able to continue an interrupted transfer.
      if (mode !== undefined && process.platform !== 'win32') await chmod(folder.local!, (mode & 0o777) | 0o700)
      if (modified !== undefined) await utimes(folder.local!, new Date(), new Date(modified))
      return
    }
    await run.target.use(run.signal, async ({ features }) => {
      const target = folder.target ?? folder.remote, o = { signal: run.signal }
      if (mode !== undefined && (folder.way === 'copy' || process.platform !== 'win32' || settings.permissions.folder !== undefined)) await features.permissions?.set(target, (mode & 0o777) | 0o700, o)
      if (modified !== undefined) await features.timestamps?.set(target, { modified }, o)
    })
  } catch (e) { run.deps.log.info('Cannot set attributes of a folder', { path: folder.local ?? folder.remote.path, error: String(e) }) }
}
