import type { Prompts } from '../core/auth/prompts.ts'
import type { PathRef, RemoteItem } from '../core/contracts/index.ts'
import { BackendError } from '../core/errors.ts'
import { mapLimit } from '../core/util/async.ts'
import { basename, dirname, isDescendant, isFolder } from '../core/util/paths.ts'
import { confirm, quoted } from './context.ts'
import { copyTree, findItem, isServerSide, listFolder, moveTree, statItem } from './tree.ts'
import type { Remote } from './tree.ts'
import { asStored, crossVaults } from './vaults.ts'
import type { Crossing, VaultAccess } from './vaults.ts'

export interface Place {
  remote: Remote
  vaults: VaultAccess
  prompts: Prompts
  /** Of the protocol; a server may ignore case nevertheless. */
  caseSensitive: boolean
  /** Existing files at the target are replaced without a question. */
  replace?: boolean
}

const fold = (path: string) => path.normalize('NFC').toLowerCase()

/** Rejects what would destroy files, before anything is touched. */
export function checkCrossings(items: Crossing[], caseSensitive: boolean): void {
  const targets = new Set<string>()
  for (const { source, target } of items) {
    if (isDescendant(target.path, source.path)) throw new BackendError('invalid-argument', `${basename(source.path)} cannot be placed into itself`, { path: source.path })
    const holder = items.find(i => isDescendant(i.source.path, target.path))
    if (holder) throw new BackendError('conflict', `${basename(target.path)} cannot be replaced, because ${basename(holder.source.path)} is inside of it`, { path: holder.source.path })
    const key = caseSensitive ? target.path : fold(target.path)
    if (targets.has(key)) throw new BackendError('conflict', `Several items are named ${basename(target.path)}. Move or copy them one after the other`, { path: source.path })
    targets.add(key)
  }
}

/** Asks once for all targets that exist. Rejects when the user declines. */
async function findExisting({ remote, prompts, caseSensitive, replace }: Place, items: Crossing[]): Promise<{ existing: Set<Crossing>; same: Set<Crossing> }> {
  const existing = new Set<Crossing>(), same = new Set<Crossing>()
  const found = (await mapLimit(items, remote.parallel, async item => {
    const { source, target } = item
    const similar = fold(source.path) === fold(target.path)
    if (similar && !caseSensitive) { same.add(item); return undefined }
    const present = await findItem(remote, target)
    if (!present) return undefined
    // The server may ignore case, so that the source answers to the new name as well. Replacing it would delete it.
    if (similar) {
      const names = await listFolder(remote, { path: dirname(target.path), type: 'directory' }, { onUnreadable: () => undefined })
      if (!names.some(i => i.name === basename(target.path))) { same.add(item); return undefined }
    }
    existing.add(item)
    return present
  })).filter(i => i !== undefined)
  if (found.length && !replace) {
    const message = found.length === 1 ? `${found[0]!.name} already exists in this folder. Do you want to replace it?` : `These items already exist in this folder: ${quoted(found)}. Do you want to replace them?`
    if (!await confirm(prompts, 'Overwrite', message, 'Replace', remote.signal)) throw new BackendError('canceled')
  }
  return { existing, same }
}

/**
 * Moves or copies files and folders within one server. Asks before anything is replaced or leaves a vault decrypted; whole
 * vaults that are moved stay encrypted and are locked at their new place. `onDone` learns about every finished item.
 */
export async function relocate(place: Place, how: 'move' | 'copy', items: Crossing[], onDone?: (source: RemoteItem, target: RemoteItem, asStored: boolean) => void): Promise<RemoteItem[]> {
  checkCrossings(items, place.caseSensitive)
  const { remote, vaults, prompts } = place
  if (how === 'move') await vaults.protect(remote, items.map(i => i.source.path))
  const stored = await crossVaults(items, vaults, vaults, {
    prompts, signal: remote.signal,
    // Nobody who renames a vault expects to lose the encryption.
    settled: ({ source, target }) => (how === 'move' && vaults.service.find(source.path) !== undefined) || isServerSide(remote, how, source, target),
  })
  const { existing, same } = await findExisting(place, items)
  for (const { target: { path } } of existing) {
    const vault = vaults.service.list().find(v => v.directory.path === path || isDescendant(v.directory.path, path))
    if (vault) throw new BackendError('conflict', `The vault ${basename(vault.directory.path)} exists already and is not replaced, because its files would be lost`, { path: vault.directory.path })
  }
  const done: RemoteItem[] = []
  for (const item of items) {
    const { target } = item
    const at = stored.has(item) ? { ...remote, use: asStored(vaults.service, remote.use) } : remote
    const source = await statItem(at, item.source)
    if (how === 'copy') {
      if (same.has(item)) throw new BackendError('conflict', 'The copy needs another name, because the server ignores case', { path: source.path })
      await copyTree(at, source, target, existing.has(item))
    } else {
      try { await moveTree(at, source, target, { overwrite: existing.has(item), same: same.has(item) }) } catch (e) {
        // A part of a vault may be at the new place already. Locked, it stays protected until it is opened again.
        for (const vault of vaults.within([source.path])) vaults.lock({ path: vault, type: 'directory' })
        throw e
      }
      if (isFolder(source)) { if (stored.has(item)) await vaults.moved(source.path, target.path); else vaults.forget(source.path) }
    }
    const result = await statItem(remote, target)
    done.push(result)
    onDone?.(source, result, stored.has(item))
  }
  return done
}

/** Items inside of other selected folders go with them. */
export function outermost(items: PathRef[]): PathRef[] {
  return items.filter(i => !items.some(o => isFolder(o) && isDescendant(i.path, o.path)))
}
