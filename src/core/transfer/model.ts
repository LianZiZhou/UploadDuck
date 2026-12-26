import type { CustomVersioning, Host, ItemAttributes, Logger, PathRef, PreferenceStore, AppPaths, SessionPool, TransferPrompter, TransferPromptItem, TransferSnapshot } from '../contracts/index.ts'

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
export type Facts = Pick<ItemAttributes, 'size' | 'modified' | 'created' | 'checksum' | 'etag' | 'mode' | 'contentType' | 'metadata'> & { folder: boolean }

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
  /** Set once it is known what to do with an existing target. */
  decision?: 'replace' | 'append'
}

export function factsOf(item: { type: string; attributes: ItemAttributes }, folder = item.type !== 'file'): Facts {
  const { size, modified, created, checksum, etag, mode, contentType, metadata } = item.attributes
  return {
    folder,
    ...(size !== undefined && !folder && { size }), ...(modified !== undefined && { modified }), ...(created !== undefined && { created }),
    ...(checksum && { checksum }), ...(etag !== undefined && { etag }), ...(mode !== undefined && { mode }),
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

/** Whether `id` or a folder above it is in `ids`. */
export function covered(ids: ReadonlySet<string>, id: string): boolean {
  if (!ids.size) return false
  for (let end = id.length; end > 0; end = id.lastIndexOf('/', end - 1)) if (ids.has(id.slice(0, end))) return true
  return false
}

export function parentId(id: string): string | undefined {
  const end = id.lastIndexOf('/')
  return end < 0 ? undefined : id.slice(0, end)
}
