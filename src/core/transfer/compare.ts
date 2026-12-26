import type { Checksum, ChecksumAlgorithm, ExistsAction } from '../contracts/index.ts'
import { sameHash } from './checksum.ts'
import type { Facts } from './model.ts'

/** One side of a comparison. Local files calculate the checksum on demand. */
export interface Side {
  facts: Facts
  hash?: (algorithm: ChecksumAlgorithm) => Promise<Checksum>
  /** Asks the server, for files whose listing has no checksum. */
  stored?: () => Promise<Checksum | undefined>
}

const MINUTE = 60_000

/**
 * Sign of `a - b`; 0 when the dates agree within the precision of the coarser one. FAT stores two seconds, FTP listings
 * show minutes.
 */
export function compareTime(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined || b === undefined) return undefined
  const unit = a % MINUTE === 0 || b % MINUTE === 0 ? MINUTE : 2000
  return Math.abs(a - b) < unit ? 0 : Math.sign(a - b)
}

/** True or false when the contents are known to be the same or different, undefined when there is no common checksum. */
async function sameContents(a: Side, b: Side): Promise<boolean | undefined> {
  // One request per file is only worth it when the dates do not agree already.
  const ask = compareTime(a.facts.modified, b.facts.modified) !== 0
  const x = a.facts.checksum ?? (ask ? await a.stored?.() : undefined), y = b.facts.checksum ?? (ask ? await b.stored?.() : undefined)
  if (x && y && x.algorithm === y.algorithm) return sameHash(x, y)
  if (x && b.hash) return sameHash(x, await b.hash(x.algorithm))
  if (y && a.hash) return sameHash(y, await a.hash(y.algorithm))
  return undefined
}

export interface Comparison {
  same: boolean
  /** Which side is newer: 1 is `a`, -1 is `b`, 0 neither, undefined when a date is missing. */
  newer: number | undefined
  /** The checksums differ, or the sizes differ although the server provides checksums. */
  changed: boolean
}

export async function compareFiles(a: Side, b: Side): Promise<Comparison> {
  const newer = compareTime(a.facts.modified, b.facts.modified)
  const known = a.facts.size !== undefined && b.facts.size !== undefined
  if (known && a.facts.size !== b.facts.size) return { same: false, newer, changed: !!(a.facts.checksum || b.facts.checksum) }
  const same = await sameContents(a, b)
  return { same: same ?? (known && newer === 0), newer, changed: same === false }
}

export type Decision = 'skip' | 'replace' | 'append' | 'rename' | 'rename-existing'

/** What to do with a file whose target exists. */
export async function decide(action: ExistsAction, source: Side, target: Side): Promise<Decision> {
  switch (action) {
    case 'skip': case 'rename': case 'rename-existing': return action
    case 'compare': {
      const { same, newer } = await compareFiles(source, target)
      return same || (newer === -1 && target.facts.size !== 0) ? 'skip' : 'replace'
    }
    case 'resume': {
      const from = source.facts.size, have = target.facts.size
      if (from === undefined || !have || have > from) return from === 0 && have === 0 ? 'skip' : 'replace'
      if (have < from) return 'append'
      return await sameContents(source, target) === false ? 'replace' : 'skip'
    }
    default: return 'replace'
  }
}
