import { basename as localBasename } from 'node:path'
import type { CustomVersioning, Host, ItemAttributes, Logger, PathRef, PreferenceStore, AppPaths, SessionPool, TransferPrompter, TransferPromptItem, TransferSnapshot } from '../contracts/index.ts'
import { basename } from '../util/paths.ts'

export interface TransferDeps {
  /** Called once for all running transfers of the same server and mode; closed when the last of them ends. */
  pool(host: Host, transfer: TransferSnapshot): Promise<SessionPool>
  prompter: TransferPrompter
  preferences: PreferenceStore
  /** `ProtocolModule.resumeUpload`. Asked after `pool` resolved for a host of that protocol. */
  resumeSupported(protocol: string): boolean
  paths: AppPaths
  log: Logger
  versioning: CustomVersioning
  /** False keeps the list of transfers in memory only; unfinished files can still be continued. For the command line client. */
  persistent?: boolean
  /** Moves a local file that is about to be replaced to the trash. Without it the file is overwritten. */
  trash?(path: string): Promise<void>
  /** Told once per synchronisation about files that differ, but for which no direction can be chosen. */
  unresolved?(transfer: TransferSnapshot, items: TransferPromptItem[]): void
  /** Told about finished transfers. */
  notify?(title: string, body: string, options?: { transferId?: string }): void
}

/** What is known about one side of a file. */
export type Facts = Pick<ItemAttributes, 'size' | 'modified' | 'created' | 'checksum' | 'etag' | 'mode' | 'owner' | 'group' | 'contentType' | 'metadata'> & { folder: boolean }

/** One file or folder to transfer. Plain data, because it may wait on disk. */
export interface Unit {
  /** `<index of the root>/<name>/<name>`. Unique in the transfer and stable across restarts. */
  id: string
  way: 'down' | 'up' | 'copy'
  folder: boolean
  /** Source of downloads and copies, target of uploads. */
  remote: PathRef
  /** Target of downloads, source of uploads. */
  local?: string
  /** Target of copies. */
  target?: PathRef
  /** Attributes of the source. */
  source: Facts
  /** State of the target: null is missing, undefined has to be looked up. */
  existing?: Facts | null
  /** Create a symbolic link with this target instead of transferring the contents. */
  link?: string
  /** Location of the folder after following links, when that differs from its path. */
  real?: string
  /** Folders in which links were followed to get here; protects against loops. */
  trail?: string[]
  /** The server can only check the complete contents of the file (`SessionFeatures.ranges`): no segments, no resuming. */
  whole?: boolean
  /** `source` describes a link that is followed. The file behind it has another size and date. */
  behind?: boolean
  /** The server has refused to rename the uploaded file, so that it has to be stored under its own name at once. */
  direct?: boolean
  /** How often this run has begun to store the file. */
  attempts?: number
  /** The server may have copied a part of this folder already: what is there is no file of somebody else. */
  partial?: boolean
  /** When `existing` was looked up. Absent when nothing can be there, because the folder is new. */
  seen?: number
  /** Set once it is known what to do with an existing target. */
  decision?: 'replace' | 'append'
}

export function factsOf(item: { type: string; attributes: ItemAttributes }, folder = item.type !== 'file'): Facts {
  const { size, modified, created, checksum, etag, mode, owner, group, contentType, metadata } = item.attributes
  return {
    folder,
    ...(size !== undefined && !folder && { size }), ...(modified !== undefined && { modified }), ...(created !== undefined && { created }),
    ...(checksum && { checksum }), ...(etag !== undefined && { etag }), ...(mode !== undefined && { mode }),
    ...(owner !== undefined && { owner }), ...(group !== undefined && { group }),
    ...(contentType !== undefined && { contentType }), ...(metadata && { metadata }),
  }
}

/** Takes over from the containing folder what tells it apart from others with the same path. */
export function inFolder(folder: PathRef | undefined, ref: PathRef): PathRef {
  return { ...ref, ...(folder?.fileId !== undefined && ref.parentId === undefined && { parentId: folder.fileId }), ...(folder?.region !== undefined && ref.region === undefined && { region: folder.region }) }
}

/** Something else in the same folder. */
export function sibling({ parentId, region }: PathRef, path: string, type: PathRef['type']): PathRef {
  return { path, type, ...(parentId !== undefined && { parentId }), ...(region !== undefined && { region }) }
}

export const targetPath = (unit: Unit): string => unit.way === 'down' ? unit.local! : (unit.target ?? unit.remote).path

/** Name of the file or folder that is transferred. */
export const nameOf = (unit: Unit): string => unit.way === 'up' ? localBasename(unit.local!) : basename(unit.remote.path)

const side = (f: Facts) => ({ ...(f.size !== undefined && { size: f.size }), ...(f.modified !== undefined && { modified: f.modified }) })

/** A completed file is recognised by its place and by the version that was transferred. */
export function journalKey(unit: Unit): string { return JSON.stringify([unit.id, unit.source.size, unit.source.modified]) }

/** Entry of the journal for something at whose target there may be incomplete data. */
export function begunKey(unit: Unit, path: string): string { return JSON.stringify(['begun', unit.id, path]) }

/** Entry of the journal for a temporary name that was used. */
export function attemptKey(unit: Unit, attempt: number): string { return JSON.stringify(['attempt', unit.id, attempt]) }

/** Row of the overwrite prompt. */
export function promptItem(unit: Unit, existing: Facts | null, name = nameOf(unit)): TransferPromptItem {
  const parent = parentId(unit.id), { size } = unit.source
  const warning = !existing || unit.folder ? undefined : size === 0 ? 'The file is empty' : size !== existing.size ? 'The size differs from the existing file' : undefined
  // For copies `local` describes the existing file on the target server.
  const source = side(unit.source), target = existing && side(existing)
  return {
    id: unit.id, ...(parent !== undefined && { parentId: parent }), name, folder: unit.folder,
    ...(unit.way === 'up' ? { local: source, ...(target && { remote: target }) } : { remote: source, ...(target && { local: target }) }),
    create: !existing, ...(warning && { warning }),
  }
}

/** Whether `id` or a folder above it is in `ids`. */
export function covered(ids: Pick<ReadonlySet<string>, 'has' | 'size'>, id: string): boolean {
  if (!ids.size) return false
  for (let end = id.length; end > 0; end = id.lastIndexOf('/', end - 1)) if (ids.has(id.slice(0, end))) return true
  return false
}

export function parentId(id: string): string | undefined {
  const end = id.lastIndexOf('/')
  return end < 0 ? undefined : id.slice(0, end)
}
