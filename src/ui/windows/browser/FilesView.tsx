import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { DragEvent, KeyboardEvent } from 'react'
import { t } from '../../../shared/i18n.ts'
import { fileName, ListView, showContextMenu } from '../../kit/index.ts'
import type { Column } from '../../kit/index.ts'
import { columnById, parseColumns, serializeWidths } from './columns.ts'
import { useController, usePrefs, useSession } from './context.ts'
import { draggedHere, droppedFiles, droppedText, hasUrl, startDrag, wantsCopy } from './drag.ts'
import { dropDirectory, dropEffect, dropKind, readPayload, serverKey } from './drop.ts'
import type { DropKind } from './drop.ts'
import { displayName, iconOf, isNavigable } from './items.ts'
import { handleKey } from './keys.ts'
import { commandItems, fileMenu } from './menus.ts'
import type { MenuSource } from './menus.ts'
import type { Row } from './rows.ts'
import type { SessionState } from './session.ts'
import { droppedUrls } from './bookmarks.ts'

function emptyText({ status, workdir, listings, search, filter }: SessionState): string {
  if (status === 'connecting') return t('Connecting...')
  if (!workdir) return t('Not connected.')
  if (search) return search.running ? t('Searching...') : t('No files were found.')
  if (listings.get(workdir.path)?.loading) return t('Loading...')
  return filter ? t('No files match the filter. Press Enter to search the subfolders.') : t('This folder is empty.')
}

export function FilesView({ source }: { source: MenuSource }) {
  const controller = useController()
  const { session, operations, clipboard, info, attempt } = controller
  const state = useSession()
  const prefs = usePrefs()
  const board = useSyncExternalStore(clipboard.subscribe, clipboard.read)
  const { connection, workdir, search, view, host } = state
  const cut = useMemo(() => new Set(board?.cut && host && serverKey(board.host) === serverKey(host) ? board.items.map(i => i.path) : []), [board, host])
  const icon = useCallback((r: Row) => iconOf(r.item, { expanded: r.expanded, cut: cut.has(r.item.path) }), [cut])
  const widths = prefs['browser.columns.widths']
  const columns = useMemo(() => parseColumns(prefs['browser.columns'] ?? '', widths).map(({ id, width }): Column<Row> => {
    const spec = columnById(id)!
    return {
      id, width, label: t(spec.label), sortable: true, minWidth: 30, ...(spec.align && { align: spec.align }), editText: r => r.item.name,
      render: id !== 'name' ? r => spec.text(r.item) : r => <>{fileName(r.label ?? displayName(r.item))}{r.loading && <span className="ub-muted"> {t('(loading...)')}</span>}</>,
    }
  }), [prefs['browser.columns'], widths])

  const target = (row: Row | undefined) => connection && workdir && { host: connection.host, descriptor: connection.descriptor, capabilities: connection.capabilities, directory: dropDirectory(row?.item, workdir, session.folder) }
  const kindAt = (row: Row | undefined, e: DragEvent, payload = draggedHere()): DropKind | undefined => {
    const to = target(row)
    return to && dropKind({ types: [...e.dataTransfer.types], copy: wantsCopy(e, info.platform), ...(payload && { payload }) }, to)
  }
  const onDrop = (row: Row | undefined, e: DragEvent) => {
    const payload = readPayload(e.dataTransfer)
    const kind = kindAt(row, e, payload)
    const to = target(row)
    const files = droppedFiles(e)
    const [url] = droppedUrls(droppedText(e))
    void attempt(async () => {
      if (kind === 'upload') await operations.upload(files, to!.directory)
      else if (kind && payload) await operations.drop(kind, payload, to!.directory)
      else if (!payload && !files.length && url) await controller.quickConnect(url)
    })
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey
    if (plain && e.key === 'Enter' && !e.shiftKey && controller.prefs.bool('browser.enterkey.rename') && session.selected().length === 1) {
      e.preventDefault()
      void controller.run('file.rename')
    } else if (plain && e.key === ' ' && !e.shiftKey && !e.repeat && info.platform === 'darwin') {
      e.preventDefault()
      void controller.quickLook()
    } else if (plain && e.key === 'Delete' && e.shiftKey) {
      e.preventDefault()
      void attempt(() => operations.remove(session.selected(), true))
    } else handleKey({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, defaultPrevented: e.defaultPrevented, preventDefault: () => e.preventDefault() }, controller, false)
  }
  const size = Number(prefs['browser.font.size']) || 11
  return (
    <ListView<Row>
      className="ub-list" style={{ fontSize: size }} rowHeight={Math.max(17, size + 6)} autoFocus multiple
      rows={session.rows()} rowKey={r => r.key} columns={columns} emptyText={emptyText(state)}
      icon={icon}
      tree={view === 'outline' ? { level: r => r.level, expandable: r => r.expandable, expanded: r => r.expanded, onToggle: (r, on) => { void session.toggle(r.item, on) } } : undefined}
      selection={state.selection} onSelectionChange={session.select}
      sort={state.sort} onSortChange={session.setSort}
      onColumnsChange={layout => { controller.prefs.set('browser.columns.widths', serializeWidths(layout, widths)); controller.prefs.set('browser.columns', layout.map(c => c.id).join(',')) }}
      onHeaderContextMenu={e => { const [item] = commandItems(['view.columns'], source); if (Array.isArray(item?.submenu)) void showContextMenu(e, item.submenu) }}
      onActivate={r => { void controller.open(r.item) }}
      onContextMenu={e => { void showContextMenu(e, fileMenu(source)) }}
      onKeyDown={onKeyDown}
      editing={state.editing}
      onEditEnd={(r, text) => { session.edit(undefined); if (text !== undefined) void attempt(() => operations.rename(r.item, text)) }}
      onDragStart={(rows, e) => startDrag(e, controller, rows.map(r => r.item))}
      onDragOver={(r, e) => hasUrl([...e.dataTransfer.types]) && !draggedHere() ? 'copy' : dropEffect(kindAt(r, e))}
      onDrop={onDrop}
      springLoadDelay={!search && view === 'outline' && prefs['browser.springload'] === 'true' ? 1000 * (Number(prefs['browser.springload.delay.seconds']) || 1) : 0}
      rowClassName={r => r.item.attributes.previousVersion || r.item.attributes.deleteMarker ? 'ub-old' : isNavigable(r.item) ? 'ub-folder' : undefined}
    />
  )
}
