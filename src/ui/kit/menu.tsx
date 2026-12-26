import { useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, Ref } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../icons/index.tsx'
import { t } from '../../shared/i18n.ts'
import { cx, isRtl, logicalKey, mnemonicKey } from './dom.ts'
import { Glyph } from './glyph.tsx'
import { LabelText } from './label.tsx'
import { byLetter, step, tidy } from './menu-model.ts'
import { captureKeys } from './runtime.ts'
import type { MenuItem } from './types.ts'

export interface Anchor { left: number; top: number; right: number; bottom: number }
/** `from` is the item of the parent level that opened this one. */
interface Level { items: MenuItem[]; anchor: Anchor; active: number; from: number }
/** Delay before a submenu opens or closes under the pointer (SPI_GETMENUSHOWDELAY). */
const HOVER_DELAY = 400

export interface MenuTreeProps {
  items: MenuItem[]
  anchor: Anchor
  /** Opened with the keyboard: highlight the first item. */
  selectFirst?: boolean
  onClose: (reason: 'escape' | 'dismiss' | 'command') => void
  /** Left/Right on the first level; the menu bar moves to its neighbour. */
  onSide?: (dir: 1 | -1) => void
  /** Element that opened the menu; presses on it are not `dismiss`. */
  owner?: Element | null
  /** The menu opens on mouse down, and releasing the same press on an item chooses it. */
  dragSelect?: boolean
}

/** A popup menu with its open submenus. Focus stays where it is; keys are captured while the menu is open. */
export function MenuTree(p: MenuTreeProps) {
  const [levels, setLevels] = useState<Level[]>(() => { const items = tidy(p.items); return [{ items, anchor: p.anchor, active: p.selectFirst ? step(items, -1, 1) : -1, from: -1 }] })
  const now = useRef(levels)
  const popups = useRef<(HTMLDivElement | null)[]>([])
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  // The release of the press that opened the menu must not run the item that happens to be under the pointer.
  const gesture = useRef({ x: NaN, y: NaN, valid: false })
  const update = (next: Level[]) => { now.current = next; setLevels(next) }

  const setActive = (level: number, active: number) => { if (now.current[level] && now.current[level].active !== active) update(now.current.map((l, i) => i === level ? { ...l, active } : l)) }
  const closeBelow = (level: number) => { if (now.current.length > level + 1) update(now.current.slice(0, level + 1)) }
  const openSub = (level: number, index: number, select: boolean) => {
    clearTimeout(timer.current)
    const item = now.current[level]?.items[index]
    const el = popups.current[level]?.querySelector(`[data-index="${index}"]`)
    if (!item?.submenu || item.disabled || !el) return
    const anchor = el.getBoundingClientRect()
    const show = (list: MenuItem[], placeholder?: boolean): Level => {
      const items = list.length ? tidy(list) : [{ label: t('(Empty)'), disabled: true }]
      const next: Level = { items, anchor, active: select && !placeholder ? step(items, -1, 1) : -1, from: index }
      update([...now.current.slice(0, level + 1).map((l, i) => i === level ? { ...l, active: index } : l), next])
      return next
    }
    const sub = typeof item.submenu === 'function' ? item.submenu() : item.submenu
    if (Array.isArray(sub)) { show(sub); return }
    const waiting = show([{ label: t('Loading...'), disabled: true }], true)
    const settle = (items: MenuItem[]) => { if (now.current[level + 1] === waiting) show(items) }
    sub.then(settle, (e: unknown) => settle([{ label: (e instanceof Error ? e.message : String(e)).replaceAll('&', '&&'), disabled: true }]))
  }
  const run = (level: number, index: number, keyboard: boolean) => {
    const item = now.current[level]?.items[index]
    if (!item || item.separator || item.disabled) return
    if (item.submenu) { openSub(level, index, keyboard); return }
    p.onClose('command')
    item.onClick?.()
  }

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    const level = now.current.length - 1
    const { items, active } = now.current[level]!
    clearTimeout(timer.current)
    switch (logicalKey(e.key)) {
      case 'ArrowDown': setActive(level, step(items, active, 1)); return
      case 'ArrowUp': setActive(level, step(items, active, -1)); return
      case 'Home': setActive(level, step(items, -1, 1)); return
      case 'End': setActive(level, step(items, 0, -1)); return
      case 'ArrowRight': if (items[active]?.submenu && !items[active].disabled) openSub(level, active, true); else p.onSide?.(1); return
      case 'ArrowLeft': if (level > 0) closeBelow(level - 1); else p.onSide?.(-1); return
      case 'Enter': run(level, active, true); return
      case 'Escape': if (level > 0) closeBelow(level - 1); else p.onClose('escape'); return
      case 'Alt': case 'F10': case 'Tab': p.onClose('dismiss'); return
    }
    const letter = mnemonicKey(e)
    const hit = letter && !e.ctrlKey && !e.metaKey ? byLetter(items, letter, active) : undefined
    if (!hit) return
    setActive(level, hit.index)
    if (hit.unique) run(level, hit.index, true)
  })
  const dismiss = useEffectEvent(() => p.onClose('dismiss'))
  useEffect(() => {
    const release = captureKeys(e => onKey(e))
    const stop = new AbortController()
    const inside = (target: EventTarget | null) => target instanceof Node && (popups.current.some(m => m?.contains(target)) || p.owner?.contains(target))
    window.addEventListener('pointerdown', e => { if (!inside(e.target)) dismiss() }, { signal: stop.signal, capture: true })
    window.addEventListener('wheel', e => { if (!inside(e.target)) dismiss() }, { signal: stop.signal, capture: true, passive: true })
    window.addEventListener('blur', () => dismiss(), { signal: stop.signal })
    window.addEventListener('resize', () => dismiss(), { signal: stop.signal })
    return () => { release(); stop.abort(); clearTimeout(timer.current) }
  }, [p.owner])

  const hover = (level: number, index: number, e: ReactMouseEvent) => {
    const g = gesture.current
    const a = p.anchor
    if (Number.isNaN(g.x)) { g.x = e.clientX; g.y = e.clientY }
    if (p.dragSelect ? e.clientX < a.left || e.clientX > a.right || e.clientY < a.top || e.clientY > a.bottom : Math.abs(e.clientX - g.x) + Math.abs(e.clientY - g.y) > 3) g.valid = true
    const here = now.current[level]
    if (!here) return
    // On the way into a submenu the pointer may have crossed other items of its parent.
    if (level > 0 && now.current[level - 1]!.active !== here.from) { clearTimeout(timer.current); setActive(level - 1, here.from) }
    if (here.active === index) return
    clearTimeout(timer.current)
    setActive(level, index)
    timer.current = setTimeout(() => { closeBelow(level); if (here.items[index]?.submenu) openSub(level, index, false) }, HOVER_DELAY)
  }
  const leave = (level: number) => {
    clearTimeout(timer.current)
    // The path to an open submenu stays highlighted.
    if (now.current.length === level + 1) setActive(level, -1)
  }
  return createPortal(levels.map((l, i) =>
    <MenuPopup key={i} level={l} sub={i > 0} openIndex={levels[i + 1]?.from ?? -1} ref={el => { popups.current[i] = el }}
      onHover={(index, e) => hover(i, index, e)} onPress={() => { gesture.current.valid = true }} onRelease={index => { if (gesture.current.valid) run(i, index, false) }} onLeave={() => leave(i)} />), document.body)
}

interface PopupProps { level: Level; sub: boolean; openIndex: number; ref: Ref<HTMLDivElement>; onHover: (index: number, e: ReactMouseEvent) => void; onPress: () => void; onRelease: (index: number) => void; onLeave: () => void }
function MenuPopup({ level, sub, openIndex, ref, onHover, onPress, onRelease, onLeave }: PopupProps) {
  const el = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [scrolls, setScrolls] = useState(false)
  useImperativeHandle(ref, () => el.current!)
  useLayoutEffect(() => {
    const box = el.current!
    const { innerWidth: W, innerHeight: H } = window
    const { anchor } = level
    const w = box.offsetWidth
    const h = Math.min(box.offsetHeight, H)
    const rtl = isRtl()
    const right = anchor.right - 3, leftSide = anchor.left + 3 - w
    // Submenus open in reading direction unless there is only room on the other side.
    const beside = rtl ? leftSide >= 0 || right + w > W ? leftSide : right : right + w <= W || leftSide < 0 ? right : leftSide
    const [left, top] = sub
      ? [beside, anchor.top - 3]
      : [rtl ? anchor.right - w : anchor.left, anchor.bottom + h > H && anchor.top - h >= 0 ? anchor.top - h : anchor.bottom]
    box.style.left = `${Math.max(0, Math.min(left, W - w))}px`
    box.style.top = `${Math.max(0, Math.min(top, H - h))}px`
    setScrolls(box.offsetHeight >= H && list.current!.scrollHeight > list.current!.clientHeight)
  }, [level.items, level.anchor, sub])
  useLayoutEffect(() => {
    if (level.active >= 0) list.current!.querySelector(`[data-index="${level.active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [level.active])
  return <div ref={el} className="k-menu" role="menu" onMouseLeave={onLeave} onMouseDown={e => { e.preventDefault(); onPress() }} onContextMenu={e => e.preventDefault()}>
    {scrolls && <ScrollZone dir={-1} list={() => list.current} />}
    <div ref={list} className="k-menu-list">
      {level.items.map((item, i) => item.separator
        ? <div key={i} className="k-menu-sep" role="separator" onMouseMove={e => onHover(-1, e)} />
        : <div key={i} data-index={i} data-id={item.id} className={cx('k-menu-item', i === level.active && 'k-active', item.disabled && 'k-disabled', item.default && 'k-menu-default')}
            role={item.radio ? 'menuitemradio' : item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'} aria-checked={item.checked} aria-disabled={item.disabled} aria-haspopup={item.submenu ? 'menu' : undefined} aria-expanded={item.submenu ? i === openIndex : undefined}
            onMouseMove={e => onHover(i, e)} onMouseUp={() => onRelease(i)}>
          <span className={cx('k-menu-mark', item.icon && item.checked && 'k-pressed')}>
            {item.icon ? <Icon name={item.icon} disabled={item.disabled} /> : item.checked && <Glyph name={item.radio ? 'bullet' : 'check'} />}
          </span>
          <span className="k-label"><LabelText label={item.label ?? ''} /></span>
          <span className="k-menu-key k-label">{item.shortcut}</span>
          <span className="k-menu-arrow">{item.submenu && <Glyph name="right" />}</span>
        </div>)}
    </div>
    {scrolls && <ScrollZone dir={1} list={() => list.current} />}
  </div>
}

function ScrollZone({ dir, list }: { dir: 1 | -1; list: () => HTMLElement | null }) {
  const timer = useRef<ReturnType<typeof setInterval>>(undefined)
  const stop = () => clearInterval(timer.current)
  useEffect(() => stop, [])
  return <div className="k-menu-scroll" onMouseEnter={() => { stop(); timer.current = setInterval(() => list()?.scrollBy(0, dir * 19), 60) }} onMouseLeave={stop}><Glyph name={dir < 0 ? 'up' : 'down'} /></div>
}
