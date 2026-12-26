import { randomUUID } from 'node:crypto'
import type { RemoteItem } from '../contracts/item.ts'
import { joinPath } from '../util/paths.ts'
import { ctrMacCipher, gcmCipher, sealAll } from './content.ts'
import type { ContentCipher, NodeType } from './content.ts'
import type { VaultConfig } from './config.ts'
import { base32Decode, base32Encode, base64UrlDecode, base64UrlPadded, sha1, sivDecrypt, sivEncrypt, vaultFailure } from './primitives.ts'
import type { MasterKeys } from './primitives.ts'

/** A clear-text folder: its id, and the remote folder with its encrypted children. */
export interface Folder { id: Buffer; path: string; /** UVF: id of the seed of its keys. */ seed?: string }

/** Where an entry is stored when it has a given type. */
export interface Slot {
  /** File with the contents, the id of the folder, or the link target. */
  path: string
  /** Remote folder that stands for the entry and holds `path`. */
  container?: string
  /** Shortened names only: file with the full encrypted name. `beside`: next to the entry, not in its container or a folder for all names. */
  long?: { path: string; name: string; beside?: boolean }
}
/** Remote file or folder that stands for the entry in the listing of its parent. */
export function entryPath(slot: Slot): string { return slot.container ?? slot.path }

/** One item of an encrypted listing, before its name has been decrypted. */
export interface Encoded {
  /** Encrypted name; undefined when it has to be read from `long`. */
  name?: string
  long?: { path: string; matches(name: string): boolean }
  /** The type depends on the files inside this remote folder. */
  container?: string
}

/** Mapping of clear-text names to remote paths. */
export interface Layout {
  readonly root: Folder
  /** Folders that exist in every vault, parents first. */
  readonly structure: string[]
  readonly content: ContentCipher
  /** A container with both a folder and a link marker, or none, has to be rejected; so always list it. */
  readonly strict: boolean
  slot(parent: Folder, name: string, type: NodeType): Slot
  /** Undefined for files that do not belong to an entry. */
  parse(parent: Folder, item: RemoteItem): Encoded | undefined
  /** Throws when the name is not authentic. The type is undefined when the name does not tell. */
  decode(parent: Folder, name: string): { name: string; type?: NodeType }
  newFolder(): Folder
  sealFolder(folder: Folder): Buffer
  openFolder(data: Buffer): Folder
  /** Copy of the id inside the folder, for recovery. */
  backup?(folder: Folder): { path: string; data: Buffer }
  /** Overwrites the keys. Nothing can be encrypted or decrypted correctly afterwards. */
  destroy(): void
}

/** Names that would break or escape the clear-text tree. */
function checkName(name: string): string {
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name)) throw vaultFailure('The vault contains an invalid file name.')
  return name
}
/** Names that were not stored as normalised UTF-8 could be listed but never be addressed. */
export function clearName(data: Buffer): string {
  const name = data.toString('utf8')
  if (!nameBytes(name).equals(data)) throw vaultFailure('The vault contains an invalid file name.')
  return checkName(name)
}
/** Bytes of a clear-text name as they are encrypted. */
export function nameBytes(name: string): Buffer { return Buffer.from(name.normalize('NFC'), 'utf8') }

function invalidName(cause?: unknown) { return vaultFailure('An encrypted file name is damaged or has been tampered with.', cause === undefined ? {} : { cause }) }

/** Folder ids and names of Cryptomator vaults, which are the same in all formats apart from their encoding. */
function sivNames(vault: string, keys: MasterKeys) {
  const key = Buffer.concat([keys.mac, keys.encryption])
  const folder = (id: Buffer): Folder => {
    const hash = base32Encode(sha1(sivEncrypt(key, id)))
    return { id, path: `${joinPath(vault, 'd')}/${hash.slice(0, 2)}/${hash.slice(2)}` }
  }
  return {
    root: folder(Buffer.alloc(0)),
    encrypt: (parent: Folder, name: string) => sivEncrypt(key, nameBytes(name), parent.id),
    decrypt(parent: Folder, sealed: Buffer | undefined): string {
      if (!sealed || sealed.length < 16) throw invalidName()
      let clear: Buffer
      try { clear = sivDecrypt(key, sealed, parent.id) } catch (e) { throw invalidName(e) }
      return clearName(clear)
    },
    newFolder: () => folder(Buffer.from(randomUUID())),
    sealFolder: (f: Folder) => f.id,
    destroy() { for (const k of [key, keys.encryption, keys.mac]) k.fill(0) },
    openFolder(id: Buffer): Folder {
      // An empty id is the id of the root: accepting it would create a cycle.
      if (!id.length || id.length > 1000) throw vaultFailure('The id of an encrypted folder is damaged.')
      return folder(id)
    },
  }
}

/** Vault formats 7 and 8. */
export function layout7(vault: string, keys: MasterKeys, config: VaultConfig, format: 7 | 8): Layout {
  const names = sivNames(vault, keys)
  const content = config.cipherCombo === 'SIV_GCM' ? gcmCipher(keys) : ctrMacCipher(keys)
  const marker = { file: 'contents.c9r', directory: 'dir.c9r', symlink: 'symlink.c9r' }
  const shorten = (name: string) => base64UrlPadded(sha1(name)) + '.c9s'
  return {
    ...names,
    content,
    structure: [joinPath(vault, 'd')],
    strict: false,
    slot(parent, child, type) {
      const name = base64UrlPadded(names.encrypt(parent, child)) + '.c9r'
      if (name.length > config.shorteningThreshold) {
        const container = joinPath(parent.path, shorten(name))
        return { path: joinPath(container, marker[type]), container, long: { path: joinPath(container, 'name.c9s'), name } }
      }
      const path = joinPath(parent.path, name)
      return type === 'file' ? { path } : { path: joinPath(path, marker[type]), container: path }
    },
    parse(parent, item) {
      const path = joinPath(parent.path, item.name)
      const isFile = item.type === 'file'
      if (item.name.endsWith('.c9s') && !isFile) return { container: path, long: { path: joinPath(path, 'name.c9s'), matches: name => shorten(name) === item.name } }
      // A file with the ending of a folder cannot be decoded, but must not go unnoticed.
      if (item.name.endsWith('.c9s')) return { name: item.name }
      if (!item.name.endsWith('.c9r') || item.name === 'dirid.c9r') return undefined
      return isFile ? { name: item.name } : { name: item.name, container: path }
    },
    decode: (parent, name) => ({ name: names.decrypt(parent, name.endsWith('.c9r') ? base64UrlDecode(name.slice(0, -4), true) : undefined) }),
    // Cryptomator writes at least one chunk here, even for the empty id of the root.
    ...(format === 8 && { backup: (f: Folder) => ({ path: joinPath(f.path, 'dirid.c9r'), data: sealAll(content, 'file', f.id, 1) }) }),
  }
}

const THRESHOLD_6 = 129
const PREFIX_6 = { file: '', directory: '0', symlink: '1S' }
/** Vault format 6: folders and links are files with a prefixed name, long names are kept in the folder `m`. */
export function layout6(vault: string, keys: MasterKeys): Layout {
  const names = sivNames(vault, keys)
  const shorten = (name: string) => base32Encode(sha1(name)) + '.lng'
  const longPath = (short: string) => `${joinPath(vault, 'm')}/${short.slice(0, 2)}/${short.slice(2, 4)}/${short}`
  return {
    ...names,
    content: ctrMacCipher(keys),
    structure: [joinPath(vault, 'd'), joinPath(vault, 'm')],
    strict: false,
    slot(parent, child, type) {
      const name = PREFIX_6[type] + base32Encode(names.encrypt(parent, child))
      if (name.length <= THRESHOLD_6) return { path: joinPath(parent.path, name) }
      const short = shorten(name)
      return { path: joinPath(parent.path, short), long: { path: longPath(short), name } }
    },
    parse(_parent, item) {
      if (item.type !== 'file') return undefined
      if (/^[A-Z2-7]{32}\.lng$/.test(item.name)) return { long: { path: longPath(item.name), matches: name => shorten(name) === item.name } }
      // No encrypted name is shorter. What follows may have been added by other software, which makes the name unreadable.
      return /^(0|1S)?[A-Z2-7]{28}/.test(item.name) ? { name: item.name } : undefined
    },
    decode(parent, name) {
      const type = name.startsWith('0') ? 'directory' : name.startsWith('1S') ? 'symlink' : 'file'
      return { name: names.decrypt(parent, base32Decode(name.slice(PREFIX_6[type].length))), type }
    },
  }
}
