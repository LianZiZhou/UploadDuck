import { useEffect, useEffectEvent, useState } from 'react'
import type { ReactNode } from 'react'
import { Icon } from '../icons/index.tsx'
import { Button, CheckBox } from './controls.tsx'
import { Dialog } from './dialog.tsx'
import { plain } from './dom.ts'
import { MenuTree } from './menu.tsx'
import { createStore } from './runtime.ts'
import { visibleLines } from './text.ts'
import type { MessageBoxOptions, ShowContextMenu, ShowDialog, ShowMessageBox } from './types.ts'

const entries = createStore<{ id: number; node: ReactNode }[]>([])
let next = 1
let hosts = 0

/** Mounts `render(close)` in the DialogHost until `close` is called. */
function present<T>(render: (close: (result: T) => void) => ReactNode): Promise<T> {
  if (!hosts) console.error('No <DialogHost/> is mounted in this window')
  return new Promise(resolve => {
    const id = next++
    const close = (result: T) => { entries.set(entries.get().filter(e => e.id !== id)); resolve(result) }
    entries.set([...entries.get(), { id, node: <Present key={id} render={() => render(close)} /> }])
  })
}
/** Gives the render callback a component of its own, so that it may use hooks. */
function Present({ render }: { render: () => ReactNode }) { return render() }

const countHost = (_: HTMLElement | null) => { hosts++; return () => { hosts-- } }
/** Renders context menus, message boxes and imperative dialogs. Mount once per window, inside `WindowFrame`. */
export function DialogHost(): ReactNode {
  const list = entries.use()
  return <div className="k-host" ref={countHost}>{list.map(e => e.node)}</div>
}

export const showDialog: ShowDialog = render => present(render)

export const showContextMenu: ShowContextMenu = (at, items) => {
  ;(at as Partial<Event>).preventDefault?.()
  if (!items.some(i => !i.separator)) return Promise.resolve()
  const anchor = { left: at.clientX, right: at.clientX, top: at.clientY, bottom: at.clientY }
  return present<void>(close => <MenuTree items={items} anchor={anchor} onClose={() => close()} />)
}

export const showMessageBox: ShowMessageBox = options => present(close => <MessageBox options={options} close={close} />)

function MessageBox({ options: o, close }: { options: MessageBoxOptions; close: (result: { button: string; checked: boolean }) => void }) {
  const [checked, setChecked] = useState(o.checkbox?.checked ?? false)
  const cancel = o.buttons.find(b => b.cancel) ?? (o.buttons.length === 1 ? o.buttons[0] : undefined)
  const main = o.buttons.find(b => b.default) ?? o.buttons[0]
  const pick = (button: string) => close({ button, checked })
  // Ctrl+C copies a message box as text, a little known Win32 feature.
  const copy = useEffectEvent((e: ClipboardEvent) => {
    if (getSelection()?.toString()) return
    e.preventDefault()
    const line = '-'.repeat(27)
    e.clipboardData?.setData('text/plain', [line, o.caption, line, o.message, ...(o.detail ? ['', o.detail] : []), line, o.buttons.map(b => plain(b.label)).join('   '), line].join('\r\n'))
  })
  useEffect(() => {
    const onCopy = (e: ClipboardEvent) => copy(e)
    document.addEventListener('copy', onCopy)
    return () => document.removeEventListener('copy', onCopy)
  }, [])
  return <Dialog className="k-messagebox" caption={o.caption} disabled={!cancel} onClose={() => { if (cancel) pick(cancel.id) }}
    footer={o.buttons.map(b => <Button key={b.id} label={b.label} default={b === main} autoFocus={b === main} onClick={() => pick(b.id)} />)}>
    <div className="k-message" role="alert">
      {o.icon && <Icon name={o.icon} size={32} />}
      <div>
        <div className="k-selectable">{visibleLines(o.message)}</div>
        {o.detail && <div className="k-message-detail k-selectable">{visibleLines(o.detail)}</div>}
        {o.checkbox && <CheckBox label={o.checkbox.label} checked={checked} onChange={setChecked} />}
      </div>
    </div>
  </Dialog>
}
