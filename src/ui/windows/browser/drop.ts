import type { Host, PathRef, ProtocolDescriptor, RemoteItem } from '../../../core/contracts/index.ts'
import type { Capabilities } from '../../../shared/api.ts'
import { dirname, isDescendant } from '../../../core/util/paths.ts'
import { filesAllowed } from './command-state.ts'
import { directoryRef, folderAt, isNavigable } from './items.ts'

/**
 * Remote files on the drag board. The payload can only be read on drop, so the server is repeated in a type name, which other
 * windows see while the pointer moves.
 */
export const ITEMS_TYPE = 'application/x-uploadduck-items'
const SERVER_TYPE = 'application/x-uploadduck-server-'
export interface RemotePayload { browserId: string; host: Host; items: RemoteItem[]; cut?: boolean }

/** Same account on the same server: files can be moved between two windows without a transfer. */
export function serverKey(host: Host): string {
  return JSON.stringify([host.protocol, host.vendor ?? '', host.hostname.toLowerCase(), host.port, host.anonymous ? '' : host.username ?? '', host.region ?? ''])
}
/** FNV-1a; only distinguishes servers inside one drag type name. */
function hash(text: string): string {
  let h = 0x811c9dc5
  for (const c of new TextEncoder().encode(text)) h = Math.imul(h ^ c, 0x01000193) >>> 0
  return h.toString(16)
}
export const serverType = (host: Host): string => SERVER_TYPE + hash(serverKey(host))

type Board = Pick<DataTransfer, 'setData' | 'getData' | 'types'>
export function writePayload(board: Board, payload: RemotePayload): void {
  board.setData(ITEMS_TYPE, JSON.stringify(payload))
  board.setData(serverType(payload.host), '1')
}
export function readPayload(board: Board): RemotePayload | undefined {
  const text = board.getData(ITEMS_TYPE)
  if (!text) return undefined
  try {
    const p = JSON.parse(text) as RemotePayload
    return p.host && Array.isArray(p.items) ? p : undefined
  } catch { return undefined }
}

export type DropKind = 'move' | 'copy' | 'upload' | 'transfer' | 'duplicate'
export interface DropTarget { host: Host; directory: PathRef; descriptor: ProtocolDescriptor; capabilities: Capabilities }
export interface DropSource {
  types: readonly string[]
  /** Known while dragging inside one window, and on drop. */
  payload?: RemotePayload
  /** Ctrl, or Option on macOS. */
  copy: boolean
}

/** Folder that receives a drop on `row`: the folder itself, or the one that contains the file. */
export function dropDirectory(row: RemoteItem | undefined, workdir: PathRef, descriptor?: ProtocolDescriptor): PathRef {
  if (!row) return workdir
  if (isNavigable(row)) return directoryRef(row)
  const parent = dirname(row.path)
  return parent === workdir.path ? workdir : folderAt(parent, descriptor)
}

export function dropKind(source: DropSource, target: DropTarget): DropKind | undefined {
  const { capabilities: can, directory } = target
  const allowed = filesAllowed(directory, target.descriptor)
  if (!source.types.includes(ITEMS_TYPE)) return source.types.includes('Files') && can.write && allowed ? 'upload' : undefined
  if (!allowed) return undefined
  if (!source.types.includes(serverType(target.host))) return can.write ? 'transfer' : undefined
  const items = source.payload?.items
  if (items?.some(i => i.type === 'volume' || i.path === directory.path || isDescendant(directory.path, i.path))) return undefined
  const here = !!items?.length && items.every(i => dirname(i.path) === directory.path)
  if (source.copy) return can.copy ? here ? 'duplicate' : 'copy' : can.write && !here ? 'transfer' : undefined
  return can.move && !here ? 'move' : undefined
}
export const dropEffect = (kind: DropKind | undefined): 'move' | 'copy' | 'none' => !kind ? 'none' : kind === 'move' ? 'move' : 'copy'
