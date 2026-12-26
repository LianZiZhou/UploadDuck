import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { cx, logicalKey, mnemonicKey, parseLabel, root } from './dom.ts'
import { LabelText } from './label.tsx'
import { MenuTree } from './menu.tsx'
import type { Anchor } from './menu.tsx'
import { captureKeys, registerMenuBar } from './runtime.ts'
import type { MenuBarProps, MenuItem } from './types.ts'

/** `at` is the highlighted menu; `open` is set while it is dropped down. */
interface Mode { at: number; open?: { items: MenuItem[]; anchor: Anchor; owner: Element }; keyboard?: boolean }

export function MenuBar(p: MenuBarProps) {
  const [mode, setMode] = useState<Mode>()
  const bar = useRef<HTMLDivElement>(null)
  const count = p.menus.length
  const open = (at: number, keyboard: boolean) => {
    const { items } = p.menus[at]!
    setMode({ at, keyboard, open: { items: typeof items === 'function' ? items() : items, anchor: bar.current!.children[at]!.getBoundingClientRect(), owner: bar.current! } })
  }
  const byKey = (key: string) => p.menus.findIndex(m => parseLabel(m.label).key === key)

  const activate = useEffectEvent(() => { if (count) setMode({ at: 0 }) })
  const mnemonic = useEffectEvent((key: string) => { const at = byKey(key); if (at >= 0) open(at, true); return at >= 0 })
  useEffect(() => registerMenuBar({ activate: () => activate(), mnemonic: key => mnemonic(key) }), [])

  // Alt or F10 highlights the first menu without dropping it down.
  const waiting = mode !== undefined && !mode.open
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    const { at } = mode!
    switch (logicalKey(e.key)) {
      case 'ArrowRight': setMode({ at: (at + 1) % count }); return
      case 'ArrowLeft': setMode({ at: (at - 1 + count) % count }); return
      case 'ArrowDown': case 'ArrowUp': case 'Enter': open(at, true); return
      case 'Escape': case 'Alt': case 'F10': case 'Tab': setMode(undefined); return
    }
    const key = mnemonicKey(e)
    const hit = key ? byKey(key) : -1
    if (hit >= 0) open(hit, true)
  })
  useEffect(() => {
    if (!waiting) return
    const release = captureKeys(e => onKey(e))
    const leave = () => setMode(undefined)
    window.addEventListener('pointerdown', leave, true)
    window.addEventListener('blur', leave)
    return () => { release(); window.removeEventListener('pointerdown', leave, true); window.removeEventListener('blur', leave) }
  }, [waiting])

  return <div {...root('k-menubar', p)} ref={bar} role="menubar">
    {p.menus.map((m, i) => <div key={m.id} role="menuitem" aria-haspopup="menu" aria-expanded={mode?.at === i && !!mode.open} className={cx('k-menubar-item', mode?.at === i && 'k-active', mode?.at === i && mode.open && 'k-open')}
      onMouseDown={e => { if (e.button !== 0) return; e.preventDefault(); if (mode?.open && mode.at === i) setMode(undefined); else open(i, false) }}
      onMouseEnter={() => { if (mode?.open && mode.at !== i) open(i, false) }}>
      <span className="k-label"><LabelText label={m.label} /></span>
    </div>)}
    {mode?.open && <MenuTree key={mode.at} {...mode.open} selectFirst={mode.keyboard} dragSelect
      onSide={dir => open((mode.at + dir + count) % count, true)}
      onClose={reason => setMode(reason === 'escape' ? { at: mode.at } : undefined)} />}
  </div>
}
