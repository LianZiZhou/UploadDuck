import type { DragEvent } from 'react'
import type { Host } from '../../../core/contracts/index.ts'
import { command } from '../../../shared/commands.ts'
import { t } from '../../../shared/i18n.ts'
import { Icon, ListView, showContextMenu, Toolbar } from '../../kit/index.ts'
import { protocolIcon } from '../shared/protocols.ts'
import { formatDate } from '../shared/format.ts'
import { bookmarkSize, descriptorOf, filterHosts, hostAddress, reorder, ROW_HEIGHT } from './bookmark-list.ts'
import type { BookmarkSize } from './bookmark-list.ts'
import type { Pane } from './command-state.ts'
import { useBookmarks, useController, usePrefs, useSession, useWindowState } from './context.ts'
import { droppedFiles, droppedText, hasUrl, hintOutside } from './drag.ts'
import { ITEMS_TYPE, readPayload } from './drop.ts'
import { useFavicons } from './favicons.ts'
import { handleKey } from './keys.ts'
import { bookmarkMenu } from './menus.ts'
import type { MenuSource } from './menus.ts'
import { toolbarLabel } from './toolbar-config.ts'

const EMPTY: Record<Exclude<Pane, 'files'>, string> = { bookmarks: 'There are no bookmarks yet.', history: 'There are no recently used servers.', bonjour: 'No servers were found in the local network.' }
const SIZES: [BookmarkSize, string][] = [[16, '&Small Icons'], [32, '&Medium Icons'], [64, '&Large Icons']]

export function BookmarksView({ pane, source }: { pane: Exclude<Pane, 'files'>; source: MenuSource }) {
  const controller = useController()
  const { bookmarks, attempt, operations } = controller
  const state = useBookmarks()
  const { bookmarkFilter } = useWindowState()
  const { host: open, status } = useSession()
  const prefs = usePrefs()
  const size = bookmarkSize(prefs['bookmark.icon.size'] ?? '')
  const all = state[pane]
  const rows = filterHosts(all, bookmarkFilter, state.descriptors)
  const context = controller.context()
  const own = pane === 'bookmarks'
  const favicons = useFavicons(window.duck.engine, own ? all : [], prefs['bookmark.favicon.download'] === 'true')

  const cell = (h: Host) => {
    const connected = status === 'connected' && open?.uuid === h.uuid
    const name = protocolIcon(descriptorOf(h, state.descriptors) ?? { id: h.protocol })
    const favicon = favicons.get(h.uuid)
    // The small list has no text that tells which server is connected, only the badge.
    const icon = favicon && !(connected && size === 16)
      ? <span className="ub-favicon" style={{ width: size }}><img src={favicon} width={size === 16 ? 16 : 32} height={size === 16 ? 16 : 32} alt="" draggable={false} /></span>
      : <Icon name={name} size={size} {...(connected && { badge: 'connected' })} />
    const address = hostAddress(h, state.descriptors)
    const details = [h.anonymous ? t('Anonymous') : h.username, h.comment?.split('\n')[0]].filter(Boolean).join(' \u2013 ')
    if (size === 16) return <span className="ub-host ub-small">{icon}<b>{bookmarks.title(h)}</b><span className="ub-address">{address}</span></span>
    return (
      <span className="ub-host">
        {icon}
        <span className="ub-lines">
          <b>{bookmarks.title(h)}{connected && <span className="ub-connected"> {t('(connected)')}</span>}</b>
          <span className="ub-address">{address}</span>
          {size === 64 && <span>{details || '\u00a0'}</span>}
          {size === 64 && <span className="ub-muted">{h.lastAccessed ? t('Last used: {0}', formatDate(h.lastAccessed)) : '\u00a0'}</span>}
        </span>
      </span>
    )
  }
  const effect = (h: Host | undefined, e: DragEvent) => {
    const types = [...e.dataTransfer.types]
    if (types.includes(ITEMS_TYPE)) return h ? 'copy' as const : 'none' as const
    return (types.includes('Files') && (own || h)) || (own && hasUrl(types)) ? 'copy' as const : 'none' as const
  }
  const onDrop = (h: Host | undefined, e: DragEvent) => {
    const payload = readPayload(e.dataTransfer), files = droppedFiles(e), text = droppedText(e)
    void attempt(async () => {
      if (payload) { if (h) await operations.copyTo(h, payload) } else await bookmarks.drop(files, text, h)
    })
  }
  const button = (id: string) => ({ id, icon: command(id).icon ?? 'app', label: toolbarLabel(id), disabled: !(id === 'bookmark.new' || (context.bookmarks.length > 0 && (id === 'bookmark.delete' ? pane !== 'bonjour' : own && context.bookmarks.length === 1))), onClick: () => { void controller.run(id) } })
  const sizes = SIZES.map(([value, label]) => ({ label: t(label), radio: true, checked: value === size, onClick: () => controller.prefs.set('bookmark.icon.size', String(value)) }))
  return (
    <div className="ub-bookmarks">
      <ListView<Host>
        key={pane} className="ub-list" headerHidden autoFocus multiple rowHeight={ROW_HEIGHT[size]}
        rows={rows} rowKey={h => h.uuid} columns={[{ id: 'host', label: t('Bookmarks'), width: 400, render: cell, editText: h => bookmarks.title(h) }]}
        selection={state.selection} onSelectionChange={bookmarks.select} emptyText={bookmarkFilter ? t('No bookmarks match the filter.') : t(EMPTY[pane])}
        onActivate={h => { void controller.connect(h) }}
        onContextMenu={e => { void showContextMenu(e, [...bookmarkMenu(source), { separator: true }, { label: t('&View'), submenu: sizes }]) }}
        onKeyDown={e => {
          if (e.key === 'Delete' && !e.ctrlKey && !e.altKey) { e.preventDefault(); void controller.run('bookmark.delete') }
          else handleKey({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, defaultPrevented: e.defaultPrevented, preventDefault: () => e.preventDefault() }, controller, false)
        }}
        onDragStart={(hosts, e) => {
          // The engine writes files of bookmarks only.
          if (e.altKey && own) { e.preventDefault(); void attempt(() => bookmarks.dragOut(hosts)); return }
          e.dataTransfer.setData('text/plain', hosts.map(h => hostAddress(h, state.descriptors)).join('\n'))
          if (own) hintOutside(controller, t('Hold down Alt while dragging to copy bookmarks to a folder.'))
        }}
        onDragOver={effect} onDrop={onDrop}
        reorderable={own && !bookmarkFilter ? { onReorder: (keys, before) => { void attempt(() => bookmarks.reorder(reorder(all.map(h => h.uuid), keys, before))) } } : undefined}
      />
      <div className="ub-bookmark-bar">
        <Toolbar items={[button('bookmark.new'), button('bookmark.edit'), button('bookmark.delete')]} />
        <span />
        <Toolbar items={[{ id: 'size', icon: 'list-view', label: t('View'), menu: sizes }]} />
      </div>
    </div>
  )
}
