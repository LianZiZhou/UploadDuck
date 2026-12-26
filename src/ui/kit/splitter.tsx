import { useRef } from 'react'
import type { PointerEvent } from 'react'
import { clamp, cx, root, trackPointer } from './dom.ts'
import type { SplitterProps } from './types.ts'

/** `horizontal` places the panes side by side, `vertical` stacks them. */
export function Splitter(p: SplitterProps) {
  const el = useRef<HTMLDivElement>(null)
  const across = p.direction === 'horizontal'
  const min = p.min ?? 40
  const total = () => { const b = el.current!.getBoundingClientRect(); return across ? b.width : b.height }
  const set = (size: number) => { const next = Math.round(clamp(size, min, Math.max(min, total() - min - 4))); if (next !== p.size) p.onResize(next) }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const start = p.size
    trackPointer(e, (dx, dy) => set(start - (across ? dx : dy)), cancelled => { if (cancelled) p.onResize(start) })
  }
  return <div {...root(cx('k-splitter', across ? 'k-across' : 'k-stacked'), p)} ref={el}>
    <div className="k-pane k-pane-first">{p.first}</div>
    <div className="k-bar" role="separator" aria-orientation={across ? 'vertical' : 'horizontal'} aria-valuenow={p.size} onPointerDown={onPointerDown} />
    <div className="k-pane" style={across ? { width: p.size } : { height: p.size }}>{p.second}</div>
  </div>
}