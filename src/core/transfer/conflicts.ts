import { basename as localBasename, dirname as localDirname, join } from 'node:path'
import type { ChecksumAlgorithm, ExistsAction, PathRef } from '../contracts/index.ts'
import { BackendError } from '../errors.ts'
import { throwIfAborted } from '../util/async.ts'
import { basename, dirname, joinPath, refOf } from '../util/paths.ts'
import { hashFile } from './checksum.ts'
import type { Side } from './compare.ts'
import { decide } from './compare.ts'
import { isMissing } from './errors.ts'
import { lstatLocal, renameLocal, statLocal } from './files.ts'
import { relate } from './identity.ts'
import type { Facts, Unit } from './model.ts'
import { begunKey, promptItem, sibling, targetPath } from './model.ts'
import { numbered, renamed } from './names.ts'
import { originOf } from './origins.ts'
import type { Run } from './run.ts'
import { attempt } from './run.ts'
import { isUnfinished } from './store.ts'
import { LocalNames, findRemote, storedChecksum } from './walk.ts'

export function redirect(unit: Unit, path: string): void {
  if (unit.way === 'down') unit.local = path
  else if (unit.target) unit.target = sibling(unit.target, path, unit.target.type)
  else unit.remote = sibling(unit.remote, path, unit.remote.type)
}

/** Selected items with the same name, or names that the target cannot tell apart, get distinct targets. */
export function separateTargets(run: Run): string[] {
  const { kind, roots } = run.request, down = kind === 'download' || kind === 'sync'
  const used = new Set<string>()
  const key = (path: string) => down ? LocalNames.key(path) : run.target.pool.descriptor.caseSensitive ? path : path.toLowerCase()
  return roots.map(root => {
    const path = down ? root.local! : (root.target ?? root.remote).path
    let choice = path
    for (let n = 2; used.has(key(choice)); n++) choice = down ? join(localDirname(path), numbered(localBasename(path), n)) : joinPath(dirname(path), numbered(basename(path), n))
    used.add(key(choice))
    return choice
  })
}

/** Looks up what exists at the target of a unit, unless the listing has told already. */
export async function lookUp(run: Run, unit: Unit): Promise<Facts | null> {
  if (unit.existing !== undefined) return unit.existing
  if (unit.way === 'down') return unit.existing = (await statLocal(unit.local!)) ?? (unit.link === undefined ? null : await lstatLocal(unit.local!) ?? null)
  const target = unit.target ?? unit.remote
  // Another file may have the name of the one that the identifier belonged to.
  const found = await findRemote(run, run.target, target) ?? (target.fileId === undefined ? undefined : await findRemote(run, run.target, sibling(target, target.path, target.type)))
  if (found) { if (unit.target) unit.target = found.ref; else unit.remote = found.ref }
  return unit.existing = found?.facts ?? null
}

/** Where an interrupted run has begun to store this file. */
function begunAt(run: Run, unit: Unit): string | undefined {
  const path = targetPath(unit)
  return run.pending.get(unit.id) ?? (run.journal.has(begunKey(unit, path)) ? path : undefined)
}

/** Whether this transfer has stored what exists at the target of a unit. */
export function isOwn(run: Run, unit: Unit): boolean { return unit.partial === true || begunAt(run, unit) !== undefined }

export function renames({ action }: Run): boolean { return action === 'rename' || action === 'rename-existing' }

/** Asks about a file that has appeared at the target after there was nothing to ask about. The answer is for this file only. */
async function actionFor(run: Run, unit: Unit, existing: Facts): Promise<ExistsAction> {
  if (run.action !== 'ask') return run.action
  const { action, excluded } = await run.questions.run(async () => { throwIfAborted(run.signal); return run.askExisting([promptItem(unit, existing)]) })
  if (action === 'cancel' || action === 'ask') throw new BackendError('canceled')
  return excluded.includes(unit.id) ? 'skip' : action
}

/** Applies the chosen action to an existing target. False when the unit is not to be transferred. */
export async function resolveConflict(run: Run, unit: Unit): Promise<boolean> {
  const begun = begunAt(run, unit)
  if (begun !== undefined && begun !== targetPath(unit)) { redirect(unit, begun); unit.existing = undefined }
  const existing = await lookUp(run, unit)
  if (!existing) return true
  if (run.action !== 'rename' && !unit.folder && !existing.folder && await relate(run, unit) === 'same') {
    run.deps.log.warn('Skipped a file because source and target are the same', { path: targetPath(unit) })
    run.progress.identical++
    return false
  }
  if (unit.decision) return true
  if (existing.folder !== unit.folder && unit.link === undefined) {
    throw new BackendError('conflict', existing.folder ? 'A folder with the name of the file already exists' : 'A file with the name of the folder already exists', { path: targetPath(unit) })
  }
  // What an interrupted run has left is replaced, whatever was chosen for the files of others. Downloads leave nothing incomplete,
  // but renaming a file for the second time would leave two.
  if (isOwn(run, unit) && (unit.way !== 'down' || (renames(run) && existing.size === unit.source.size))) return true
  const undecided = run.action === 'resume' ? existing.size === unit.source.size : run.action !== 'overwrite'
  if (unit.way !== 'down' && undecided && await isUnfinished(run, unit, originOf(run, unit))) return true
  const hash = unit.way === 'copy' ? undefined : (algorithm: ChecksumAlgorithm) => hashFile(unit.local!, algorithm, run.signal)
  const source: Side = { facts: unit.source, ...(unit.way === 'up' ? hash && { hash } : { stored: storedChecksum(run, run.source, unit.remote) }) }
  const target: Side = { facts: existing, ...(unit.way === 'down' ? hash && { hash } : { stored: storedChecksum(run, run.target, unit.target ?? unit.remote) }) }
  const decision = await decide(await actionFor(run, unit, existing), source, target)
  switch (decision) {
    case 'skip': return false
    case 'rename': redirect(unit, await freeName(run, unit)); unit.existing = null; return true
    case 'rename-existing':
      if (!await moveAside(run, unit, await freeName(run, unit))) throw new BackendError('unsupported', 'The server cannot rename the existing file', { path: targetPath(unit) })
      unit.existing = null
      return true
    default: unit.decision = decision; return true
  }
}

/** Name with a timestamp next to the target that is not in use, or that an interrupted run has chosen before. */
async function freeName(run: Run, unit: Unit): Promise<string> {
  const format = (unit.way === 'down' ? run.down : run.up).renameFormat, path = targetPath(unit)
  for (let n = 1; ; n++) {
    if (unit.way === 'down') {
      const candidate = join(localDirname(path), renamed(localBasename(path), format, run.stamp, n))
      if (run.journal.has(begunKey(unit, candidate)) || !await lstatLocal(candidate)) return candidate
    } else {
      const candidate = joinPath(dirname(path), renamed(basename(path), format, run.stamp, n).replaceAll('/', '_'))
      if (run.journal.has(begunKey(unit, candidate)) || !await findRemote(run, run.target, sibling(unit.target ?? unit.remote, candidate, unit.folder ? 'directory' : 'file'))) return candidate
    }
  }
}

async function moveAside(run: Run, unit: Unit, to: string): Promise<boolean> {
  if (unit.way === 'down') { await renameLocal(unit.local!, to); return true }
  const from = refOf(unit.target ?? unit.remote), target = sibling(from, to, from.type)
  const moved = await attempt(run, n => run.target.use(run.signal, async ({ features: { stat, move, copy, delete: remove } }) => {
    const o = { signal: run.signal }
    const missing = (file: PathRef) => stat(file, o).then(() => false, e => { if (isMissing(e)) return true; throw e })
    // The answer to an earlier attempt may have been lost.
    if (n && await missing(from) && !await missing(target)) return true
    if (move?.supported(from, target) && (!unit.folder || move.recursive)) await move.run(from, target, o)
    else if (!unit.folder && copy?.supported(from, target) && remove) { await copy.run(from, target, o); await remove.run([from], o) }
    else return false
    return true
  }))
  // The identifier now belongs to the renamed file.
  if (moved) redirect(unit, from.path)
  return moved
}

/** Rejects a folder whose target is the folder itself or lies inside of it. */
export async function refuseNested(run: Run, unit: Unit): Promise<void> {
  const relation = await relate(run, unit), path = targetPath(unit)
  if (relation === 'same' && run.action !== 'rename') throw new BackendError('conflict', 'Source and target are the same folder', { path })
  if (relation === 'below') throw new BackendError('conflict', 'A folder cannot be transferred into itself', { path })
  if (relation === 'above' && run.action === 'rename-existing') throw new BackendError('conflict', 'The existing folder contains the source and cannot be renamed', { path })
}

/**
 * `rename` and `rename existing` treat a selected folder as a whole: renaming single files inside would leave a mixture of
 * old and new files.
 */
export async function resolveRootFolder(run: Run, unit: Unit): Promise<void> {
  await refuseNested(run, unit)
  const begun = run.pending.get(unit.id)
  if (begun !== undefined) {
    if (begun !== targetPath(unit)) { redirect(unit, begun); unit.existing = undefined }
    await lookUp(run, unit)
    return
  }
  const existing = await lookUp(run, unit)
  if (!existing) { run.pending.set(unit.id, targetPath(unit)); return }
  if (!existing.folder) throw new BackendError('conflict', 'A file with the name of the folder already exists', { path: targetPath(unit) })
  if (run.action === 'rename') redirect(unit, await freeName(run, unit))
  // Without a way to rename folders the files inside are renamed one by one.
  else if (run.action !== 'rename-existing' || !await moveAside(run, unit, await freeName(run, unit))) return
  unit.existing = null
  run.pending.set(unit.id, targetPath(unit))
}
