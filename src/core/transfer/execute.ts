import { join } from 'node:path'
import type { ExistsAction, PathRef, RemoteItem, SyncAction, TransferPromptItem, TransferRequest, TransferSnapshot } from '../contracts/index.ts'
import { BackendError } from '../errors.ts'
import { Mutex, mapLimit } from '../util/async.ts'
import { basename, dirname, isFolder, normalizePath, refOf } from '../util/paths.ts'
import { announced, bulkSides } from './bulk.ts'
import { lookUp, redirect, refuseNested, resolveRootFolder, separateTargets } from './conflicts.ts'
import type { Connection, Connections } from './connections.ts'
import { abandonable, serverKey } from './connections.ts'
import { isMissing } from './errors.ts'
import { statLocal } from './files.ts'
import type { FinishedFolder } from './folders.ts'
import { ensureParent, enterFolder, finishFolder } from './folders.ts'
import type { Journal } from './journal.ts'
import { DigestSet } from './journal.ts'
import { DownloadMarks, originUrl } from './marks.ts'
import type { Facts, TransferDeps, Unit } from './model.ts'
import { covered, factsOf, inFolder, journalKey, parentId, targetPath } from './model.ts'
import type { Progress } from './progress.ts'
import { overview } from './prompts.ts'
import type { Run } from './run.ts'
import { attempt, guard } from './run.ts'
import { readSettings } from './settings.ts'
import { Spool } from './spool.ts'
import { SyncPlan, rootPair } from './sync.ts'
import type { Targets } from './targets.ts'
import type { Bandwidth } from './throttle.ts'
import { copyOnServer, displayName, transferUnit } from './units.ts'
import { findRemote, walk } from './walk.ts'
import { Workers } from './workers.ts'

/** Decisions of a transfer that survive a restart. */
export interface Decisions {
  action?: ExistsAction
  sync?: SyncAction
  excluded: string[]
  stamp: number
}

/** One start of a transfer, as seen from the queue. */
export interface Execution {
  readonly id: string
  readonly request: TransferRequest
  readonly deps: TransferDeps
  readonly connections: Connections
  readonly signal: AbortSignal
  readonly progress: Progress
  readonly throttle: Bandwidth
  readonly journal: Journal
  readonly pending: Map<string, string>
  readonly uploads: Set<string>
  readonly targets: Targets
  readonly decisions: Decisions
  /** Started with `reload`: nothing of earlier runs is used. */
  readonly reload: boolean
  snapshot(): TransferSnapshot
  enter(state: 'preparing' | 'prompt' | 'running', message: string): void
  message(text: string): void
  report(error: BackendError): void
  /** Persists the decisions and pending targets. */
  save(): Promise<void>
  fail(error: unknown): void
}

/** Runs a transfer to its end. Rejects when it could not go on; single failed files are only counted. */
export async function execute(x: Execution): Promise<void> {
  const { request, signal } = x
  x.enter('preparing', 'Preparing {0}')
  const source = await x.connections.acquire(request.host, x.snapshot(), signal)
  let target: Connection | undefined
  try {
    const other = request.kind === 'copy' && request.targetHost && serverKey(request.targetHost) !== source.key ? request.targetHost : undefined
    if (other) target = await x.connections.acquire(other, x.snapshot(), signal)
    const finished = new Spool<FinishedFolder>(scratch(x, 'finished'))
    const run = createRun(x, source, target ?? source, finished)
    try {
      if (request.kind === 'sync') await synchronize(run, x, finished)
      else await transferTree(run, x, finished)
    } finally {
      run.workers.close()
      finished.close()
      await Promise.all([run.journal.flush(), run.marks.flush()])
    }
  } finally {
    await target?.release()
    await source.release()
  }
}

function scratch(x: Execution, name: string): string { return join(x.deps.paths.temp, `uploadduck-transfer-${x.id}-${name}`) }

function createRun(x: Execution, source: Connection, target: Connection, finished: Spool<FinishedFolder>): Run {
  const { request, deps, decisions } = x
  const options = deps.preferences.forHost(target.pool.host, target.pool.descriptor)
  const down = readSettings(options, 'download', deps.log), up = readSettings(options, 'upload', deps.log)
  const size = Math.min(source.size, target.size)
  const eager = request.kind === 'download' ? down.eager : request.kind === 'upload' && up.eager
  const ratio = options.getNumber('queue.connections.list.ratio', 0.2)
  const listers = eager && ratio > 0 && size > 2 ? Math.max(1, Math.min(size - 2, Math.round(size * ratio))) : 0
  const run: Run = {
    id: x.id, request, deps, signal: x.signal, source, target, options, down, up, throttle: x.throttle, progress: x.progress, journal: x.journal,
    marks: new DownloadMarks(options, path => originUrl(source.pool.host, source.pool.descriptor, path), deps.log),
    workers: new Workers<Unit>(scratch(x, 'work'), {
      size, listers, signal: x.signal, fail: x.fail, listed: () => { x.progress.listed = true },
      list: folder => listFolder(run, folder, finished), transfer: unit => transferUnit(run, unit),
    }),
    fresh: x.reload, action: 'overwrite', excluded: new Set(decisions.excluded), stamp: decisions.stamp, pending: x.pending, uploads: x.uploads, bulk: false, direct: false, targets: x.targets,
    message: x.message, report: x.report, questions: new Mutex(), ask: (file, error) => abandonable(deps.prompter.failed(x.snapshot(), file, error), x.signal),
    askExisting: items => askExisting(x, items, 'running'),
  }
  return run
}

async function askExisting(x: Execution, items: TransferPromptItem[], after: 'preparing' | 'running'): Promise<{ action: ExistsAction; excluded: string[] }> {
  x.enter('prompt', 'Waiting for a decision about existing files')
  try { return await abandonable(x.deps.prompter.exists(x.snapshot(), items), x.signal) } finally { if (!x.signal.aborted) x.enter(after, after === 'running' ? 'Transferring {0}' : 'Preparing {0}') }
}

// ---- downloads, uploads and copies

async function transferTree(run: Run, x: Execution, finished: Spool<FinishedFolder>): Promise<void> {
  const { request, workers, progress } = run
  const bulk = await attempt(run, () => bulkSides(run))
  run.bulk = bulk.length > 0
  const parents = new Map<string, Promise<PathRef>>(), targets = separateTargets(run)
  const found = await mapLimit(request.roots.keys(), workers.size, async index => {
    let unit: Unit | undefined
    if (run.excluded.has(String(index))) return undefined
    // Nothing to go on with when the only item fails.
    if (request.roots.length === 1) return rootUnit(run, index, targets[index]!, parents)
    const { remote, local } = request.roots[index]!
    if (!await guard(run, request.kind === 'upload' ? local! : remote.path, async () => { unit = await rootUnit(run, index, targets[index]!, parents) })) progress.failed()
    return unit
  })
  const roots = found.filter(unit => unit !== undefined)
  await chooseAction(run, x, roots)
  const eager = !run.bulk && (request.kind === 'download' ? run.down : run.up).eager && request.kind !== 'copy'
  if (eager) x.enter('running', 'Transferring {0}')
  else x.enter('preparing', 'Preparing {0}')
  const ready: Unit[] = []
  for (const unit of roots) {
    if (run.excluded.has(unit.id)) { if (!unit.folder) progress.skipped(); continue }
    if (unit.folder && !await guard(run, displayName(unit), () => resolveRootFolder(run, unit))) { progress.failed(); continue }
    ready.push(unit)
  }
  // New names have to be known after a crash, otherwise the next start would choose others.
  await x.save()
  for (const unit of ready) add(run, unit)
  if (!eager) {
    await workers.run(false)
    x.enter('running', 'Transferring {0}')
  }
  if (run.bulk) await announced(run, bulk, () => workers.run(true))
  else await workers.run(true)
  await finishFolders(run, finished)
}

/** Reads the attributes of a selected item and what exists at its target. */
async function rootUnit(run: Run, index: number, path: string, parents: Map<string, Promise<PathRef>>): Promise<Unit> {
  const { kind, roots } = run.request, { remote, local, target } = roots[index]!, id = String(index)
  let unit: Unit
  if (kind === 'upload') {
    const source = await statLocal(local!)
    if (!source) throw new BackendError('local-not-found', undefined, { path: local! })
    unit = { id, way: 'up', folder: source.folder, local: local!, remote: { ...remote, type: source.folder ? isFolder(remote) ? remote.type : 'directory' : 'file' }, source }
  } else {
    const { source, ref, real } = await rootSource(run, index)
    const way = kind === 'copy' ? 'copy' : 'down'
    unit = { id, way, folder: source.folder, remote: ref, source, ...(way === 'down' ? { local: local! } : { target: { ...target!, type: source.folder ? 'directory' : 'file' } }), ...(real !== undefined && { real, trail: [] }) }
  }
  if (targetPath(unit) !== path) redirect(unit, path)
  // A target from an earlier run is looked up when its turn comes.
  if (!run.pending.has(id) && !await lookUp(run, unit) && unit.way !== 'down') {
    const parent = dirname((unit.target ?? unit.remote).path)
    let ready = parents.get(parent)
    if (!ready) parents.set(parent, ready = findRemote(run, run.target, { path: parent, type: 'directory' }).then(found => found?.ref ?? ensureParent(run, path)))
    const folder = await ready
    // The browser knows which folder is meant when several have the same name.
    if (unit.target) unit.target = inFolder(folder, unit.target); else unit.remote = inFolder(folder, unit.remote)
  }
  return unit
}

async function rootSource(run: Run, index: number): Promise<{ source: Facts; ref: Unit['remote']; real?: string }> {
  const { remote } = run.request.roots[index]!, o = { signal: run.signal }
  if (remote.path === '/') return { source: { folder: true }, ref: remote }
  let item: RemoteItem
  try { item = await attempt(run, () => run.source.use(run.signal, s => s.features.stat(remote, o))) } catch (e) {
    // Object stores have folders without an object of their own; listing tells whether there is one.
    if (!isFolder(remote) || !isMissing(e)) throw e
    return { source: { folder: true }, ref: remote }
  }
  if (item.type !== 'symlink') return { source: factsOf(item, isFolder(item)), ref: { ...refOf(item), ...(remote.versionId !== undefined && { versionId: remote.versionId }) } }
  // A selected link stands for what it leads to.
  const real = normalizePath(item.linkTarget?.startsWith('/') ? item.linkTarget : `${dirname(item.path)}/${item.linkTarget ?? basename(item.path)}`)
  const behind = await attempt(run, () => run.source.use(run.signal, s => s.features.stat({ path: real, type: item.linkTargetType ?? 'file' }, o)))
  return { source: factsOf(behind, isFolder(behind)), ref: refOf(behind), real }
}

async function chooseAction(run: Run, x: Execution, roots: Unit[]): Promise<void> {
  const { request } = run, { decisions } = x
  if (!decisions.action) {
    const key = request.kind === 'copy' ? 'queue.copy.action' : `queue.${request.kind}.${x.reload ? 'reload.' : ''}action`
    let action = request.exists ?? run.options.getString(key, 'ask') as ExistsAction
    if (action === 'overwrite') run.fresh = true
    if (action === 'ask') {
      const { items, conflicts } = await overview(run, roots, roots.map(unit => unit.way === 'down' ? basename(unit.remote.path) : basename(targetPath(unit))))
      // Files that appear at the target from now on are asked about one by one.
      if (!conflicts) { run.action = 'ask'; return }
      const answer = await askExisting(x, items, 'preparing')
      action = answer.action
      if (action === 'overwrite') run.fresh = true
      decisions.excluded = answer.excluded
      run.excluded = new Set(answer.excluded)
    }
    if (action === 'cancel' || action === 'ask') throw new BackendError('canceled')
    decisions.action = action
  }
  run.action = decisions.action
}

/** Puts a unit into the queue unless it is excluded or was completed before. */
function add(run: Run, unit: Unit): void {
  const { progress, workers } = run
  if (run.excluded.has(unit.id)) { if (!unit.folder) progress.skipped(); return }
  if (unit.folder && unit.link === undefined) return workers.addFolder(unit)
  if (unit.existing && run.journal.has(journalKey(unit))) return progress.done(unit.source.size)
  progress.found(unit.source.size)
  workers.addUnit(unit)
}

async function listFolder(run: Run, folder: Unit, finished: Spool<FinishedFolder>): Promise<void> {
  // Asking for another attempt lists the folder again.
  const emitted = new DigestSet(), key = `folder ${folder.id}`
  const done = await guard(run, displayName(folder), async () => {
    if (folder.way === 'copy' && await copyFolder(run, folder)) return
    if (await enterFolder(run, folder)) run.journal.add(key)
    else if (!run.journal.has(key)) return walk(run, folder, unit => { if (emitted.add(unit.id)) add(run, unit) })
    const { way, local, remote, target, source } = folder
    await walk(run, folder, unit => { if (emitted.add(unit.id)) add(run, unit) })
    finished.push({ way, remote, source, ...(local !== undefined && { local }), ...(target && { target }) })
  })
  if (!done) run.progress.failed()
}

/** Copies a new folder with one request, if the server can and nothing in it is excluded. */
async function copyFolder(run: Run, folder: Unit): Promise<boolean> {
  const key = journalKey(folder)
  if (run.journal.has(key) && await lookUp(run, folder)) { run.progress.done(); return true }
  if (run.source !== run.target || folder.existing || [...run.excluded].some(id => id.startsWith(folder.id + '/'))) return false
  if (!await copyOnServer(run, folder)) return false
  run.progress.done()
  run.journal.add(key)
  return true
}

async function finishFolders(run: Run, finished: Spool<FinishedFolder>): Promise<void> {
  await Promise.all(Array.from({ length: run.workers.size }, async () => {
    for (let folder; !run.signal.aborted && (folder = finished.shift()) !== undefined;) await finishFolder(run, folder)
  }))
  if (run.signal.aborted) throw new BackendError('canceled')
}

// ---- synchronisation

async function synchronize(run: Run, x: Execution, finished: Spool<FinishedFolder>): Promise<void> {
  const { request, workers, progress, deps } = run, { decisions } = x
  const bulk = await attempt(run, () => bulkSides(run))
  run.bulk = bulk.length > 0
  const plan = new SyncPlan(run)
  const pairs = await mapLimit(request.roots.entries(), workers.size, ([i, root]) => rootPair(run, i, basename(root.remote.path), root.remote, root.local!))
  for (const { id, remote, local, remoteFacts, localFacts } of pairs) {
    const source = localFacts ?? remoteFacts
    if (source?.folder) await refuseNested(run, { id, way: 'up', folder: true, remote, local, source })
  }
  let action = decisions.sync ?? request.sync
  await plan.build(pairs, action, scratch(x, 'compare'), x.fail)
  if (!action) {
    const nothing = (['download', 'upload', 'mirror'] as const).every(a => plan.units(a, run.excluded).next().done)
    if (nothing && !plan.items('mirror').some(i => i.warning)) { progress.listed = true; return }
    x.enter('prompt', 'Waiting for a decision about the synchronization')
    const answer = await abandonable(deps.prompter.sync(x.snapshot(), a => plan.items(a)), run.signal)
    action = answer.action
    if (action === 'cancel') throw new BackendError('canceled')
    decisions.excluded = answer.excluded
    run.excluded = new Set(answer.excluded)
  }
  if (action === 'cancel') throw new BackendError('canceled')
  decisions.sync = action
  await x.save()
  const unresolved = plan.items(action).filter(i => i.warning && i.direction === 'none' && !covered(run.excluded, i.id))
  progress.unresolved = unresolved.length
  if (unresolved.length) deps.unresolved?.(x.snapshot(), unresolved)
  const folders: Unit[][] = []
  for (const unit of plan.units(action, run.excluded)) {
    if (unit.folder) (folders[unit.id.split('/').length] ??= []).push(unit)
    else { progress.found(unit.source.size); workers.addUnit(unit) }
  }
  progress.listed = true
  x.enter('running', 'Transferring {0}')
  // One level after the other: a folder needs its parent.
  const broken = new Set<string>(), created = new Map<string, { ref: PathRef; isNew: boolean }>()
  for (const level of folders) {
    await mapLimit(level ?? [], workers.size, async folder => {
      folder.remote = inFolder(created.get(parentId(folder.id) ?? '')?.ref, folder.remote)
      let isNew = false
      if (!covered(broken, folder.id) && await guard(run, displayName(folder), async () => { isNew = await enterFolder(run, folder) })) {
        if (isNew) finished.push(folder)
        if (folder.way === 'up') created.set(folder.id, { ref: folder.remote, isNew })
        return
      }
      broken.add(folder.id)
    })
  }
  if (broken.size || created.size) settle(run, broken, created)
  if (run.bulk) await announced(run, bulk, () => workers.run(true))
  else await workers.run(true)
  await finishFolders(run, finished)
}

/** Files learn the identifiers of their new folders; those whose folder could not be created have failed with it. */
function settle({ workers, progress }: Run, broken: Set<string>, created: Map<string, { ref: PathRef; isNew: boolean }>): void {
  for (let left = workers.units.length; left > 0; left--) {
    const unit = workers.units.shift()!
    if (covered(broken, unit.id)) progress.begin(unit.id, unit.source.size).failed()
    else {
      const folder = unit.way === 'up' ? created.get(parentId(unit.id) ?? '') : undefined
      if (folder) unit.remote = inFolder(folder.ref, unit.remote)
      if (folder?.isNew) delete unit.seen
      workers.addUnit(unit)
    }
  }
}
