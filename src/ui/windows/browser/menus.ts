import type { ArchiveFormat, Host } from '../../../core/contracts/index.ts'
import { command, MENUS } from '../../../shared/commands.ts'
import type { CommandSpec } from '../../../shared/commands.ts'
import { t } from '../../../shared/i18n.ts'
import type { MenuBarProps, MenuItem } from '../../kit/index.ts'
import { ENCODINGS } from '../bookmark/draft.ts'
import { shortcutText } from './accelerators.ts'
import { descriptorOf, groupByLabel } from './bookmark-list.ts'
import { COLUMNS } from './columns.ts'
import { isChecked, isEnabled, isVisible } from './command-state.ts'
import type { CommandContext } from './command-state.ts'
import type { Controller } from './controller.ts'
import { protocolIcon } from '../shared/protocols.ts'
import type { WindowEntry } from './windows.ts'

export interface MenuSource { controller: Controller; windows: () => WindowEntry[] }
const none = (): MenuItem[] => [{ label: t('(None)'), disabled: true }]
const literal = (text: string) => text.replace(/&/g, '&&')
const ARCHIVES: Record<ArchiveFormat, string> = { tar: 'TAR (.tar)', 'tar.gz': 'TAR GZip (.tar.gz)', 'tar.bz2': 'TAR BZip2 (.tar.bz2)', zip: 'ZIP (.zip)' }

function hostItems(controller: Controller, hosts: Host[]): MenuItem[] {
  const { descriptors } = controller.bookmarks.store.get()
  return hosts.map(h => ({ label: literal(controller.bookmarks.title(h)), icon: protocolIcon(descriptorOf(h, descriptors) ?? { id: h.protocol }), onClick: () => { void controller.connect(h) } }))
}
function urlItems({ operations, session, run }: Controller, id: string): () => Promise<MenuItem[]> {
  return async () => {
    // The menu shows an empty list when the server cannot provide addresses; running the command reports why.
    const urls = await operations.urls(session.selected()).catch(() => [])
    return urls.length ? urls.map(u => ({ label: literal(t(u.label)), onClick: () => { void run(id, u.kind) } })) : none()
  }
}

/** Contents of a generated submenu. */
function dynamicItems(spec: CommandSpec, { controller, windows }: MenuSource): MenuItem['submenu'] {
  const { run, bookmarks, session, prefs } = controller
  const lists = bookmarks.store.get()
  const choose = (args: string) => () => { void run(spec.id, args) }
  switch (spec.dynamic) {
    case 'bookmarks': {
      const { labels, rest } = groupByLabel(lists.bookmarks)
      return lists.bookmarks.length ? [...labels.map(l => ({ label: literal(l.label), icon: 'folder', submenu: hostItems(controller, l.hosts) })), ...hostItems(controller, rest)] : none()
    }
    case 'history': case 'bonjour': {
      const items = hostItems(controller, lists[spec.dynamic])
      return [{ label: spec.dynamic === 'history' ? t('&Show History') : t('&Show Bonjour'), onClick: () => { void run(spec.id) } }, { separator: true }, ...(items.length ? items : none())]
    }
    case 'editors': return async () => {
      const [item] = session.selected()
      const editors = item ? await controller.session.call('editor.list', item.name).catch(() => []) : []
      return editors.length ? editors.map((e, i) => ({ label: literal(e.name), default: i === 0, onClick: choose(e.id) })) : [{ label: t('No external editor available'), disabled: true }]
    }
    case 'openUrls': case 'copyUrls': return urlItems(controller, spec.id)
    case 'archives': return (session.store.get().connection?.capabilities.archive ?? []).map(f => ({ label: ARCHIVES[f], onClick: choose(f) }))
    case 'columns': {
      const visible = prefs.get('browser.columns').split(',')
      return COLUMNS.map(c => ({ label: t(c.label), checked: c.id === 'name' || visible.includes(c.id), disabled: c.id === 'name', onClick: choose(c.id) }))
    }
    case 'encodings': {
      const now = (session.store.get().host?.encoding ?? prefs.get('ftp.encoding.default')).toLowerCase()
      return ENCODINGS.map(e => ({ label: e, radio: true, checked: e.toLowerCase() === now, onClick: choose(e) }))
    }
    case 'windows': return windows().map((w, i) => ({ label: `${i < 9 ? `&${i + 1} ` : ''}${literal(w.title)}`, checked: w.id === controller.id, onClick: choose(w.id) }))
    default: return undefined
  }
}
/** These lists stand in the menu itself instead of a submenu. */
const INLINE = new Set(['bookmark.list', 'window.list'])

export function commandItems(ids: readonly string[], source: MenuSource, context: CommandContext = source.controller.context()): MenuItem[] {
  const { controller } = source
  const mac = controller.info.platform === 'darwin'
  return ids.flatMap((id): MenuItem[] => {
    if (id === '-') return [{ separator: true }]
    if (!isVisible(id, context, controller.info.platform)) return []
    const spec = command(id)
    if (INLINE.has(id)) return dynamicItems(spec, source) as MenuItem[]
    const checked = isChecked(id, context)
    const enabled = isEnabled(id, context)
    const shortcut = shortcutText(spec, mac)
    return [{
      id, label: t(spec.label), disabled: !enabled, ...(spec.icon && checked === undefined && { icon: spec.icon }), ...(shortcut && { shortcut }), ...(checked !== undefined && { checked }),
      ...((id === 'view.list' || id === 'view.outline') && { radio: true }),
      ...(spec.dynamic && enabled ? { submenu: dynamicItems(spec, source)! } : { onClick: () => { void controller.run(id) } }),
    }]
  })
}

/** The menus are built when they are opened, so they always show the current state. */
export function menuBar(source: MenuSource): MenuBarProps['menus'] {
  return MENUS.map(m => ({ id: m.id, label: t(m.label), items: () => commandItems(m.items, source) }))
}

const FILE_MENU = [
  'go.inside', 'file.edit', 'file.editWith', 'file.openUrl', '-', 'file.download', 'file.downloadAs', 'file.downloadTo', 'file.upload', 'file.synchronize', '-',
  'edit.cut', 'edit.copy', 'edit.copyUrl', 'edit.paste', '-', 'file.newFolder', 'file.newVault', 'file.newFile', 'file.newSymlink', 'file.rename', 'file.duplicate', '-',
  'file.share', 'file.requestFiles', '-', 'file.delete', 'file.revert', 'file.restore', 'file.createArchive', 'file.expandArchive', '-', 'go.refresh', 'file.info',
]
const FOLDER_MENU = ['go.refresh', 'go.up', '-', 'edit.paste', 'edit.selectAll', '-', 'file.newFolder', 'file.newVault', 'file.newFile', 'file.upload', 'file.synchronize', '-', 'view.hidden', 'view.columns', 'view.encoding', '-', 'file.info']
const BOOKMARK_MENU = ['bookmark.new', 'bookmark.edit', 'bookmark.delete', 'bookmark.duplicate', '-', 'bookmark.import', 'bookmark.export', '-', 'bookmark.sortNickname', 'bookmark.sortHostname', 'bookmark.sortProtocol']
/** Context menus leave out what does not apply; except for these, which show what the server could do. */
const ALWAYS = new Set(['file.edit', 'file.download', 'file.rename', 'file.delete', 'edit.cut', 'edit.copy', 'edit.paste', 'file.upload', 'file.newFolder', 'file.newFile', 'file.info', 'go.refresh'])

export function fileMenu(source: MenuSource): MenuItem[] {
  const { controller } = source
  const context = controller.context()
  const items = context.selection
  const shown = (items.length ? FILE_MENU : FOLDER_MENU).filter(id => id === '-' || ALWAYS.has(id) || isEnabled(id, context))
  return [...commandItems(shown, source, context), ...vaultItems(controller)]
}
function vaultItems({ session, operations, attempt }: Controller): MenuItem[] {
  const [item, more] = session.selected()
  const state = more ? undefined : item?.attributes.custom?.vault
  if (!item || !state) return []
  return [{ separator: true }, state === 'locked'
    ? { label: t('Unlock &Vault'), icon: 'unlock', onClick: () => { void attempt(() => operations.unlockVault(item)) } }
    : { label: t('Lock &Vault'), icon: 'lock', onClick: () => { void attempt(() => operations.lockVault(item)) } }]
}

export function bookmarkMenu(source: MenuSource): MenuItem[] {
  const { controller } = source
  const context = controller.context()
  const [host, more] = context.bookmarks
  const connect: MenuItem[] = host && !more ? [{ label: t('Co&nnect'), icon: 'connect', default: true, onClick: () => { void controller.connect(host) } }, { separator: true }] : []
  return [...connect, ...commandItems(BOOKMARK_MENU, source, context)]
}
export const actionMenu = (source: MenuSource): MenuItem[] => source.controller.store.get().pane === 'files' ? fileMenu(source) : bookmarkMenu(source)
