import { join } from 'node:path'
import type { PathRef, RemoteItem, SyncAction, TransferPromptItem } from '../contracts/index.ts'
import { BackendError } from '../errors.ts'
import { mapLimit } from '../util/async.ts'
import { isFolder, joinPath, refOf } from '../util/paths.ts'
import { hashFile } from './checksum.ts'
import type { Comparison } from './compare.ts'
import { compareFiles } from './compare.ts'
import { isMissing } from './errors.ts'
import { listLocal, statLocal } from './files.ts'
import type { Facts, Unit } from './model.ts'
import { covered, factsOf, inFolder, parentId } from './model.ts'
import { originOf } from './origins.ts'
import type { Run } from './run.ts'
import { guard } from './run.ts'
import { isUnfinished } from './store.ts'
import { LocalNames, findRemote, listRemote, remoteName, storedChecksum } from './walk.ts'
import { Workers } from './workers.ts'

type Direction = 'up' | 'down' | 'none'

/** A file or folder that differs, or a folder that contains one. Equal files are not kept. */
interface Entry {
  id: string
  name: string
  folder: boolean
  remote: PathRef
  local: string
  remoteFacts?: Facts
  localFacts?: Facts
  comparison?: Comparison
  /** A file on one side and a folder on the other. */
  mismatch?: boolean
  /** A symbolic link on one side. Writing there would change what the link leads to. */
  link?: boolean
  /** Entries of this folder on the server whose names cannot be decrypted. */
  unreadable?: number
}

interface Pair { id: string; name: string; parent?: Pair; remote: PathRef; local: string; remoteFacts?: Facts; localFacts?: Facts }

export function directionOf(entry: Pick<Entry, 'folder' | 'remoteFacts' | 'localFacts' | 'comparison' | 'mismatch' | 'link'>, action: SyncAction): Direction {
  if (entry.mismatch || entry.link || action === 'cancel') return 'none'
  const only: Direction | undefined = !entry.localFacts ? 'down' : !entry.remoteFacts ? 'up' : undefined
  const wanted = action === 'download' ? 'down' : action === 'upload' ? 'up' : undefined
  if (only) return !wanted || wanted === only ? only : 'none'
  if (entry.folder || !entry.comparison) return 'none'
  const { newer, changed } = entry.comparison
  // `newer` is seen from the server.
  const byDate: Direction = newer === 1 ? 'down' : newer === -1 ? 'up' : 'none'
  if (!wanted) return byDate
  return changed || byDate !== (wanted === 'down' ? 'up' : 'down') ? wanted : 'none'
}

export class SyncPlan {
  /** By identifier: a step that is repeated after a failure must not add anything twice. */
  readonly #entries = new Map<string, Entry>()
  readonly #run: Run

  constructor(run: Run) { this.#run = run }

  /** Lists and compares everything below the roots. `action` leaves out what it would not transfer. */
  async build(roots: Pair[], action: SyncAction | undefined, path: string, fail: (e: unknown) => void): Promise<void> {
    const run = this.#run
    const workers: Workers<Pair> = new Workers<Pair>(path, {
      size: run.workers.size, listers: 0, signal: run.signal, fail, transfer: async () => undefined,
      list: async pair => {
        let children: Pair[] = []
        if (!await guard(run, pair.remote.path, async () => { children = await this.#children(pair) })) return run.progress.failed()
        // Checksums of several files are calculated at once.
        await mapLimit(children, 4, async child => { if (!await guard(run, child.remoteFacts ? child.remote.path : child.local, () => this.#add(child, action, workers))) run.progress.failed() })
      },
    })
    try {
      for (const root of roots) await this.#add(root, action, workers)
      await workers.run(false)
    } finally { workers.close() }
  }

  /** Parents before their contents. */
  get entries(): Entry[] { return this.#sorted ??= [...this.#entries.values()].sort((a, b) => a.id < b.id ? -1 : 1) }
  #sorted: Entry[] | undefined

  items(action: SyncAction): TransferPromptItem[] {
    const side = (f: Facts | undefined) => f && { ...(f.size !== undefined && { size: f.size }), ...(f.modified !== undefined && { modified: f.modified }) }
    return this.entries.map(e => {
      const direction = directionOf(e, action), parent = parentId(e.id), remote = side(e.remoteFacts), local = side(e.localFacts)
      const undecided = !e.folder && e.comparison && direction === 'none' && action === 'mirror'
      const warning = e.unreadable ? `${e.unreadable} files on the server cannot be read. Files that exist only on this computer are left out.` : e.link ? 'One side is a symbolic link' : e.mismatch ? 'A file on one side is a folder on the other' : undecided ? 'The files differ but have the same modification date' : undefined
      return {
        id: e.id, ...(parent !== undefined && { parentId: parent }), name: e.name, folder: e.folder, ...(remote && { remote }), ...(local && { local }),
        direction, create: direction !== 'none' && (!e.remoteFacts || !e.localFacts), ...(warning && { warning }),
      }
    })
  }

  /** What to transfer; folders come before their contents. */
  * units(action: SyncAction, excluded: ReadonlySet<string>): Generator<Unit> {
    const seen = Date.now()
    for (const e of this.entries) {
      const direction = directionOf(e, action)
      if (direction === 'none' || covered(excluded, e.id)) continue
      const down = direction === 'down', source = (down ? e.remoteFacts : e.localFacts)!
      yield { id: e.id, way: direction, folder: e.folder, remote: e.remote, local: e.local, source, existing: (down ? e.localFacts : e.remoteFacts) ?? null, seen, decision: 'replace' }
    }
  }

  /** Folders are only shown when something in them differs. */
  #include(pair: Pair | undefined): void {
    if (!pair || this.#entries.has(pair.id)) return
    this.#include(pair.parent)
    const { parent: _, ...entry } = pair
    this.#entries.set(pair.id, { ...entry, folder: true })
  }

  #leaveOut({ parent, ...entry }: Pair): void {
    this.#include(parent)
    this.#entries.set(entry.id, { ...entry, folder: false, link: true })
  }

  async #add(pair: Pair, action: SyncAction | undefined, workers: Workers<Pair>): Promise<void> {
    const { remoteFacts, localFacts, parent, ...rest } = pair
    if (!remoteFacts && !localFacts) return
    const facts = { ...(remoteFacts && { remoteFacts }), ...(localFacts && { localFacts }) }
    const folder = (remoteFacts ?? localFacts)!.folder
    const one = !remoteFacts || !localFacts
    if (one && action && directionOf({ folder, ...facts }, action) === 'none') return
    if (!one && remoteFacts.folder !== localFacts.folder) {
      this.#include(parent)
      this.#entries.set(pair.id, { ...rest, ...facts, folder: false, mismatch: true })
    } else if (folder) {
      if (one) this.#include(pair)
      workers.addFolder(pair)
    } else {
      const comparison = one ? undefined : await compareFiles({ facts: remoteFacts, stored: storedChecksum(this.#run, this.#run.source, pair.remote) }, { facts: localFacts, hash: algorithm => hashFile(pair.local, algorithm, this.#run.signal) })
      if (comparison?.same) return
      // An interrupted upload leaves a file that is newer than the complete one, or has no date.
      if (comparison && comparison.newer !== -1 && await this.#isUnfinished(pair)) comparison.newer = -1
      this.#include(parent)
      this.#entries.set(pair.id, { ...rest, ...facts, folder: false, ...(comparison && { comparison }) })
    }
  }

  #isUnfinished({ id, remote, local, remoteFacts, localFacts }: Pair): Promise<boolean> {
    const unit: Unit = { id, way: 'up', folder: false, remote, local, source: localFacts!, existing: remoteFacts! }
    return isUnfinished(this.#run, unit, originOf(this.#run, unit))
  }

  /** Lists both sides of a folder and finds out what belongs together. */
  async #children(pair: Pair): Promise<Pair[]> {
    const run = this.#run
    const pairs = new Map<string, Pair>(), links = new Map<string, Pair>()
    let unreadable = 0
    if (pair.remoteFacts) {
      const found: { item: RemoteItem; key: string }[] = [], names = new LocalNames()
      try { await listRemote(run, run.source, pair.remote, (item, key) => { if (run.down.accept(item.name, isFolder(item))) found.push({ item, key }) }, () => { unreadable++ }) } catch (e) { if (!isMissing(e)) throw e }
      // Files whose names are the same here must always get the same local name, or the next synchronisation would mix them up.
      found.sort((a, b) => a.item.name < b.item.name ? -1 : a.item.name > b.item.name ? 1 : a.key < b.key ? -1 : 1)
      for (const { item, key } of found) {
        const name = names.choose(item.name)
        ;(item.type === 'symlink' ? links : pairs).set(LocalNames.key(name), { id: `${pair.id}/${key}`, name: item.name, parent: pair, remote: refOf(item), local: join(pair.local, name), remoteFacts: factsOf(item) })
      }
    }
    if (pair.localFacts) {
      for await (const batch of listLocal(pair.local)) {
        for (const entry of batch) {
          const name = remoteName(entry.name)
          if (!run.up.accept(name, entry.facts.folder)) continue
          const key = LocalNames.key(entry.name), other = pairs.get(key), link = links.get(key)
          if (entry.link || link) {
            const counterpart = entry.link ? other : link
            pairs.delete(key)
            if (counterpart) this.#leaveOut({ ...counterpart, localFacts: entry.facts })
            continue
          }
          // One of the unreadable entries may be this very file.
          if (!other && unreadable) continue
          if (other) { other.localFacts = entry.facts; other.local = entry.path } else {
            pairs.set('/' + entry.name, {
              id: `${pair.id}/${entry.name}`, name: entry.name, parent: pair, local: entry.path, localFacts: entry.facts,
              remote: inFolder(pair.remote, { path: joinPath(pair.remote.path, name), type: entry.facts.folder ? 'directory' : 'file' }),
            })
          }
        }
      }
    }
    if (unreadable) {
      this.#include(pair)
      this.#entries.get(pair.id)!.unreadable = unreadable
      for (let i = 0; i < unreadable; i++) run.progress.failed()
      run.report(new BackendError('vault-failure', `${unreadable} files cannot be read. Local files next to them were not uploaded.`, { path: pair.remote.path }))
    }
    return [...pairs.values()]
  }
}

export async function rootPair(run: Run, index: number, name: string, remote: PathRef, local: string): Promise<Pair> {
  const [localFacts, entry] = await Promise.all([statLocal(local), findRemote(run, run.source, remote)])
  return { id: String(index), name, remote: entry?.ref ?? remote, local, ...(entry && { remoteFacts: entry.facts }), ...(localFacts && { localFacts }) }
}
