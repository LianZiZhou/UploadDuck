import { useRef, useState } from 'react'
import type { MouseEvent, PointerEvent } from 'react'
import { cx, isRtl, trackPointer } from './dom.ts'
import { SortArrow } from './glyph.tsx'

export interface HeaderColumn { id: string; label: string; width: number; minWidth?: number; align?: 'left' | 'right' | 'center'; sortable?: boolean }
interface Props {
  columns: HeaderColumn[]
  sort?: { column: string; ascending: boolean }
  onSort?: (column: string) => void
  /** Live width while dragging a divider; `done` commits, `undefined` width restores. */
  onResize: (index: number, width: number | undefined, done: boolean) => void
  onAutosize: (index: number) => void
  /** Column `from` was dropped before column `to` (may equal the column count). */
  onMove?: (from: number, to: number) => void
  /** Leading columns that stay where they are: icons and tree lines belong to the first one. */
  pinned: number
  onContextMenu?: (e: MouseEvent) => void
}

export function ListHeader(p: Props) {
  const el = useRef<HTMLDivElement>(null)
  const [pressed, setPressed] = useState(-1)
  const [mark, setMark] = useState<number>()
  const ghost = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(-1)

  const onPress = (e: PointerEvent<HTMLDivElement>, index: number) => {
    if (e.button !== 0) return
    e.preventDefault()
    const column = p.columns[index]!
    const item = e.currentTarget
    const clickable = column.sortable !== false && !!p.onSort
    if (clickable) setPressed(index)
    const movable = !!p.onMove && index >= p.pinned
    let target: number | undefined
    trackPointer(e, (dx, _dy, m) => {
      if (target === undefined && (Math.abs(dx) < 5 || !movable)) {
        const box = item.getBoundingClientRect()
        if (clickable) setPressed(m.clientX >= box.left && m.clientX < box.right && m.clientY >= box.top && m.clientY < box.bottom ? index : -1)
        return
      }
      setPressed(-1)
      setDragging(index)
      const items = [...el.current!.querySelectorAll<HTMLElement>('.k-head-item')]
      target = items.findIndex(i => { const b = i.getBoundingClientRect(); return isRtl() ? m.clientX > b.left + b.width / 2 : m.clientX < b.left + b.width / 2 })
      target = target < 0 ? items.length : Math.max(target, p.pinned)
      const next = items[target], edge = next ?? items.at(-1)!
      setMark(edge.offsetLeft + (!next !== isRtl() ? edge.offsetWidth : 0))
      if (ghost.current) { ghost.current.style.left = `${item.offsetLeft + dx}px`; ghost.current.style.width = `${item.offsetWidth}px` }
    }, cancelled => {
      setPressed(-1)
      setDragging(-1)
      setMark(undefined)
      if (cancelled) return
      if (target !== undefined) { if (target !== index && target !== index + 1) p.onMove!(index, target) }
      else if (clickable && item.matches(':hover')) p.onSort!(column.id)
    })
  }
  const onGrip = (e: PointerEvent<HTMLDivElement>, index: number) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const column = p.columns[index]!
    let width = column.width
    trackPointer(e, dx => { width = Math.max(column.minWidth ?? 20, Math.round(column.width + (isRtl() ? -dx : dx))); p.onResize(index, width, false) },
      cancelled => { if (cancelled) p.onResize(index, undefined, true); else if (width !== column.width) p.onResize(index, width, true) })
  }
  return <div className="k-head" role="row" ref={el} onContextMenu={p.onContextMenu && (e => { e.preventDefault(); e.stopPropagation(); p.onContextMenu!(e) })}>
    {p.columns.map((c, i) => <div key={c.id} data-column={c.id} role="columnheader" aria-colindex={i + 1} aria-sort={p.sort?.column === c.id ? p.sort.ascending ? 'ascending' : 'descending' : undefined}
      className={cx('k-head-item', pressed === i && 'k-pressed', c.align && `k-${c.align}`)} style={{ width: `var(--w${i})` }} onPointerDown={e => onPress(e, i)}>
      <span className="k-head-label"><span data-tip-clipped="">{c.label}</span>{p.sort?.column === c.id && <SortArrow ascending={p.sort.ascending} />}</span>
      <div className="k-head-grip" onPointerDown={e => onGrip(e, i)} onDoubleClick={() => p.onAutosize(i)} />
    </div>)}
    <div className="k-head-rest" />
    {dragging >= 0 && <div ref={ghost} className={cx('k-head-item k-head-ghost', p.columns[dragging]?.align && `k-${p.columns[dragging]!.align}`)}><span className="k-head-label">{p.columns[dragging]?.label}</span></div>}
    {mark !== undefined && <div className="k-head-mark" style={{ left: mark }} />}
  </div>
}
