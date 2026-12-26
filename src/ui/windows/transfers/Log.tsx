import { useEffect, useRef, useState } from 'react'
import type { TranscriptKind } from '../../../core/contracts/index.ts'
import { t } from '../../../shared/i18n.ts'
import { showContextMenu } from '../../kit/index.ts'

const LIMIT = 1000
interface Line { id: number; kind: TranscriptKind; text: string }

/** Protocol transcript of transfer connections. Collects only while it is visible. */
export function TransferLog() {
  const [lines, setLines] = useState<Line[]>([])
  const box = useRef<HTMLDivElement>(null)
  /** Follow new lines unless the user scrolled up to read. */
  const follow = useRef(true)
  useEffect(() => {
    let next = 0
    let batch: Line[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.duck.engine.on('log', ({ browser, kind, line }) => {
      if (browser !== undefined) return
      batch.push({ id: next++, kind, text: line })
      timer ??= setTimeout(() => {
        const added = batch
        batch = []
        timer = undefined
        setLines(old => [...old, ...added].slice(-LIMIT))
      }, 100)
    })
    return () => { off(); clearTimeout(timer) }
  }, [])
  useEffect(() => { if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight }, [lines])

  const copy = () => window.duck.shell.call('clipboard.writeText', getSelection()?.toString() || lines.map(l => l.text).join('\n'))
  return (
    <div
      ref={box} className="transfer-log" tabIndex={0} role="log" aria-label={t('Log')}
      onScroll={e => { const b = e.currentTarget; follow.current = b.scrollHeight - b.scrollTop - b.clientHeight < 8 }}
      onContextMenu={e => {
        e.preventDefault()
        void showContextMenu(e, [
          { label: t('&Copy'), icon: 'copy', disabled: !lines.length, onClick: () => { void copy() } },
          { label: t('C&lear'), disabled: !lines.length, onClick: () => setLines([]) },
        ])
      }}
    >
      {lines.length ? lines.map(l => <div key={l.id} data-kind={l.kind}>{l.text}</div>) : <div data-kind="info">{t('Messages of transfer connections appear here.')}</div>}
    </div>
  )
}
