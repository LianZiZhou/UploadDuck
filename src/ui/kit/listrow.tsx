import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Icon } from '../icons/index.tsx'
import { cx } from './dom.ts'
import { baseNameLength, nodeText } from './listview-model.ts'
import type { Column } from './types.ts'

export interface RowProps {
  id: string; rowKey: string; row: unknown; index: number; height: number; columns: Column<unknown>[]; className?: string; selected: boolean; focused: boolean; drop: boolean
  icon?: (row: unknown) => { name: string; badge?: string; ghosted?: boolean } | undefined
  level?: number; lines?: number; expanded?: boolean
  editing?: string; onEdit: (key: string, text: string | undefined, refocus: boolean) => void
}
export const Row = memo(function Row(p: RowProps) {
  const top = p.index * p.height
  const icon = p.icon?.(p.row)
  const cell = (c: Column<unknown>): ReactNode => c.id === p.editing
    ? <InlineEdit text={c.editText?.(p.row) ?? nodeText(c.render(p.row))} onEnd={(text, refocus) => p.onEdit(p.rowKey, text, refocus)} />
    : <span className="k-cell-text" data-tip-clipped="">{c.render(p.row)}</span>
  return <div id={p.id} data-row={p.index} data-key={p.rowKey} role="row" aria-rowindex={p.index + 1} aria-selected={p.selected} aria-level={p.level === undefined ? undefined : p.level + 1} aria-expanded={p.expanded}
    className={cx('k-row', p.selected && !p.editing && 'k-sel', p.focused && 'k-focused', p.drop && 'k-drop', p.className)} style={{ top, height: p.height, '--odd': top % 2 ? 'var(--px)' : undefined } as CSSProperties}>
    {p.columns.map((c, i) => <div key={c.id} role="gridcell" className={cx('k-cell', !i && 'k-first', c.align && `k-${c.align}`)} style={{ width: `var(--w${i})` }}>
      {!i && p.level !== undefined && <TreeLines level={p.level} lines={p.lines ?? 0} first={p.index === 0} expanded={p.expanded} />}
      {!i && icon && <Icon name={icon.name} badge={icon.badge} className={icon.ghosted ? 'k-ghosted' : undefined} />}
      {cell(c)}
    </div>)}
  </div>
})

function TreeLines({ level, lines, first, expanded }: { level: number; lines: number; first: boolean; expanded?: boolean }) {
  return <span className="k-tree" aria-hidden>
    {Array.from({ length: level }, (_, l) => <i key={l} className={lines >> l & 1 ? undefined : 'k-none'} />)}
    <i className={cx('k-node', !(lines >> level & 1) && 'k-last', first && 'k-top')}>{expanded !== undefined && <span className={cx('k-toggle', !expanded && 'k-closed')} />}</i>
  </span>
}

function InlineEdit({ text, onEnd }: { text: string; onEnd: (text: string | undefined, refocus: boolean) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  const [value, setValue] = useState(text)
  const end = (result: string | undefined, refocus: boolean) => { if (done.current) return; done.current = true; onEnd(result, refocus) }
  useLayoutEffect(() => { input.current!.focus(); input.current!.setSelectionRange(0, baseNameLength(text)) }, [])
  return <input ref={input} className="k-rename" value={value} spellCheck={false} onChange={e => setValue(e.target.value)} onBlur={() => end(value, false)}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return
      e.preventDefault()
      end(e.key === 'Enter' ? value : undefined, true)
    }} />
}
