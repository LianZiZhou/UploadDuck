import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { OpOptions, SessionFeatures } from '../contracts/session.ts'
import { BackendError } from '../errors.ts'
import { dirname, isDescendant, isFolder, joinPath } from '../util/paths.ts'

/** Files that make a folder a vault. */
export const MARKERS = ['masterkey.cryptomator', 'vault.cryptomator', 'vault.uvf']
/** The folders with the encrypted contents, after `fold`. */
const STORAGE = /^[dm]$/
/**
 * One spelling for all that a server may take for the same path. Windows ignores case, dots and spaces at the end, and the type of
 * the stream after a colon (the colon of a drive has nothing behind it); macOS ignores some characters that are not visible.
 */
export function fold(path: string): string {
  return path.normalize('NFC').replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '').toLowerCase()
    .split('/').map(name => name.replace(/:.+$/, '').replace(/[. ]+$/, '')).join('/')
}

/** Resolves with undefined when nothing is there. Has to reject when that cannot be told, because a vault may be overlooked then. */
export type Look = (ref: PathRef) => Promise<RemoteItem | undefined>
export interface FoundVault { folder: PathRef; markers: RemoteItem[] }

/** Folders above `path` whose storage the path may lead into. */
export function storageOwners(path: string): string[] {
  const parts = path.split('/').slice(1)
  return parts.flatMap((part, i) => STORAGE.test(fold(part)) ? ['/' + parts.slice(0, i).join('/')] : [])
}

/** The folder, if it is a vault. */
export async function vaultAt(path: string, look: Look): Promise<FoundVault | undefined> {
  for (const name of MARKERS) {
    const item = await look({ path: joinPath(path, name), type: 'file' })
    if (item && !isFolder(item)) return { folder: { path, type: 'directory' }, markers: [item] }
  }
  return undefined
}

/**
 * Finds the vault that a path leads into which no listing vouches for: one that was typed or comes from a bookmark. Spelling does
 * not matter, as the server is asked about exactly this path. A folder `d` in it can be the storage of the vault or, when the
 * vault is open, a folder of the user. A clear-text path does not exist on the server, but the folder of its vault does. For what
 * goes into a folder that may be a vault itself, pass the path of something in it. `isPlain` spares folders that were checked.
 */
export async function vaultAbove(path: string, look: Look, isPlain: (folder: string) => boolean = () => false): Promise<FoundVault | undefined> {
  for (const owner of storageOwners(path)) {
    const found = isPlain(owner) ? undefined : await vaultAt(owner, look)
    if (found) return found
  }
  if (path === '/') return undefined
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    if (isPlain(folder)) return undefined
    if (folder === '/' || await look({ path: folder, type: 'directory' })) return vaultAt(folder, look)
  }
}

/**
 * Paths in the folder of a vault that the formats use. Everything else below it would be readable, even if it is in a folder `d`,
 * which is a name like any other in the open vault. Names may have an addition, as uploads with temporary names have.
 */
const STORED = new RegExp('^(?:' + [
  '(?:masterkey|vault)\\.cryptomator[^/]*', 'vault\\.uvf[^/]*',
  // Entries of formats 7 and 8 and of UVF, with the files in their containers, and entries of format 6.
  'd(?:/HH(?:/H{30}(?:/(?:[^/]+\\.(?:c9r|c9s|uvf)[^/]*(?:/(?:(?:dir|symlink|contents)\\.c9r|name\\.c9s|(?:dir|symlink)\\.uvf)[^/]*)?|dir(?:id\\.c9r|\\.uvf)[^/]*|(?:0|1S)?H{26,}=*[^/]*))?)?)?',
  // Full names of format 6.
  'm(?:/HH(?:/HH(?:/H{32}\\.lng[^/]*)?)?)?',
].join('|').replaceAll('H', '[A-Z2-7]') + ')$')
/** `path` is relative to the vault. */
export function isStored(path: string): boolean { return STORED.test(path) }

// ---- what must not be destroyed

/** Path of the folder that has the place of `vault` in `path`, in the spelling of `path`; undefined when it leads elsewhere. */
export function counterpart(path: string, vault: string): string | undefined {
  if (!isDescendant(fold(path), fold(vault))) return undefined
  return vault === '/' ? '/' : path.split('/').slice(0, vault.split('/').length).join('/')
}

/** Looks with a session. What nobody may see cannot be the key file of a vault that somebody uses here. */
export function lookWith(features: SessionFeatures, options?: OpOptions): Look {
  return async ref => {
    try { return await features.stat(ref, options?.signal ? { signal: options.signal } : {}) } catch (e) {
      if (e instanceof BackendError && (e.code === 'not-found' || e.code === 'access-denied')) return undefined
      throw e
    }
  }
}

/** Vaults that would be lost without `path`: it is their storage, a part of it that looks like a folder of the user, or a key file. */
async function endangered(path: string, look: Look): Promise<string[]> {
  const name = fold(path).split('/').at(-1)!, above = dirname(path), lost: string[] = []
  const candidates = [...STORAGE.test(name) || MARKERS.includes(name) ? [above] : [], ...name.length === 2 && fold(above).endsWith('/d') ? [dirname(above)] : []]
  for (const vault of candidates) if (await isWhole(vault, look)) lost.push(vault)
  return lost
}
/** A key file without encrypted files beside it is only a copy. */
async function isWhole(vault: string, look: Look): Promise<boolean> {
  const storage = await vaultAt(vault, look) && await look({ path: joinPath(vault, 'd'), type: 'directory' })
  return storage !== undefined && isFolder(storage)
}

/** The first of `paths` whose removal would destroy a vault that stays otherwise. `open` are the paths of unlocked vaults. */
export async function findThreat(paths: string[], open: string[], look: Look): Promise<string | undefined> {
  for (const path of paths) {
    const vaults = await endangered(path, look)
    // The decrypted files of an open vault are only reached in its own spelling. Any other one leads to the encrypted files.
    for (const vault of open) {
      const place = isDescendant(path, vault) ? undefined : counterpart(path, vault)
      if (place !== undefined && await isWhole(place, look)) vaults.push(place)
    }
    if (vaults.some(vault => !paths.some(p => p === vault || isDescendant(vault, p)))) return path
  }
  return undefined
}
