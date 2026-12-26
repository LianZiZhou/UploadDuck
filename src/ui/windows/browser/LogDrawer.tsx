import { useEffect, useRef } from 'react'
import type { MouseEvent } from 'react'
import { formatLocale, t } from '../../../shared/i18n.ts'
import { showContextMenu } from '../../kit/index.ts'
import { useController } from './context.ts'

const SHOWN = 2000

/** Transcript of the connection. Lines are appended directly to the page: rendering thousands of them again would be slow and lose the selection. */
export function LogDrawer() {
  const { log, attempt } = useController()
  const view = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = view.current!
    let last = 0
    const update = () => {
      const lines = log.lines()
      const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 20
      if (!lines.length) el.replaceChildren()
      const added = document.createDocumentFragment()
      for (const line of lines.slice(-SHOWN)) {
        if (line.id <= last) continue
        const row = document.createElement('div')
        row.className = `ub-log-${line.kind}`
        row.textContent = line.text
        row.dataset.time = new Date(line.time).toLocaleTimeString(formatLocale())
        added.append(row)
        last = line.id
      }
      el.append(added)
      while (el.childElementCount > SHOWN) el.firstElementChild!.remove()
      if (atEnd) el.scrollTop = el.scrollHeight
    }
    update()
    el.scrollTop = el.scrollHeight
    return log.subscribe(update)
  }, [log])
  const copy = (text: string) => { void attempt(() => window.duck.shell.call('clipboard.writeText', text)) }
  const onContextMenu = (e: MouseEvent) => {
    const marked = getSelection()?.toString() ?? ''
    void showContextMenu(e, [
      { label: t('&Copy'), shortcut: 'Ctrl+C', disabled: !marked, onClick: () => copy(marked) },
      { label: t('Copy &All'), onClick: () => copy(log.lines().map(l => l.text).join('\n')) },
      { separator: true },
      { label: t('C&lear'), onClick: () => log.clear() },
    ])
  }
  return <div className="ub-log k-selectable" ref={view} tabIndex={0} aria-label={t('Log')} onContextMenu={onContextMenu} />
}
