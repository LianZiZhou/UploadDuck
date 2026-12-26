import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../icons/index.tsx'
import { useFieldLabel } from './context.ts'
import { clamp, cx, root } from './dom.ts'
import { Glyph } from './glyph.tsx'
import type { ComboBoxProps, ComboItem } from './types.ts'

const usable = (i: ComboItem | undefined) => !!i && !i.separator && !i.disabled

/** Nearest usable item from `from` in direction `dir`, or -1. */
export function nextItem(items: ComboItem[], from: number, dir: 1 | -1): number {
  for (let i = from; i >= 0 && i < items.length; i += dir) if (usable(items[i])) return i
  return -1
}

/** Drop-down list, or with `editable` an edit control with a list of suggestions whose `value` is the text. */
export function ComboBox(p: ComboBoxProps) {
  const id = useId()
  const label = useFieldLabel()
  const box = useRef<HTMLSpanElement>(null)
  const edit = useRef<HTMLInputElement>(null)
  const face = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [hot, setHot] = useState(-1)
  const typed = useRef({ text: '', at: 0 })
  const current = p.items.findIndex(i => !i.separator && i.value === p.value)
  const item = p.items[current]

  const drop = () => { if (!p.disabled && p.items.length) { setHot(current); setOpen(true) } }
  const choose = (index: number) => {
    const chosen = p.items[index]
    setOpen(false)
    if (!usable(chosen)) return
    if (chosen!.value !== p.value) p.onChange(chosen!.value)
    p.onCommit?.(chosen!.value)
  }
  const go = (index: number) => {
    if (index < 0) return
    if (open) setHot(index)
    else if (p.items[index]!.value !== p.value) p.onChange(p.items[index]!.value)
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (p.disabled || e.nativeEvent.isComposing) return
    const at = open ? hot : current
    const last = p.items.length - 1
    if (e.key === 'F4' && !e.altKey || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) { if (open) choose(hot); else drop() }
    else if (e.altKey || e.ctrlKey || e.metaKey) return
    else if (e.key === 'ArrowDown') go(nextItem(p.items, at + 1, 1))
    else if (e.key === 'ArrowUp') go(nextItem(p.items, at - 1, -1))
    else if (e.key === 'PageDown') go(nextItem(p.items, clamp(at + 10, 0, last), -1))
    else if (e.key === 'PageUp') go(nextItem(p.items, clamp(at - 10, 0, last), 1))
    else if (e.key === 'Home' && !p.editable) go(nextItem(p.items, 0, 1))
    else if (e.key === 'End' && !p.editable) go(nextItem(p.items, last, -1))
    else if (e.key === 'Escape' && open) setOpen(false)
    else if (e.key === 'Enter' && open) choose(hot)
    else if (e.key === 'Enter' && p.editable && p.onCommit) p.onCommit(p.value)
    else if (e.key === 'Tab' && open) { choose(hot); return }
    else if (e.key.length === 1 && !p.editable) {
      const now = performance.now()
      const old = now - typed.current.at < 1000 ? typed.current.text : ''
      const letter = e.key.toLowerCase()
      const text = old === letter ? letter : old + letter
      typed.current = { text, at: now }
      // The same letter again walks through all matches.
      const start = Math.max(0, at) + (old === letter || !old ? 1 : 0)
      const hit = p.items.map((_, i) => (start + i) % p.items.length).find(i => usable(p.items[i]) && p.items[i]!.label.toLowerCase().startsWith(text))
      go(hit ?? -1)
    } else return
    e.preventDefault()
  }
  const toggle = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    ;(edit.current ?? face.current)?.focus()
    if (open) setOpen(false); else drop()
  }
  const aria = { role: 'combobox', 'aria-expanded': open, 'aria-controls': `${id}-list`, 'aria-haspopup': 'listbox' as const, 'aria-labelledby': label, 'aria-activedescendant': open && hot >= 0 ? `${id}-${hot}` : undefined }
  return <span {...root(cx('k-edit k-combo', p.disabled && 'k-disabled', open && 'k-open'), { ...p, id: undefined, style: { width: p.width, ...p.style } })} ref={box} onKeyDown={onKeyDown} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}>
    {p.editable
      ? <input id={p.id} ref={edit} {...aria} value={p.value} disabled={p.disabled} placeholder={p.placeholder} spellCheck={false} onChange={e => p.onChange(e.target.value)} />
      : <div id={p.id} ref={face} {...aria} className="k-combo-value" tabIndex={p.disabled ? -1 : 0} aria-disabled={p.disabled} aria-label={label ? undefined : p.title} onMouseDown={toggle}>
          {item?.icon && <Icon name={item.icon} disabled={p.disabled} />}<span className={cx('k-label', !item && 'k-placeholder')}>{item?.label ?? p.placeholder ?? ''}</span>
        </div>}
    <button type="button" className="k-drop" tabIndex={-1} disabled={p.disabled} aria-hidden onMouseDown={toggle}><Glyph name="down" /></button>
    {open && <DropList id={id} items={p.items} hot={hot} box={box} width={p.dropWidth} label={label} onHot={setHot} onChoose={choose} onClose={() => setOpen(false)} />}
  </span>
}

interface DropListProps { id: string; items: ComboItem[]; hot: number; box: RefObject<HTMLSpanElement | null>; width?: number; label?: string; onHot: (i: number) => void; onChoose: (i: number) => void; onClose: () => void }
function DropList({ id, items, hot, box, width, label, onHot, onChoose, onClose }: DropListProps) {
  const el = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  useLayoutEffect(() => { close.current = onClose })
  useLayoutEffect(() => {
    const list = el.current!
    const at = box.current!.getBoundingClientRect()
    list.style.minWidth = `${Math.max(at.width, width ?? 0)}px`
    const below = innerHeight - at.bottom
    const above = at.top
    const up = list.offsetHeight > below && above > below
    list.style.maxHeight = `${Math.min(260, up ? above : below)}px`
    list.style.left = `${Math.max(0, Math.min(at.left, innerWidth - list.offsetWidth))}px`
    list.style.top = `${up ? at.top - list.offsetHeight : at.bottom}px`
  }, [box, width, items])
  useLayoutEffect(() => { el.current!.querySelector(`[data-index="${hot}"]`)?.scrollIntoView({ block: 'nearest' }) }, [hot])
  useEffect(() => {
    const stop = new AbortController()
    const outside = (e: Event) => { const n = e.target as Node; if (!el.current?.contains(n) && !box.current?.contains(n)) close.current() }
    window.addEventListener('pointerdown', outside, { capture: true, signal: stop.signal })
    window.addEventListener('wheel', outside, { capture: true, passive: true, signal: stop.signal })
    window.addEventListener('blur', () => close.current(), { signal: stop.signal })
    window.addEventListener('resize', () => close.current(), { signal: stop.signal })
    return () => stop.abort()
  }, [box])
  return createPortal(<div ref={el} id={`${id}-list`} className="k-droplist" role="listbox" aria-labelledby={label} onMouseDown={e => { e.preventDefault(); e.stopPropagation() }}>
    {items.map((i, n) => i.separator
      ? <div key={n} className="k-separator" role="separator" />
      : <div key={n} id={`${id}-${n}`} data-index={n} role="option" aria-selected={n === hot} aria-disabled={i.disabled} className={cx('k-option', n === hot && 'k-active', i.disabled && 'k-disabled')} onMouseMove={() => { if (n !== hot && !i.disabled) onHot(n) }} onMouseUp={() => { if (!i.disabled) onChoose(n) }}>
          {i.icon && <Icon name={i.icon} />}<span>{i.label}</span>
        </div>)}
  </div>, document.body)
}
