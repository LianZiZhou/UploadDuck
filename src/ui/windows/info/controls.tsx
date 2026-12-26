import { useEffect, useRef, type MouseEvent } from 'react'
import type { PathRef, UrlEntry } from '../../../core/contracts/index.ts'
import type { BrowserState, InfoData } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { Button, showContextMenu, TextBox, type MenuItem, type TextBoxProps } from '../../kit/index.ts'
import { showError } from '../shared/errors.ts'
import { useEdited, type Info } from './useInfo.ts'
import '../shared/dialogs.css'

/** What every tab works with. */
export interface TabProps {
  browser: BrowserState
  items: PathRef[]
  data: InfoData
  info: Info
  /** The selection was renamed. */
  onItems: (items: PathRef[]) => void
}
export const LABEL = 100

/** Text box that reports its value when the user is done (Tab or Enter), and only when it was changed. */
export function CommitBox({ value, epoch, onCommit, ...rest }: Omit<TextBoxProps, 'onChange' | 'onCommit' | 'value'> & { value: string; epoch: number; onCommit: (value: string) => void }) {
  const [text, setText] = useEdited(value, epoch)
  // Enter and the following loss of focus must not commit twice.
  const sent = useRef<string>(undefined)
  useEffect(() => { sent.current = undefined }, [value, epoch])
  return <TextBox width="100%" {...rest} value={text} onChange={setText} onCommit={v => { if (v !== (sent.current ?? value)) { sent.current = v; onCommit(v) } }} />
}

/** Runs the last given function after a pause, or immediately when the tab is left or the window is closed; `closing` tells the latter. */
export function useDelayed(delay = 700): (action: (closing: boolean) => void) => void {
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; action: (closing: boolean) => void }>(undefined)
  const fire = (closing = false) => { const p = pending.current; pending.current = undefined; if (p) { clearTimeout(p.timer); p.action(closing) } }
  useEffect(() => {
    const onUnload = () => fire(true)
    window.addEventListener('beforeunload', onUnload)
    return () => { window.removeEventListener('beforeunload', onUnload); fire() }
  }, [])
  return action => {
    if (pending.current) clearTimeout(pending.current.timer)
    pending.current = { timer: setTimeout(fire, delay), action }
  }
}

export function UrlRow({ entry }: { entry: Pick<UrlEntry, 'url'> & { label?: string } }) {
  const { shell } = window.duck
  return (
    <div className="ud-row">
      <a className="ud-ellipsis ud-grow" href={entry.url} data-tip={entry.label ? `${t(entry.label)}\n${entry.url}` : entry.url} onClick={e => { e.preventDefault(); shell.call('shell.openExternal', entry.url).catch(showError) }}>{entry.url}</a>
      <Button label={t('Copy')} onClick={() => { shell.call('clipboard.writeText', entry.url).catch(showError) }} />
    </div>
  )
}

/** Opens a menu below the pressed button, also when it was pressed with the keyboard. */
export function showButtonMenu(e: MouseEvent, items: MenuItem[]): void {
  const { left, bottom } = e.currentTarget.getBoundingClientRect()
  void showContextMenu({ clientX: left, clientY: bottom }, items)
}

export function Unsupported() { return <div className="ud-text">{t('Not supported for the selected files.')}</div> }
