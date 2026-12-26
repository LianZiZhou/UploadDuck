import type { Session, UploadSource } from '../contracts/index.ts'
import { refOf } from '../util/paths.ts'
import { sameVersion } from './compare.ts'
import { statLocal } from './files.ts'
import type { Facts, Unit } from './model.ts'
import { factsOf } from './model.ts'
import type { Run } from './run.ts'
import { RESUMABLE, attempt } from './run.ts'
import { RemoteSource, localSource } from './streams.ts'

/** Where the data comes from, and the session that stores it. */
export interface Origin {
  use<T>(signal: AbortSignal, fn: (session: Session, source: UploadSource) => Promise<T>): Promise<T>
  /** The data as a local file. */
  local?: string
  /** The present state of the file that is read when it is another version than `unit.source`. */
  changed?(): Promise<Facts | undefined>
}

export function originOf(run: Run, unit: Unit): Origin { return unit.way === 'copy' ? relay(run, unit) : localOrigin(run, unit) }

function localOrigin(run: Run, unit: Unit): Origin {
  const path = unit.local!
  return {
    local: path, use: (signal, fn) => run.target.use(signal, session => fn(session, localSource(path, unit.source.size!))),
    changed: async () => {
      const now = await statLocal(path), { size, modified } = unit.source
      return now && (now.folder || now.size !== size || now.modified !== modified) ? now : undefined
    },
  }
}

/** Reads from one server while writing to another, or on one session that can do both. */
function relay(run: Run, unit: Unit): Origin {
  const { source, target } = run
  return {
    use: (signal, fn) => {
      const join = async (from: Session, to: Session) => {
        const data = new RemoteSource(from, unit.remote, unit.source.size ?? Infinity, signal)
        try { return await fn(to, data) } finally { await data.closed() }
      }
      if (source === target) return source.use(signal, s => join(s, s))
      // Always taking the connections in the same order prevents two opposite copies from waiting for each other.
      return source.key < target.key ? source.use(signal, from => target.use(signal, to => join(from, to))) : target.use(signal, to => source.use(signal, from => join(from, to)))
    },
    changed: async () => {
      // Small files arrive in one piece, and asking would take as long as copying them.
      if (unit.source.size === undefined || unit.source.size < RESUMABLE) return undefined
      const now = factsOf(await attempt(run, () => source.use(run.signal, s => s.features.stat(refOf(unit.remote), { signal: run.signal }))))
      return sameVersion(now, unit.source) ? undefined : now
    },
  }
}
