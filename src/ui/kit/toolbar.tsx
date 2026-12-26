import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import { Icon } from '../icons/index.tsx'
import { cx, logicalKey, parseLabel, plain, root } from './dom.ts'
import { Glyph } from './glyph.tsx'
import { LabelText } from './label.tsx'
import { MenuTree } from './menu.tsx'
import type { Anchor } from './menu.tsx'
import type { MenuItem, ToolbarItem, ToolbarProps } from './types.ts'

interface Drop { id: string; items: MenuItem[]; anchor: Anchor; owner: Element }
const CHEVRON = 'k-overflow'
const resolve = (menu: ToolbarItem['menu']): MenuItem[] => typeof menu === 'function' ? menu() : menu ?? []

export function Toolbar(p: ToolbarProps) {
  const bar = useRef<HTMLDivElement>(null)
  const [drop, setDrop] = useState<Drop>()
  const fit = useFit(bar, p)
  const shown = p.items.slice(0, fit)
  const hidden = p.items.slice(fit)
  const openMenu = (id: string, items: MenuItem[]) => {
    if (drop?.id === id) { setDrop(undefined); return }
    const owner = bar.current!.querySelector(`[data-item="${CSS.escape(id)}"]`)!
    setDrop({ id, items, owner, anchor: owner.getBoundingClientRect() })
  }
  // One tab stop; the arrow keys walk through the buttons.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...bar.current!.querySelectorAll<HTMLButtonElement>('button.k-tool:not(:disabled)')]
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (at < 0) return
    const id = buttons[at]!.closest<HTMLElement>('[data-item]')!.dataset.item!
    const item = p.items.find(i => i.id === id)
    const key = logicalKey(e.key)
    if (key === 'ArrowDown' && item?.menu) openMenu(id, resolve(item.menu))
    else if (key === 'ArrowRight' || key === 'ArrowLeft') buttons[(at + (key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]!.focus()
    else return
    e.preventDefault()
  }
  const firstButton = shown.find(i => (i.kind ?? 'button') === 'button' && !i.disabled)?.id
  return <div {...root(cx('k-toolbar', p.labels && 'k-labels'), p)} ref={bar} role="toolbar" onKeyDown={onKeyDown} onContextMenu={p.onContextMenu}>
    {shown.map(item => <ToolItem key={item.id} item={item} tabStop={item.id === firstButton} labels={p.labels} iconSize={p.iconSize ?? 16} disabled={p.disabled} open={drop?.id === item.id} onMenu={() => openMenu(item.id, resolve(item.menu))} />)}
    {hidden.some(i => i.kind !== 'separator' && i.kind !== 'space') && <div className="k-tool-group k-tool-overflow" data-item={CHEVRON}>
      <button type="button" className={cx('k-tool', drop?.id === CHEVRON && 'k-pressed')} tabIndex={-1} aria-haspopup="menu" onMouseDown={e => { e.preventDefault(); if (e.button === 0) openMenu(CHEVRON, overflowMenu(hidden)) }}><Glyph name="chevron" /></button>
    </div>}
    {drop && <MenuTree key={drop.id} items={drop.items} anchor={drop.anchor} owner={drop.owner} dragSelect onClose={() => setDrop(undefined)} />}
  </div>
}

function ToolItem({ item, tabStop, labels, iconSize, disabled, open, onMenu }: { item: ToolbarItem; tabStop: boolean; labels?: boolean; iconSize: 16 | 24 | 32; disabled?: boolean; open: boolean; onMenu: () => void }) {
  if (item.kind === 'separator') return <div className="k-tool-sep" role="separator" data-item={item.id} />
  if (item.kind === 'space') return <div className="k-tool-space" data-item={item.id} />
  if (item.kind === 'custom') return <div className="k-tool-custom" data-item={item.id} data-tip={item.tooltip}>{item.render?.()}</div>
  const off = disabled || item.disabled
  const dropOnly = !!item.menu && !item.onClick
  const text = item.label && plain(item.label)
  const press = (e: React.MouseEvent) => { e.preventDefault(); if (e.button === 0) onMenu() }
  return <div className="k-tool-group" data-item={item.id} data-tip={item.tooltip ?? (labels ? undefined : text)}>
    {/* Tool buttons act on the focused view and therefore never take the focus with the mouse. */}
    <button type="button" className={cx('k-tool', (item.pressed || (dropOnly && open)) && 'k-pressed')} tabIndex={tabStop ? 0 : -1} disabled={off} aria-label={labels ? undefined : text ?? item.tooltip} aria-pressed={item.pressed} aria-haspopup={dropOnly ? 'menu' : undefined}
      data-mnemonic={labels && item.label ? parseLabel(item.label).key : undefined} onMouseDown={dropOnly ? press : e => e.preventDefault()} onClick={e => { if (!dropOnly) item.onClick?.(); else if (e.detail === 0) onMenu() }}>
      {item.icon && <Icon name={item.icon} size={iconSize} disabled={off} />}
      {(labels || !item.icon) && item.label ? <span className="k-label"><LabelText label={item.label} />{dropOnly && <Glyph name="spinDown" />}</span> : dropOnly && <Glyph name="spinDown" />}
    </button>
    {item.menu && !dropOnly && <button type="button" className={cx('k-tool k-tool-arrow', open && 'k-pressed')} tabIndex={-1} disabled={off} aria-haspopup="menu" aria-label={text} onMouseDown={press}><Glyph name="spinDown" /></button>}
  </div>
}

/** Items that do not fit are offered in the menu of the » button. */
function overflowMenu(items: ToolbarItem[]): MenuItem[] {
  return items.flatMap((i): MenuItem[] => {
    if (i.kind === 'separator') return [{ separator: true }]
    if (i.kind === 'space' || i.kind === 'custom') return []
    return [{ id: i.id, label: i.label ?? i.tooltip ?? '', icon: i.icon, disabled: i.disabled, checked: i.pressed, ...(i.menu ? { submenu: i.menu } : { onClick: i.onClick }) }]
  })
}

/** Number of items that fit into the width of the bar. */
function useFit(bar: RefObject<HTMLDivElement | null>, p: ToolbarProps): number {
  const [fit, setFit] = useState(Infinity)
  const widths = useRef(new Map<string, number>())
  const signature = p.items.map(i => `${i.id}:${i.kind}:${i.label}:${!!i.menu}`).join('|') + p.labels + p.iconSize
  const measured = useRef('')
  useLayoutEffect(() => {
    const el = bar.current!
    if (measured.current !== signature) {
      // A changed set of buttons is laid out completely once to learn the widths.
      if (fit !== Infinity) { setFit(Infinity); return }
      measured.current = signature
      widths.current = new Map([...el.children].map(c => [(c as HTMLElement).dataset.item!, c.classList.contains('k-tool-space') ? 0 : (c as HTMLElement).offsetWidth]))
    }
    const update = () => {
      const room = el.clientWidth - 6
      const all = p.items.map(i => widths.current.get(i.id) ?? 0)
      const total = all.reduce((a, b) => a + b, 0)
      let used = 0
      let n = all.length
      if (total > room) { n = 0; while (n < all.length && used + all[n]! <= room - 18) used += all[n++]! }
      setFit(n >= p.items.length ? Infinity : n)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [signature, fit === Infinity])
  return fit
}
