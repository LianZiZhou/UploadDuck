import type { BulkFile, BulkPlan } from '../contracts/index.ts'
import { refOf } from '../util/paths.ts'
import { resolveConflict } from './conflicts.ts'
import type { Connection } from './connections.ts'
import type { Unit } from './model.ts'
import type { Run } from './run.ts'
import { guard } from './run.ts'
import { displayName, isFinished } from './units.ts'

type Kind = 'download' | 'upload'

/** Which servers want to know all files in advance. */
export async function bulkSides(run: Run): Promise<Kind[]> {
  const probe = (c: Connection) => c.use(run.signal, async ({ features }) => ({ bulk: !!features.bulk, copy: !!features.copy }))
  const source = await probe(run.source), target = run.target === run.source ? source : await probe(run.target)
  switch (run.request.kind) {
    case 'download': return source.bulk ? ['download'] : []
    case 'upload': return target.bulk ? ['upload'] : []
    case 'sync': return source.bulk ? ['download', 'upload'] : []
    case 'copy': return run.source === run.target && source.copy ? [] : [...(source.bulk ? ['download' as const] : []), ...(target.bulk ? ['upload' as const] : [])]
  }
}

/** Announces all files that are waiting for their transfer, puts them in the order of the server, and runs `work`. */
export async function announced(run: Run, sides: Kind[], work: () => Promise<void>): Promise<void> {
  let units = await decided(run)
  const plans: { connection: Connection; plan: BulkPlan }[] = []
  try {
    // The order of the source comes last and wins: waiting for a tape takes longer than anything else.
    for (const kind of [...sides].reverse()) {
      const connection = kind === 'download' ? run.source : run.target
      const files = new Map<string, Unit>()
      for (const unit of units) if (unit.link === undefined && (unit.way === 'copy' || unit.way === (kind === 'download' ? 'down' : 'up'))) files.set(pathOn(kind, unit), unit)
      if (files.size < 2) continue
      try {
        const plan = await connection.use(run.signal, async ({ features }) => features.bulk?.prepare(kind, [...files.values()].map(u => fileOf(kind, u)), { signal: run.signal }))
        if (!plan) continue
        plans.push({ connection, plan })
        const ordered = new Set(plan.files.map(f => files.get(f.file.path)).filter(u => u !== undefined))
        units = [...ordered, ...units.filter(u => !ordered.has(u))]
      } catch (e) {
        if (run.signal.aborted) throw e
        run.deps.log.warn('The server did not accept the list of files', { kind, error: String(e) })
      }
    }
    for (const unit of units) run.workers.addUnit(unit)
    await work()
  } finally {
    for (const { connection, plan } of plans) {
      const signal = AbortSignal.timeout(30_000)
      await connection.use(signal, async ({ features }) => features.bulk?.finish(plan, { signal })).catch(e => run.deps.log.warn('Cannot release the list of files', { error: String(e) }))
    }
  }
}

const pathOn = (kind: Kind, unit: Unit) => (kind === 'upload' && unit.target ? unit.target : unit.remote).path

function fileOf(kind: Kind, unit: Unit): BulkFile {
  const file = refOf(kind === 'upload' && unit.target ? unit.target : unit.remote), { size } = unit.source
  return { file, ...(size !== undefined && { size }), ...(kind === 'upload' && { exists: !!unit.existing }) }
}

/** Takes the waiting files out of the queue and drops those that will not be transferred. */
async function decided(run: Run): Promise<Unit[]> {
  const units: Unit[] = []
  for (let unit; (unit = run.workers.units.shift()) !== undefined;) {
    const next = unit
    let wanted = false, finished = false
    const done = await guard(run, displayName(next), async () => { finished = await isFinished(run, next); wanted = !finished && await resolveConflict(run, next) })
    if (done && wanted) { units.push(next); continue }
    const file = run.progress.begin(displayName(next), next.source.size)
    if (finished) { file.move(next.source.size ?? 0); file.done() } else if (done) file.skipped(); else file.failed()
  }
  return units
}
