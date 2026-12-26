import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Icon } from '../icons/index.tsx'
import { cx, logicalKey, parseLabel, root } from './dom.ts'
import { LabelText } from './label.tsx'
import type { TabsProps } from './types.ts'

/** Splits tabs into rows of at most `room` px; every row gets at least one tab. */
export function tabRows(widths: number[], room: number): number[][] {
  const rows: number[][] = [[]]
  let used = 0
  widths.forEach((w, i) => {
    if (used + w > room && rows.at(-1)!.length) { rows.push([]); used = 0 }
    rows.at(-1)!.push(i)
    used += w
  })
  return rows
}

export function Tabs(p: TabsProps) {
  const id = useId()
  const strip = useRef<HTMLDivElement>(null)
  const signature = p.tabs.map(x => x.id + x.label + x.icon).join('|')
  const [measured, setMeasured] = useState<{ signature: string; rows: number[][] }>()
  // A changed set of tabs is first rendered in one row, so that every tab exists when it is measured.
  const rows = measured?.signature === signature ? measured.rows : [p.tabs.map((_, i) => i)]
  useLayoutEffect(() => {
    const el = strip.current!
    const update = () => {
      const widths = p.tabs.map(x => el.querySelector<HTMLElement>(`[data-tab="${CSS.escape(x.id)}"] > span`)!.offsetWidth + 14)
      const next = { signature, rows: tabRows(widths, el.clientWidth - 4) }
      setMeasured(old => JSON.stringify(old) === JSON.stringify(next) ? old : next)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [signature])

  const current = p.tabs.findIndex(x => x.id === p.value)
  const select = (i: number, dir: 1 | -1) => {
    const n = p.tabs.length
    for (let k = 0; k < n; k++) {
      const tab = p.tabs[(i + dir * k + n * (k + 1)) % n]!
      if (tab.disabled || p.disabled) continue
      p.onChange(tab.id)
      return tab.id
    }
  }
  const focusTab = (tab: string | undefined) => { if (tab) requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(tab)}"]`)?.focus()) }
  const onStripKey = (e: KeyboardEvent) => {
    const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[logicalKey(e.key)] as 1 | -1 | undefined
    if (move) focusTab(select(current + move, move))
    else if (e.key === 'Home') focusTab(select(0, 1))
    else if (e.key === 'End') focusTab(select(p.tabs.length - 1, -1))
    else return
    e.preventDefault()
  }
  // Ctrl+Tab turns the page from anywhere inside the sheet.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !e.ctrlKey || !['Tab', 'PageDown', 'PageUp'].includes(e.key)) return
    e.preventDefault()
    const back = e.key === 'PageUp' || (e.key === 'Tab' && e.shiftKey)
    select(current + (back ? -1 : 1), back ? -1 : 1)
  }
  // The row with the selected tab always touches the page.
  const front = rows.findIndex(r => r.includes(current))
  const ordered = front < 0 ? rows : [...rows.slice(front + 1), ...rows.slice(0, front + 1)]
  return <div {...root('k-tabs', p)} onKeyDown={onKeyDown}>
    <div className={cx('k-tab-rows', rows.length > 1 && 'k-multirow')} role="tablist" ref={strip} onKeyDown={onStripKey}>
      {ordered.map(row => <div className="k-tab-row" key={row[0]}>
        {row.map(i => {
          const tab = p.tabs[i]
          if (!tab) return null
          const selected = i === current
          const disabled = p.disabled || tab.disabled
          return <div key={tab.id} data-tab={tab.id} id={`${id}-${tab.id}`} role="tab" aria-selected={selected} aria-disabled={disabled} aria-controls={`${id}-page`} tabIndex={selected ? 0 : -1} className={cx('k-tab', selected && 'k-selected', disabled && 'k-disabled')}
            data-mnemonic={parseLabel(tab.label).key} onMouseDown={e => { if (e.button === 0 && !selected) { e.preventDefault(); if (!disabled) p.onChange(tab.id) } }} onClick={() => { if (!selected && !disabled) p.onChange(tab.id) }}>
            <span>{tab.icon && <Icon name={tab.icon} disabled={disabled} />}<span className="k-label k-focus"><LabelText label={tab.label} /></span></span>
          </div>
        })}
      </div>)}
    </div>
    <div className="k-tab-page" id={`${id}-page`} role="tabpanel" aria-labelledby={`${id}-${p.value}`}>{p.children}</div>
  </div>
}
