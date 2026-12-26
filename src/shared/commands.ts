import type { Capabilities } from './api.ts'

/** Every user command. The UI menu bar, toolbar, context menus, accelerators and the native macOS menu are built from this. */
export interface CommandSpec {
  id: string
  /** Source text for `t()`. `&` marks the mnemonic, `...` a dialog. */
  label: string
  /** Electron accelerator syntax. `CmdOrCtrl` is Ctrl on Windows/Linux and Cmd on macOS. */
  key?: string
  macKey?: string
  /** Icon name of the kit icon set. */
  icon?: string
  needs?: ('connection' | 'selection' | 'single' | 'file' | 'folder' | 'bookmark')[]
  capability?: { [K in keyof Capabilities]: Capabilities[K] extends boolean ? K : never }[keyof Capabilities]
  /** Submenu generated at runtime: bookmarks, history, bonjour, editors, urls, archive formats, columns, encodings, windows. */
  dynamic?: 'bookmarks' | 'history' | 'bonjour' | 'editors' | 'openUrls' | 'copyUrls' | 'archives' | 'columns' | 'encodings' | 'windows'
  check?: boolean
  platform?: ('win32' | 'darwin' | 'linux')[]
}
export type MenuEntry = string | '-'
export interface MenuSpec { id: string; label: string; items: MenuEntry[] }

const c = (id: string, label: string, rest: Omit<CommandSpec, 'id' | 'label'> = {}): CommandSpec => ({ id, label, ...rest })
const CONN: CommandSpec['needs'] = ['connection']
const SEL: CommandSpec['needs'] = ['connection', 'selection']
const ONE: CommandSpec['needs'] = ['connection', 'single']

export const COMMANDS: CommandSpec[] = [
  c('file.newBrowser', '&New Browser', { key: 'CmdOrCtrl+N', icon: 'window-new' }),
  c('file.openConnection', '&Open Connection...', { key: 'CmdOrCtrl+O', icon: 'connect' }),
  c('file.newDownload', 'New Do&wnload...', { key: 'Alt+Down', icon: 'download' }),
  c('file.newFolder', 'New &Folder...', { key: 'CmdOrCtrl+Shift+N', icon: 'folder-new', needs: CONN, capability: 'mkdir' }),
  c('file.newVault', 'New Encrypted &Vault...', { icon: 'vault', needs: CONN, capability: 'mkdir' }),
  c('file.unlockVault', 'Unloc&k Vault...', { icon: 'unlock', needs: ['connection', 'single', 'folder'] }),
  c('file.lockVault', 'Loc&k Vault', { icon: 'lock', needs: ['connection', 'single', 'folder'] }),
  c('file.newFile', 'New F&ile...', { key: 'CmdOrCtrl+Shift+F', macKey: 'Cmd+Shift+F', icon: 'file-new', needs: CONN, capability: 'touch' }),
  c('file.newSymlink', 'New Symbolic &Link...', { icon: 'symlink', needs: ONE, capability: 'symlink' }),
  c('file.rename', '&Rename...', { key: 'F2', needs: ONE, capability: 'move' }),
  c('file.duplicate', 'D&uplicate...', { key: 'CmdOrCtrl+D', needs: ONE, capability: 'copy' }),
  c('file.openUrl', 'Open &URL', { icon: 'globe', needs: SEL, dynamic: 'openUrls' }),
  c('file.edit', '&Edit', { key: 'CmdOrCtrl+K', icon: 'edit', needs: ['connection', 'selection', 'file'] }),
  c('file.editWith', 'Edit Wit&h', { needs: ['connection', 'selection', 'file'], dynamic: 'editors' }),
  c('file.info', '&Info', { key: 'Alt+Return', macKey: 'Cmd+I', icon: 'info', needs: SEL }),
  c('file.download', '&Download', { key: 'Alt+Shift+Down', icon: 'download', needs: SEL }),
  c('file.downloadAs', 'Download &As...', { needs: ONE }),
  c('file.downloadTo', 'Download &To...', { needs: SEL }),
  c('file.upload', 'U&pload...', { key: 'Alt+Up', icon: 'upload', needs: CONN, capability: 'write' }),
  c('file.synchronize', '&Synchronize...', { icon: 'sync', needs: CONN }),
  c('file.share', 'S&hare...', { icon: 'share', needs: ONE, capability: 'shareDownload' }),
  c('file.requestFiles', 'Re&quest Files...', { needs: ['connection', 'single', 'folder'], capability: 'shareUpload' }),
  c('file.delete', 'Dele&te', { key: 'Delete', macKey: 'Cmd+Backspace', icon: 'delete', needs: SEL, capability: 'delete' }),
  c('file.revert', 'Re&vert', { needs: SEL, capability: 'revert' }),
  c('file.restore', 'Rest&ore', { needs: SEL, capability: 'restore' }),
  c('file.createArchive', '&Create Archive', { icon: 'archive', needs: SEL, dynamic: 'archives' }),
  c('file.expandArchive', 'E&xpand Archive', { needs: ['connection', 'selection', 'file'] }),
  c('file.print', '&Print...', { key: 'CmdOrCtrl+P', icon: 'print', needs: CONN }),
  c('file.close', '&Close', { key: 'CmdOrCtrl+W' }),
  c('app.quit', 'E&xit', { key: 'CmdOrCtrl+Q' }),
  c('edit.undo', '&Undo', { key: 'CmdOrCtrl+Z' }),
  c('edit.redo', '&Redo', { key: 'CmdOrCtrl+Y', macKey: 'Cmd+Shift+Z' }),
  c('edit.cut', 'Cu&t', { key: 'CmdOrCtrl+X' }),
  c('edit.copy', '&Copy', { key: 'CmdOrCtrl+C' }),
  c('edit.copyUrl', 'Copy U&RL', { needs: SEL, dynamic: 'copyUrls' }),
  c('edit.paste', '&Paste', { key: 'CmdOrCtrl+V' }),
  c('edit.selectAll', 'Select &All', { key: 'CmdOrCtrl+A' }),
  c('edit.find', '&Find', { key: 'CmdOrCtrl+F', icon: 'search' }),
  c('edit.preferences', 'Pr&eferences...', { key: 'CmdOrCtrl+,', icon: 'preferences' }),
  c('view.toggleToolbar', '&Toolbar', { check: true }),
  c('view.customizeToolbar', '&Customize Toolbar...'),
  c('view.columns', 'C&olumn', { dynamic: 'columns' }),
  c('view.list', 'as &List', { key: 'CmdOrCtrl+1', check: true }),
  c('view.outline', 'as O&utline', { key: 'CmdOrCtrl+2', check: true }),
  c('view.hidden', 'Show &Hidden Files', { key: 'CmdOrCtrl+Shift+R', check: true }),
  c('view.encoding', 'Text &Encoding', { needs: CONN, dynamic: 'encodings' }),
  c('view.logDrawer', 'Toggle Lo&g Drawer', { key: 'CmdOrCtrl+L', check: true, icon: 'log' }),
  c('go.refresh', '&Refresh', { key: 'CmdOrCtrl+R', icon: 'refresh', needs: CONN }),
  c('go.folder', '&Go to Folder...', { key: 'CmdOrCtrl+G', needs: CONN }),
  c('go.back', '&Back', { key: 'CmdOrCtrl+Left', icon: 'back', needs: CONN }),
  c('go.forward', '&Forward', { key: 'CmdOrCtrl+Right', icon: 'forward', needs: CONN }),
  c('go.up', 'Enclosing Fol&der', { key: 'CmdOrCtrl+Up', icon: 'up', needs: CONN }),
  c('go.inside', '&Inside', { key: 'CmdOrCtrl+Down', needs: ['connection', 'single'] }),
  c('go.quickConnect', '&Quick Connect', { key: 'CmdOrCtrl+Shift+U' }),
  c('go.search', '&Search...', { key: 'CmdOrCtrl+Shift+S', icon: 'search', needs: CONN }),
  c('go.sendCommand', 'Send &Command...', { icon: 'command', needs: CONN, capability: 'command' }),
  c('go.terminal', 'Open in &Terminal', { icon: 'terminal', needs: CONN }),
  c('go.stop', 'St&op', { key: 'Escape', macKey: 'Cmd+.', icon: 'stop' }),
  c('go.disconnect', 'Dis&connect', { key: 'CmdOrCtrl+Y', macKey: 'Cmd+Y', icon: 'disconnect', needs: CONN }),
  c('bookmark.toggle', '&Toggle Bookmarks', { key: 'CmdOrCtrl+B', icon: 'bookmarks', check: true }),
  c('bookmark.new', '&New Bookmark', { key: 'CmdOrCtrl+Shift+B', icon: 'bookmark-new' }),
  c('bookmark.edit', '&Edit Bookmark', { key: 'CmdOrCtrl+E', icon: 'bookmark-edit', needs: ['bookmark'] }),
  c('bookmark.delete', '&Delete Bookmark', { icon: 'bookmark-delete', needs: ['bookmark'] }),
  c('bookmark.duplicate', 'D&uplicate Bookmark', { needs: ['bookmark'] }),
  c('bookmark.import', '&Import...'),
  c('bookmark.export', 'E&xport...', { needs: ['bookmark'] }),
  c('bookmark.sortNickname', 'Sort by &Nickname'),
  c('bookmark.sortHostname', 'Sort by &Hostname'),
  c('bookmark.sortProtocol', 'Sort by &Protocol'),
  c('bookmark.history', 'Hi&story', { icon: 'history', dynamic: 'history' }),
  c('bookmark.bonjour', '&Bonjour', { icon: 'bonjour', dynamic: 'bonjour' }),
  c('bookmark.list', 'Bookmarks', { dynamic: 'bookmarks' }),
  c('window.minimize', 'Mi&nimize', { key: 'CmdOrCtrl+M' }),
  c('window.transfers', '&Transfers', { key: 'CmdOrCtrl+T', icon: 'transfers' }),
  c('window.activity', '&Activity', { key: 'CmdOrCtrl+0', icon: 'activity' }),
  c('window.list', 'Windows', { dynamic: 'windows' }),
  c('help.help', '&Help', { key: 'F1', icon: 'help' }),
  c('help.log', 'Show &Log File'),
  c('help.report', 'Report an &Issue...'),
  c('help.updates', 'Check for &Update...'),
  c('help.licenses', '&Acknowledgements'),
  c('help.about', 'A&bout UploadDuck'),
]

export const MENUS: MenuSpec[] = [
  { id: 'file', label: '&File', items: ['file.newBrowser', 'file.openConnection', 'file.newDownload', '-', 'file.newFolder', 'file.newVault', 'file.newFile', 'file.newSymlink', 'file.rename', 'file.duplicate', '-', 'file.unlockVault', 'file.lockVault', '-', 'file.openUrl', 'file.edit', 'file.editWith', 'file.info', '-', 'file.download', 'file.downloadAs', 'file.downloadTo', 'file.upload', 'file.synchronize', '-', 'file.share', 'file.requestFiles', '-', 'file.delete', 'file.revert', 'file.restore', 'file.createArchive', 'file.expandArchive', '-', 'file.print', 'file.close', 'app.quit'] },
  { id: 'edit', label: '&Edit', items: ['edit.undo', 'edit.redo', '-', 'edit.cut', 'edit.copy', 'edit.copyUrl', 'edit.paste', 'edit.selectAll', '-', 'edit.find', '-', 'edit.preferences'] },
  { id: 'view', label: '&View', items: ['view.toggleToolbar', 'view.customizeToolbar', 'view.columns', '-', 'view.list', 'view.outline', '-', 'view.hidden', 'view.encoding', '-', 'view.logDrawer'] },
  { id: 'go', label: '&Go', items: ['go.refresh', 'go.folder', '-', 'go.back', 'go.forward', 'go.up', 'go.inside', '-', 'go.quickConnect', 'go.search', 'go.sendCommand', 'go.terminal', '-', 'go.stop', 'go.disconnect'] },
  { id: 'bookmark', label: '&Bookmark', items: ['bookmark.toggle', '-', 'bookmark.new', 'bookmark.edit', 'bookmark.delete', 'bookmark.duplicate', '-', 'bookmark.import', 'bookmark.export', '-', 'bookmark.sortNickname', 'bookmark.sortHostname', 'bookmark.sortProtocol', '-', 'bookmark.history', 'bookmark.bonjour', '-', 'bookmark.list'] },
  { id: 'window', label: '&Window', items: ['window.minimize', '-', 'window.transfers', 'window.activity', '-', 'window.list'] },
  { id: 'help', label: '&Help', items: ['help.help', 'help.log', 'help.report', '-', 'help.updates', 'help.licenses', '-', 'help.about'] },
]

const byId = new Map(COMMANDS.map(x => [x.id, x]))
export function command(id: string): CommandSpec { const x = byId.get(id); if (!x) throw new Error(`Unknown command ${id}`); return x }
