import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { dirname } from '../../../core/util/paths.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, ComboBox, TextBox, Toolbar } from '../../kit/index.ts'
import type { ToolbarItem } from '../../kit/index.ts'
import { historyMenu } from './BrowserToolbar.tsx'
import type { Pane } from './command-state.ts'
import { useController, useSession, useWindowState } from './context.ts'
import type { MenuSource } from './menus.ts'

/** The folder and everything above it. */
export function parents(path: string): string[] { return path === '/' ? ['/'] : [path, ...parents(dirname(path))] }

export function NavigationBar({ source }: { source: MenuSource }) {
  const controller = useController()
  const { pane } = useWindowState()
  const { history, status } = useSession()
  const context = controller.context()
  const show = (id: Pane, icon: string, label: string): ToolbarItem => ({ id, icon, label, pressed: pane === id, onClick: () => controller.setPane(pane === id ? 'files' : id) })
  const step = (id: string, icon: string, label: string, direction: 1 | -1, enabled: boolean): ToolbarItem =>
    ({ id, icon, label, disabled: !enabled, onClick: () => { void controller.run(id) }, menu: () => historyMenu(source, history, direction) })
  return (
    <div className="ub-nav">
      <Toolbar items={[
        show('bookmarks', 'bookmarks', t('Bookmarks')), show('history', 'history', t('History')), show('bonjour', 'bonjour', t('Bonjour')), { id: 'separator', kind: 'separator' },
        step('go.back', 'back', t('Back'), -1, pane === 'files' && context.canBack), step('go.forward', 'forward', t('Forward'), 1, pane === 'files' && context.canForward),
      ]} />
      <PathField disabled={pane !== 'files' || status !== 'connected'} />
      <Toolbar items={[{ id: 'go.up', icon: 'up', label: t('Enclosing Folder'), disabled: pane !== 'files' || !context.workdir || context.workdir.path === '/', onClick: () => { void controller.run('go.up') } }]} />
      <SearchField />
    </div>
  )
}

function PathField({ disabled }: { disabled: boolean }) {
  const { session } = useController()
  const { workdir, connection } = useSession()
  const path = workdir?.path ?? ''
  const [draft, setDraft] = useState(path)
  useEffect(() => setDraft(path), [path])
  const icon = (p: string) => p === '/' ? 'server' : session.folder(p).type === 'volume' ? 'volume' : 'folder'
  const items = connection && path ? parents(path).map(p => ({ value: p, label: p, icon: icon(p) })) : []
  const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape' && draft !== path) { setDraft(path); e.preventDefault() } }
  return (
    <div className="ub-path" onKeyDown={onKeyDown}>
      <ComboBox editable width="100%" value={disabled ? '' : draft} items={items} disabled={disabled} title={t('Path')} onChange={setDraft} onCommit={async text => { if (!await session.goTo(text)) setDraft(session.store.get().workdir?.path ?? '') }} />
    </div>
  )
}

/** Filters while typing; Enter searches the folder with everything below it. */
function SearchField() {
  const controller = useController()
  const { pane, bookmarkFilter, focus } = useWindowState()
  const { filter, search, status } = useSession()
  const box = useRef<HTMLDivElement>(null)
  const files = pane === 'files'
  const value = files ? filter : bookmarkFilter
  useEffect(() => { if (focus?.field === 'search') { const input = box.current?.querySelector('input'); input?.focus(); input?.select() } }, [focus])
  const change = (text: string) => { if (files) controller.session.setFilter(text); else controller.store.set({ bookmarkFilter: text }) }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && value) { change(''); e.preventDefault() }
    else if (e.key === 'Enter' && files) { void controller.attempt(() => controller.session.find(value)); e.preventDefault() }
    else if (e.key === 'ArrowDown') { document.querySelector<HTMLElement>('.ub-list [tabindex="0"], .ub-list[tabindex="0"]')?.focus(); e.preventDefault() }
  }
  return (
    <div className="ub-search" ref={box}>
      <TextBox width="100%" value={value} disabled={files && status !== 'connected'} onChange={change} onKeyDown={onKeyDown} placeholder={files ? t('Search') : t('Filter')}
        title={files ? t('Filters the files by name; * and ? are wildcards. Press Enter to search all subfolders.') : t('Filters by nickname, server and label.')} />
      {value && <Button className="ub-clear" title={t('Clear')} onClick={() => change('')}>{search?.running ? '\u2026' : '\u00d7'}</Button>}
    </div>
  )
}
