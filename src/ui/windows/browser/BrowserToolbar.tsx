import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { command } from '../../../shared/commands.ts'
import { t } from '../../../shared/i18n.ts'
import { ComboBox, showContextMenu, Toolbar, visibleText } from '../../kit/index.ts'
import type { ToolbarItem } from '../../kit/index.ts'
import { protocolIcon } from '../shared/protocols.ts'
import { shortcutText } from './accelerators.ts'
import { appendCompletion, completions, descriptorOf } from './bookmark-list.ts'
import { isChecked, isEnabled, isVisible } from './command-state.ts'
import { useBookmarks, useController, usePrefs, useSession, useWindowState } from './context.ts'
import { backEntries, forwardEntries } from './history.ts'
import type { History } from './history.ts'
import { actionMenu, commandItems } from './menus.ts'
import type { MenuSource } from './menus.ts'
import { splitPassword } from '../bookmark/draft.ts'
import { parseToolbar, toolbarLabel } from './toolbar-config.ts'

/** Folders behind the back or forward button, nearest first. */
export function historyMenu(source: MenuSource, history: History, direction: 1 | -1) {
  const entries = direction < 0 ? backEntries(history) : forwardEntries(history)
  return entries.slice(0, 20).map((e, i) => ({ label: visibleText(e.path).replace(/&/g, '&&'), icon: 'folder', onClick: () => { void source.controller.session.go(direction * (i + 1)) } }))
}

export function BrowserToolbar({ source }: { source: MenuSource }) {
  const controller = useController()
  const prefs = usePrefs()
  const { history } = useSession()
  useWindowState()
  useBookmarks()
  const context = controller.context()
  const labels = prefs['browser.toolbar.labels'] === 'true'
  const mac = controller.info.platform === 'darwin'
  const items = parseToolbar(prefs['browser.toolbar'] ?? '').flatMap((id, i): ToolbarItem[] => {
    if (id === 'separator' || id === 'space') return [{ id: `${id}-${i}`, kind: id }]
    if (id === 'quick.connect') return [{ id, kind: 'custom', render: () => <QuickConnect /> }]
    if (id === 'action') return [{ id, label: t('Action'), icon: 'action', menu: () => actionMenu(source) }]
    if (!isVisible(id, context, controller.info.platform)) return []
    const spec = command(id)
    const label = toolbarLabel(id)
    const shortcut = shortcutText(spec, mac)
    const checked = isChecked(id, context)
    const direction = id === 'go.back' ? -1 : id === 'go.forward' ? 1 : undefined
    const menuOnly = spec.dynamic === 'archives'
    return [{
      id, label, icon: spec.icon ?? 'app', disabled: !isEnabled(id, context), tooltip: shortcut ? `${label} (${shortcut})` : label,
      ...(checked !== undefined && { pressed: checked }), ...(!menuOnly && { onClick: () => { void controller.run(id) } }),
      ...(menuOnly && { menu: () => { const [item] = commandItems([id], source); return Array.isArray(item?.submenu) ? item.submenu : [] } }),
      ...(direction && { menu: () => historyMenu(source, history, direction) }),
    }]
  })
  const onContextMenu = (e: MouseEvent) => {
    void showContextMenu(e, [
      { label: t('&Text Labels'), checked: labels, onClick: () => controller.prefs.set('browser.toolbar.labels', String(!labels)) },
      { separator: true },
      ...commandItems(['view.toggleToolbar', 'view.customizeToolbar'], source),
    ])
  }
  return <Toolbar className="ub-toolbar" items={items} labels={labels} iconSize={labels ? 24 : 16} onContextMenu={onContextMenu} />
}

/** Address field: completes from bookmarks and history while typing. */
function QuickConnect() {
  const controller = useController()
  const { bookmarks, history, descriptors } = useBookmarks()
  const { focus } = useWindowState()
  const [value, setValue] = useState('')
  const typed = useRef('')
  const box = useRef<HTMLSpanElement>(null)
  const select = useRef<number>(undefined)
  const hosts = [...bookmarks, ...history]
  useEffect(() => { if (focus?.field === 'quickConnect') { const input = box.current?.querySelector('input'); input?.focus(); input?.select() } }, [focus])
  // The added part stays selected, so that typing goes on over it.
  useEffect(() => {
    if (select.current === undefined) return
    box.current?.querySelector('input')?.setSelectionRange(select.current, value.length)
    select.current = undefined
  }, [value])
  const onChange = (text: string) => {
    const full = appendCompletion(text, typed.current, hosts, descriptors)
    typed.current = text
    if (full !== text) select.current = text.length
    setValue(full)
  }
  const items = completions(hosts, typed.current, descriptors, 20).map(c => ({ value: c.value, label: c.label, icon: protocolIcon(descriptorOf(c.host, descriptors) ?? { id: c.host.protocol }) }))
  return <span ref={box}><ComboBox editable width={210} dropWidth={300} value={value} items={items} title={t('Quick Connect')} placeholder={t('Quick Connect')} onChange={onChange} onCommit={text => { const { url } = splitPassword(text); typed.current = url; setValue(url); void controller.quickConnect(text) }} /></span>
}
