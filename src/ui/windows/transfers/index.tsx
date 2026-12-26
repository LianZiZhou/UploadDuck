import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { TransferSnapshot } from '../../../core/contracts/index.ts'
import type { WindowParams } from '../../../shared/api.ts'
import { refOf } from '../../../core/util/paths.ts'
import { t, tn } from '../../../shared/i18n.ts'
import { ComboBox, DialogHost, ListView, MenuBar, SpinBox, Splitter, StatusBar, TextBox, Toolbar, WindowFrame, showContextMenu, showMessageBox } from '../../kit/index.ts'
import type { Column, MenuItem, ToolbarItem } from '../../kit/index.ts'
import { useLoadedPrefs } from '../preferences/store.ts'
import { ITEMS_TYPE, readPayload } from '../browser/drop.ts'
import { showError } from '../shared/errors.ts'
import { formatNumber, formatSpeed } from '../shared/format.ts'
import { usePrompts } from '../shared/prompts.tsx'
import { UNLIMITED, bandwidthItems, parseBandwidths } from './bandwidth.ts'
import { Details } from './Details.tsx'
import { isTyping, keyLabel, matchesKey } from './keys.ts'
import { TransferLog } from './Log.tsx'
import { canOpen, canShow, filterTransfers, isActive, localPath, statusText, summary } from './model.ts'
import type { TransferFilter } from './model.ts'
import { TransferRow } from './Row.tsx'
import { createTransferStore } from './store.ts'
import './transfers.css'

interface Action { id: string; label: string; short?: string; icon?: string; key?: string; enabled: boolean; checked?: boolean; run: () => unknown }

const COLUMNS: Column<TransferSnapshot>[] = [{ id: 'transfer', label: '', width: 320, render: x => <TransferRow transfer={x} /> }]

function useTransfers(): TransferSnapshot[] {
  const [store] = useState(() => createTransferStore(window.duck.engine, 100, showError))
  useEffect(() => () => store.close(), [store])
  return useSyncExternalStore(store.subscribe, store.list)
}

async function withLocalFile(transfer: TransferSnapshot, method: 'shell.openPath' | 'shell.showItem') {
  const path = localPath(transfer)!
  if ((await window.duck.shell.call('fs.stat', path)).exists) return window.duck.shell.call(method, path)
  await showMessageBox({ caption: t('Transfers'), message: t('The file {0} does not exist any more.', path), icon: 'warning', buttons: [{ id: 'ok', label: t('OK'), default: true, cancel: true }] })
}

export function TransfersWindow(_: { id: string; params: WindowParams }) {
  const transfers = useTransfers()
  const prefs = useLoadedPrefs(showError)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<TransferFilter>('all')
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const [logOpen, setLogOpen] = useState(false)
  const [logSize, setLogSize] = useState(120)
  const [detailsOpen, setDetailsOpen] = useState(true)
  const search = useRef<HTMLDivElement>(null)
  usePrompts()
  useEffect(() => { void window.duck.shell.call('window.setTitle', t('Transfers')) }, [])

  const visible = useMemo(() => filterTransfers(transfers, filter, query), [transfers, filter, query])
  // Hidden rows keep their selection but are not acted upon.
  const selected = useMemo(() => visible.filter(x => selection.has(x.id)), [visible, selection])
  const idle = selected.filter(x => !isActive(x))
  const active = selected.filter(isActive)
  const one = selected.length === 1 ? selected[0] : undefined

  const engine = window.duck.engine
  const { shell } = window.duck
  const attempt = (run: () => unknown) => { void Promise.resolve().then(run).catch(showError) }
  const restart = (list: TransferSnapshot[], mode: 'resume' | 'reload') => Promise.all(list.map(x => engine.call('transfers.restart', x.id, mode)))
  const resumable = idle.filter(x => x.state !== 'complete')

  const actions: Record<string, Action> = Object.fromEntries(([
    { id: 'resume', label: t('Re&sume'), icon: 'resume', key: 'CmdOrCtrl+R', enabled: resumable.length > 0, run: () => restart(resumable, 'resume') },
    { id: 'reload', label: t('Re&load'), icon: 'reload', key: 'CmdOrCtrl+Shift+R', enabled: idle.length > 0, run: () => restart(idle, 'reload') },
    { id: 'stop', label: t('S&top'), icon: 'stop', key: 'CmdOrCtrl+.', enabled: active.length > 0, run: () => engine.call('transfers.stop', active.map(x => x.id)) },
    { id: 'remove', label: t('&Remove'), icon: 'remove', key: 'Delete', enabled: idle.length > 0, run: () => engine.call('transfers.remove', idle.map(x => x.id)) },
    { id: 'cleanup', label: t('&Clean Up'), icon: 'cleanup', key: 'CmdOrCtrl+Shift+Delete', enabled: transfers.some(x => x.state === 'complete'), run: () => engine.call('transfers.removeCompleted') },
    { id: 'open', label: t('&Open'), icon: 'open', enabled: !!one && canOpen(one), run: () => withLocalFile(one!, 'shell.openPath') },
    { id: 'show', label: t('S&how in Folder'), short: t('Show'), icon: 'show', key: 'CmdOrCtrl+Shift+O', enabled: !!one && canShow(one), run: () => withLocalFile(one!, 'shell.showItem') },
    { id: 'log', label: t('Lo&g'), icon: 'log', key: 'CmdOrCtrl+L', enabled: true, checked: logOpen, run: () => setLogOpen(!logOpen) },
    { id: 'details', label: t('&Details'), key: 'CmdOrCtrl+I', enabled: true, checked: detailsOpen, run: () => setDetailsOpen(!detailsOpen) },
    { id: 'copyUrl', label: t('Copy &URL'), icon: 'copy', key: 'CmdOrCtrl+C', enabled: selected.length > 0, run: async () => shell.call('clipboard.writeText', (await Promise.all(selected.map(x => engine.call('host.url', x.host, x.roots[0]?.remote.path)))).join('\n')) },
    { id: 'copyPath', label: t('Copy Local &Path'), enabled: selected.some(x => localPath(x) !== undefined), run: () => shell.call('clipboard.writeText', selected.map(localPath).filter(p => p !== undefined).join('\n')) },
    { id: 'copyStatus', label: t('Copy Status &Message'), enabled: !!one, run: () => shell.call('clipboard.writeText', statusText(one!)) },
    { id: 'selectAll', label: t('Select &All'), key: 'CmdOrCtrl+A', enabled: visible.length > 0, run: () => setSelection(new Set(visible.map(x => x.id))) },
    { id: 'find', label: t('&Find'), icon: 'search', key: 'CmdOrCtrl+F', enabled: true, run: () => search.current?.querySelector('input')?.select() },
    { id: 'preferences', label: t('Pr&eferences...'), icon: 'preferences', key: 'CmdOrCtrl+,', enabled: true, run: () => shell.call('window.open', 'preferences', { tab: 'transfers' }) },
    { id: 'browser', label: t('&New Browser'), icon: 'window-new', key: 'CmdOrCtrl+N', enabled: true, run: () => shell.call('window.open', 'browser') },
    { id: 'activity', label: t('&Activity'), icon: 'activity', key: 'CmdOrCtrl+0', enabled: true, run: () => shell.call('window.open', 'activity') },
    { id: 'about', label: t('A&bout UploadDuck'), enabled: true, run: () => shell.call('window.open', 'about') },
    { id: 'close', label: t('&Close'), key: 'CmdOrCtrl+W', enabled: true, run: () => shell.call('window.control', 'close') },
  ] satisfies Action[]).map(a => [a.id, a]))

  // Listeners live as long as the window but have to see the actions of the last render.
  const latest = useRef<{ actions: Record<string, Action>; menu: () => MenuItem[] }>({ actions, menu: () => [] })
  useEffect(() => { latest.current = { actions, menu: contextMenu } })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[role=dialog], [role=alertdialog]')) return
      // Text boxes, and selected text in the details or the log, come first.
      const text = (e.target as HTMLElement).matches?.('input, textarea, .transfer-log') || (e.key.toLowerCase() === 'c' && getSelection()?.toString())
      if (isTyping(e) || (text && ['a', 'c'].includes(e.key.toLowerCase()))) return
      const action = Object.values(latest.current.actions).find(a => a.key && matchesKey(a.key, e))
      if (!action) return
      e.preventDefault()
      if (action.enabled) attempt(action.run)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const item = (id: string, extra: Partial<MenuItem> = {}): MenuItem => {
    const a = actions[id]!
    return { id, label: a.label, ...(a.icon && { icon: a.icon }), ...(a.key && { shortcut: keyLabel(a.key) }), disabled: !a.enabled, ...(a.checked !== undefined && { checked: a.checked }), onClick: () => attempt(a.run), ...extra }
  }
  const line: MenuItem = { separator: true }
  const tool = (id: string): ToolbarItem => {
    const a = actions[id]!
    const plain = a.label.replace('&', '')
    return { id, label: a.short ?? plain, icon: a.icon!, disabled: !a.enabled, ...(a.checked !== undefined && { pressed: a.checked }), tooltip: a.key ? `${plain} (${keyLabel(a.key)})` : plain, onClick: () => attempt(a.run) }
  }

  // A transfer without its own limit follows the preference of its direction.
  const limitOf = (x: TransferSnapshot) => {
    const limit = x.bandwidth ?? Number(prefs?.get(x.kind === 'download' ? 'queue.download.bandwidth.bytes' : 'queue.upload.bandwidth.bytes'))
    return limit > 0 ? limit : UNLIMITED
  }
  const limits = new Set(selected.map(limitOf))
  const limit = limits.size === 1 ? [...limits][0]! : undefined
  const bandwidths = bandwidthItems(parseBandwidths(prefs?.get('queue.bandwidth.options') ?? ''), limit)
  const setBandwidth = (value: string) => attempt(() => Promise.all(selected.map(x => engine.call('transfers.setBandwidth', x.id, Number(value)))))
  const bandwidthMenu: MenuItem = { label: t('&Bandwidth'), disabled: !selected.length, submenu: bandwidths.map(b => ({ label: b.label, radio: true, checked: b.value === String(limit), onClick: () => setBandwidth(b.value) })) }
  // One number for both, as documented. The preferences have a field for each.
  const setMaximum = (n: number) => { for (const key of ['queue.maxtransfers', 'queue.connections.limit']) prefs!.set(key, String(n)) }

  /** Double click and Enter. */
  const primary = resumable.length ? 'resume' : 'open'
  const { active: running, speed } = summary(transfers)
  const list = (
    <div className="transfers-list">
      <ListView
        rows={visible} rowKey={x => x.id} columns={COLUMNS} headerHidden rowHeight={46} multiple autoFocus
        selection={selection} onSelectionChange={setSelection}
        onDragOver={(_row, e) => e.dataTransfer.types.includes(ITEMS_TYPE) ? 'copy' : 'none'}
        onDrop={(_row, e) => {
          const payload = readPayload(e.dataTransfer)
          if (payload) attempt(() => engine.call('transfers.add', { kind: 'download', host: payload.host, roots: payload.items.map(i => ({ remote: refOf(i) })) }))
        }}
        onActivate={() => { const a = actions[primary]!; if (a.enabled) attempt(a.run) }}
        onContextMenu={(e, row) => {
          e.preventDefault()
          if (row && !selection.has(row.id)) setSelection(new Set([row.id]))
          const at = { clientX: e.clientX, clientY: e.clientY }
          // The menu acts on the selection, which is only up to date after the next render.
          setTimeout(() => { void showContextMenu(at, latest.current.menu()) })
        }}
        emptyText={transfers.length ? t('No transfer matches the filter.') : t('There are no transfers.')}
      />
    </div>
  )
  const contextMenu = () => [item('open', { default: primary === 'open' }), item('show'), line, item('resume', { default: primary === 'resume' }), item('reload'), item('stop'), item('remove'), line, bandwidthMenu, line, item('copyUrl'), item('copyPath'), item('copyStatus'), line, item('selectAll'), item('cleanup')]

  return (
    <WindowFrame
      caption={t('Transfers')} icon="transfers" onClose={() => attempt(actions.close!.run)}
      menu={<MenuBar menus={[
        { id: 'transfer', label: t('&Transfer'), items: [item('resume'), item('reload'), item('stop'), item('remove'), line, item('open'), item('show'), line, bandwidthMenu, line, item('cleanup'), line, item('close')] },
        { id: 'edit', label: t('&Edit'), items: [item('copyUrl'), item('copyPath'), item('copyStatus'), item('selectAll'), line, item('find'), line, item('preferences')] },
        { id: 'view', label: t('&View'), items: [item('details'), item('log')] },
        { id: 'window', label: t('&Window'), items: [item('browser'), item('activity')] },
        { id: 'help', label: t('&Help'), items: [item('about')] },
      ]} />}
    >
      <div className="transfers-toolbar">
        <Toolbar labels items={[...['resume', 'reload', 'stop', 'remove', 'cleanup'].map(tool), { id: 's1', kind: 'separator' }, tool('open'), tool('show'), { id: 's2', kind: 'separator' }, tool('log')]} />
        <div className="transfers-filter" ref={search}>
          <ComboBox
            value={filter} width={120} title={t('Show')} onChange={v => setFilter(v as TransferFilter)}
            items={[
              { value: 'all', label: t('All Transfers') }, { value: 'active', label: t('Running') }, { value: 'incomplete', label: t('Incomplete') }, { value: 'complete', label: t('Complete') },
              { value: 'download', label: t('Downloads') }, { value: 'upload', label: t('Uploads') }, { value: 'sync', label: t('Synchronizations') }, { value: 'copy', label: t('Copies') },
            ]}
          />
          <TextBox value={query} onChange={setQuery} placeholder={t('Search')} width={150} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setQuery('') } }} />
        </div>
      </div>
      {logOpen ? <Splitter className="transfers-main" direction="vertical" size={logSize} min={60} onResize={setLogSize} first={list} second={<TransferLog />} /> : <div className="transfers-main">{list}</div>}
      {detailsOpen && <Details selected={selected} />}
      <div className="transfers-controls">
        <span>{t('Bandwidth:')}</span>
        <ComboBox value={limit === undefined ? '' : String(limit)} items={bandwidths} disabled={!selected.length} onChange={setBandwidth} width={160} title={t('Maximum bandwidth of the selected transfers')} />
        <span>{t('Connections:')}</span>
        <SpinBox value={Number(prefs?.get('queue.maxtransfers') ?? 1)} min={1} max={100} disabled={!prefs} onChange={setMaximum} width={52} title={t('Number of transfers that run at the same time, and of connections that each of them uses')} />
      </div>
      <StatusBar grip panels={[
        { id: 'count', content: visible.length === transfers.length ? tn(transfers.length, '1 transfer', '{0} transfers') : t('{0} of {1} transfers', formatNumber(visible.length), formatNumber(transfers.length)) },
        { id: 'active', width: 120, content: t('{0} active', formatNumber(running)) },
        { id: 'speed', width: 120, content: running ? formatSpeed(speed) : '' },
      ]} />
      <DialogHost />
    </WindowFrame>
  )
}
