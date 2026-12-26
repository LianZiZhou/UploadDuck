import type { Capabilities } from '../../../shared/api.ts'
import type { Host, PathRef, ProtocolDescriptor, RemoteItem } from '../../../core/contracts/index.ts'
import { isFolder } from '../../../core/util/paths.ts'
import { command } from '../../../shared/commands.ts'
import { isNavigable } from './items.ts'

export type Pane = 'files' | 'bookmarks' | 'history' | 'bonjour'
/** Everything that decides whether a command can be used right now. */
export interface CommandContext {
  /** Tells whether the files still belong to the open connection. */
  connectionId: number
  pane: Pane
  connected: boolean
  busy: boolean
  workdir?: PathRef
  /** Folder that receives new files. */
  target?: PathRef
  /** Unlocked vault that contains `workdir`. */
  vault?: PathRef
  /** `workdir`, when it is a vault that was not unlocked. */
  lockedVault?: PathRef
  /** Support for Cryptomator is switched on. */
  vaults: boolean
  descriptor?: ProtocolDescriptor
  capabilities?: Capabilities
  /** Selected files; empty while bookmarks are shown. */
  selection: RemoteItem[]
  /** Selected bookmarks; empty while files are shown. */
  bookmarks: Host[]
  /** The open connection belongs to a saved bookmark. */
  bookmarkOpen: boolean
  canBack: boolean
  canForward: boolean
  view: 'list' | 'outline'
  showHidden: boolean
  logOpen: boolean
  toolbarVisible: boolean
  /** The focus is in a text field. */
  editing: boolean
  helpUrl: string
  issuesUrl: string
}

/** Act on the visible folder and are off while the bookmarks cover it. */
const NEEDS_FILES = new Set(['file.newFolder', 'file.newVault', 'file.newFile', 'file.upload', 'file.synchronize', 'file.print', 'edit.paste', 'view.columns', 'view.list', 'view.outline', 'view.hidden', 'view.encoding', 'go.refresh', 'go.back', 'go.forward', 'go.up'])
const ARCHIVE = /\.(tar|tgz|tbz2?|zip|(tar\.)?(gz|bz2))$/i

/** Buckets are listed at the root of object stores; plain files cannot live there. */
export function filesAllowed(directory: PathRef | undefined, descriptor: ProtocolDescriptor | undefined): boolean {
  return !!directory && !(descriptor?.volumesAtRoot && directory.path === '/')
}

export function isEnabled(id: string, c: CommandContext): boolean {
  const spec = command(id)
  if (c.editing && ['edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.selectAll'].includes(id)) return true
  if (c.pane !== 'files' && NEEDS_FILES.has(id)) return false
  // Without a selection it shows the current folder.
  if (id === 'file.info' && !c.selection.length) return c.connected && c.pane === 'files'
  if (id === 'file.lockVault' && !c.selection.length) return c.connected && c.pane === 'files' && c.vault !== undefined
  if (id === 'file.unlockVault' && !c.selection.length) return c.connected && c.pane === 'files' && c.vaults && c.lockedVault !== undefined
  for (const need of spec.needs ?? []) {
    if (need === 'connection' && !c.connected) return false
    if (need === 'selection' && !c.selection.length) return false
    if (need === 'single' && c.selection.length !== 1) return false
    if (need === 'file' && !c.selection.every(i => !isNavigable(i))) return false
    if (need === 'folder' && !c.selection.every(isFolder)) return false
    if (need === 'bookmark' && !c.bookmarks.length) return id === 'bookmark.edit' && c.pane === 'files' && c.connected && c.bookmarkOpen
  }
  if (spec.capability && !c.capabilities?.[spec.capability]) return false
  const volumes = c.selection.some(i => i.type === 'volume')
  const old = c.selection.some(i => i.attributes.previousVersion || i.attributes.deleteMarker)
  switch (id) {
    case 'file.newFile': return filesAllowed(c.target, c.descriptor)
    case 'file.newVault': return c.vaults
    case 'file.upload': return filesAllowed(c.target, c.descriptor)
    case 'file.newSymlink': case 'file.duplicate': return !volumes && !old
    case 'file.rename': return !old
    case 'file.unlockVault': return c.selection[0]?.attributes.custom?.vault === 'locked'
    case 'file.lockVault': return c.selection[0]?.attributes.custom?.vault === 'unlocked'
    case 'file.edit': case 'file.editWith': return !c.selection.some(i => i.attributes.deleteMarker)
    case 'file.revert': return c.selection.length > 0 && c.selection.every(i => i.attributes.previousVersion && !i.attributes.deleteMarker)
    case 'file.restore': return c.selection.every(i => i.type === 'file')
    case 'file.createArchive': return !!c.capabilities?.archive.length
    case 'file.expandArchive': return !!c.capabilities?.archive.length && c.selection.every(i => ARCHIVE.test(i.name))
    case 'file.synchronize': return c.selection.length <= 1 && c.selection.every(isFolder)
    case 'edit.undo': case 'edit.redo': return false
    case 'edit.cut': return c.connected && !!c.capabilities?.move && c.selection.length > 0 && !volumes && !old
    case 'edit.copy': return c.connected && c.selection.length > 0 && !volumes && !old
    // Local files on the clipboard are only known after asking the system.
    case 'edit.paste': return c.connected && !!c.capabilities?.write && filesAllowed(c.target, c.descriptor)
    case 'edit.selectAll': return c.pane !== 'files' || c.connected
    case 'view.encoding': return !!c.descriptor?.encodingConfigurable
    case 'go.back': return c.canBack
    case 'go.forward': return c.canForward
    case 'go.up': return !!c.workdir && c.workdir.path !== '/'
    case 'go.inside': return c.selection.every(isNavigable)
    case 'go.stop': return c.busy
    case 'go.terminal': return !!c.descriptor?.schemes.some(s => s === 'sftp' || s === 'ssh')
    case 'bookmark.edit': return c.bookmarks.length === 1 && c.pane === 'bookmarks'
    case 'bookmark.delete': return c.pane !== 'bonjour'
    // The engine only knows the files of bookmarks.
    case 'bookmark.export': return c.pane === 'bookmarks'
    case 'help.help': return !!c.helpUrl
    default: return true
  }
}

/** Entries without any use in this build are left out of the menus instead of being greyed. */
export function isVisible(id: string, c: Pick<CommandContext, 'issuesUrl' | 'helpUrl'>, platform: 'win32' | 'darwin' | 'linux'): boolean {
  const only = command(id).platform
  if (only && !only.includes(platform)) return false
  return id === 'help.report' ? !!c.issuesUrl : id === 'help.help' ? !!c.helpUrl : true
}

export function isChecked(id: string, c: CommandContext): boolean | undefined {
  switch (id) {
    case 'view.toggleToolbar': return c.toolbarVisible
    case 'view.list': return c.view === 'list'
    case 'view.outline': return c.view === 'outline'
    case 'view.hidden': return c.showHidden
    case 'view.logDrawer': return c.logOpen
    case 'bookmark.toggle': return c.pane !== 'files'
    default: return undefined
  }
}
