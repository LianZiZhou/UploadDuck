import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, DragEvent, KeyboardEvent, MouseEvent } from 'react'
import { flushSync } from 'react-dom'
import { clamp, cx, isMac, isRtl, logicalKey, root } from './dom.ts'
import { setDragImage, trackBand } from './listdrag.ts'
import { ListHeader } from './listheader.tsx'
import { Row } from './listrow.tsx'
import type { RowProps } from './listrow.tsx'
import { createIndex, insertBefore, nodeText, sameKeys, textWeight, treeLines, typeAhead } from './listview-model.ts'
import type { Column, ListViewProps } from './types.ts'

const HEADER = 18
/** Rows are rendered in blocks so that most scroll events change nothing. */
const BLOCK = 8
const INTERACTIVE = 'button,input,select,textarea,a,label,[data-interactive],[role="slider"],[role="combobox"]'
const NONE: ReadonlySet<string> = new Set()

interface Drop { row?: number; insert?: number }
interface Press { index: number; deferred?: 'single' | 'toggle' | 'rename' }

export function ListView<R>(p: ListViewProps<R>) {
  const id = useId()
  const scroller = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const band = useRef<HTMLDivElement>(null)
  const { rows, columns, rowKey, tree } = p
  const h = p.rowHeight ?? 17
  const headerHeight = p.headerHidden ? 0 : HEADER
  const multiple = p.multiple === true

  // Rows ---------------------------------------------------------------------------------------------------------
  const indexOf = useMemo(() => createIndex(rows, rowKey), [rows])
  const isTree = !!tree
  const lines = useMemo(() => tree ? treeLines(rows, tree.level) : undefined, [rows, isTree])
  const keyAt = (i: number) => rowKey(rows[i]!)
  const [view, setView] = useState({ from: 0, to: 60 })
  const measureView = useEffectEvent((sync: boolean) => {
    const el = scroller.current!
    const from = Math.max(0, (Math.floor(el.scrollTop / h / BLOCK) - 2) * BLOCK)
    const to = (Math.ceil((el.scrollTop + el.clientHeight) / h / BLOCK) + 2) * BLOCK
    if (from === view.from && to === view.to) return
    // Rendering inside the scroll event keeps rows and scroll position in the same frame.
    if (sync) flushSync(() => setView({ from, to })); else setView({ from, to })
  })
  useLayoutEffect(() => {
    measureView(false)
    const observer = new ResizeObserver(() => measureView(false))
    observer.observe(scroller.current!)
    return () => observer.disconnect()
  }, [h])

  // Focused item, anchor and selection ---------------------------------------------------------------------------
  const [focusKey, setFocusKey] = useState<string | undefined>(() => p.selection.values().next().value)
  const focusIndex = indexOf(focusKey)
  const lastFocus = useRef(0)
  const anchor = useRef(focusKey)
  const own = useRef<ReadonlySet<string>>(p.selection)
  const reveal = useRef(focusKey)
  const previous = useRef({ rows, keys: [] as string[] })
  const select = (keys: Set<string>) => { if (sameKeys(keys, p.selection)) return; own.current = keys; p.onSelectionChange(keys) }
  const range = (a: number, b: number, base: ReadonlySet<string> = NONE) => {
    const keys = new Set(base)
    for (let i = Math.max(0, Math.min(a, b)); i <= Math.max(a, b) && i < rows.length; i++) keys.add(keyAt(i))
    return keys
  }
  const ensureVisible = (i: number) => {
    const el = scroller.current!
    const room = el.clientHeight - headerHeight
    if (i * h < el.scrollTop) el.scrollTop = i * h
    else if ((i + 1) * h > el.scrollTop + room) el.scrollTop = Math.min(i * h, (i + 1) * h - room)
  }
  // Runs before the next effect, whose choice of the focused row has priority.
  useLayoutEffect(() => {
    const old = previous.current
    if (old.rows !== rows) {
      const replaced = old.keys.length > 0 && indexOf(focusKey) < 0 && !old.keys.some(k => indexOf(k) >= 0)
      if (replaced) {
        // Another folder: start at the top.
        scroller.current!.scrollTop = 0
        lastFocus.current = 0
        if (!p.selection.has(focusKey ?? '')) setFocusKey(undefined)
      } else if (focusKey !== undefined && focusIndex < 0 && rows.length && !p.selection.has(focusKey)) setFocusKey(keyAt(Math.min(lastFocus.current, rows.length - 1)))
    }
    if (focusIndex >= 0) lastFocus.current = focusIndex
    previous.current = { rows, keys: rows.slice(view.from, view.to).map(rowKey) }
  }, [rows, focusKey, view])
  // The parent selected something itself, for example a new folder: show it and continue from there.
  useLayoutEffect(() => {
    if (sameKeys(p.selection, own.current)) return
    own.current = p.selection
    const [first] = p.selection
    if (first === undefined || (focusKey !== undefined && p.selection.has(focusKey))) return
    setFocusKey(first)
    anchor.current = first
    reveal.current = first
  }, [p.selection])
  useLayoutEffect(() => {
    const at = indexOf(reveal.current)
    if (at < 0) return
    reveal.current = undefined
    ensureVisible(at)
  })

  const moveTo = (i: number, e: { shiftKey: boolean; ctrlKey: boolean }) => {
    if (!rows.length) return
    const at = clamp(i, 0, rows.length - 1)
    const key = keyAt(at)
    setFocusKey(key)
    ensureVisible(at)
    if (multiple && e.shiftKey) {
      const from = indexOf(anchor.current)
      select(range(from < 0 ? at : from, at, e.ctrlKey ? p.selection : NONE))
    } else if (!multiple || !e.ctrlKey) { anchor.current = key; select(new Set([key])) }
  }

  // Columns ------------------------------------------------------------------------------------------------------
  // A resized column keeps its width until the parent supplies another one.
  const [sized, setSized] = useState<Record<string, { width: number; from: number }>>({})
  const widths = columns.map(c => sized[c.id]?.from === c.width ? sized[c.id]!.width : c.width)
  const total = widths.reduce((a, b) => a + b, 0)
  const vars: Record<string, string> = { '--total': `${total}px` }
  widths.forEach((w, i) => { vars[`--w${i}`] = `${w}px` })
  const setWidth = (index: number, width: number | undefined, done: boolean) => {
    const next = width ?? widths[index]!
    // While dragging only the CSS variables change, no row renders again.
    scroller.current!.style.setProperty(`--w${index}`, `${next}px`)
    scroller.current!.style.setProperty('--total', `${total - widths[index]! + next}px`)
    if (!done || width === undefined) return
    setSized({ ...sized, [columns[index]!.id]: { width, from: columns[index]!.width } })
    p.onColumnsChange?.(columns.map((c, i) => ({ id: c.id, width: i === index ? width : widths[i]! })))
  }
  const autosize = (index: number) => {
    const column = columns[index]!
    const context = document.createElement('canvas').getContext('2d')!
    context.font = getComputedStyle(scroller.current!).font
    const width = (s: string) => context.measureText(s).width
    // Measuring is slow, so only the longest texts are measured.
    const indent = (r: R) => index ? 0 : (tree ? (tree.level(r) + 1) * 19 : 0) + (p.icon?.(r) ? 17 : 0)
    const longest = rows.map(r => { const text = nodeText(column.render(r)); const pad = indent(r); return { text, pad, weight: textWeight(text) * 6 + pad } }).sort((a, b) => b.weight - a.weight).slice(0, 200)
    let best = width(column.label) + 16
    for (const l of longest) best = Math.max(best, width(l.text) + l.pad + (index ? 16 : 10))
    const probe = document.createRange()
    for (const cell of canvas.current!.querySelectorAll(`.k-cell:nth-child(${index + 1})`)) { probe.selectNodeContents(cell); best = Math.max(best, probe.getBoundingClientRect().width + (index ? 13 : 5)) }
    setWidth(index, Math.max(column.minWidth ?? 20, Math.ceil(best)), true)
  }
  const onMove = p.onColumnsChange && ((from: number, to: number) => {
    const order = columns.map((c, i) => ({ id: c.id, width: widths[i]! }))
    const [moved] = order.splice(from, 1)
    order.splice(to > from ? to - 1 : to, 0, moved!)
    p.onColumnsChange!(order)
  })

  // Keyboard -----------------------------------------------------------------------------------------------------
  const typed = useRef({ text: '', at: 0 })
  const rowText = (r: R) => { const c = columns.find(x => x.editText); return c ? c.editText!(r) : columns[0] ? nodeText(columns[0].render(r)) : '' }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    clearTimeout(rename.current)
    if (e.target !== e.currentTarget || p.disabled) return
    p.onKeyDown?.(e)
    if (e.defaultPrevented || e.altKey || e.nativeEvent.isComposing) return
    const at = focusIndex
    const row = rows[at]
    const el = scroller.current!
    const page = Math.max(1, Math.floor((el.clientHeight - headerHeight) / h))
    const top = Math.ceil(el.scrollTop / h)
    const toggleKey = isMac() ? e.metaKey : e.ctrlKey
    if (e.metaKey && !isMac()) return
    // Without a tree the arrows scroll and keep their direction.
    switch (tree ? logicalKey(e.key) : e.key) {
      case 'ArrowDown': moveTo(at + 1, e); break
      case 'ArrowUp': moveTo(at < 0 ? 0 : at - 1, e); break
      case 'Home': moveTo(0, e); break
      case 'End': moveTo(rows.length - 1, e); break
      case 'PageDown': moveTo(at < top + page - 1 && at >= top ? top + page - 1 : Math.max(at, 0) + page - 1, e); break
      case 'PageUp': moveTo(at > top && at < top + page ? top : at - page + 1, e); break
      case 'ArrowRight':
        if (tree && row && tree.expandable(row)) { if (!tree.expanded(row)) tree.onToggle(row, true); else if (rows[at + 1] && tree.level(rows[at + 1]!) > tree.level(row)) moveTo(at + 1, e) } else if (!tree) el.scrollLeft += 20
        break
      case 'ArrowLeft':
        if (!tree) el.scrollLeft -= 20
        else if (row && tree.expandable(row) && tree.expanded(row)) tree.onToggle(row, false)
        else if (row) { const level = tree.level(row); for (let i = at - 1; i >= 0; i--) if (tree.level(rows[i]!) < level) { moveTo(i, e); break } }
        break
      case 'Enter': if (!row || !p.onActivate) return; p.onActivate(row); break
      case ' ': {
        if (typed.current.text && performance.now() - typed.current.at < 1000) { search(' '); break }
        const i = Math.max(0, at)
        if (!rows[i]) return
        const key = keyAt(i)
        setFocusKey(key)
        anchor.current = key
        if (multiple && toggleKey) { const next = new Set(p.selection); if (!next.delete(key)) next.add(key); select(next) } else select(new Set([key]))
        break
      }
      default:
        if (toggleKey && e.key.toLowerCase() === 'a' && !e.shiftKey) { if (!multiple) return; select(range(0, rows.length - 1)); break }
        if (e.ctrlKey && e.code === 'NumpadAdd') { columns.forEach((_, i) => autosize(i)); break }
        if (tree && row && (e.code === 'NumpadAdd' || e.code === 'NumpadSubtract')) { const open = e.code === 'NumpadAdd'; if (tree.expandable(row) && tree.expanded(row) !== open) tree.onToggle(row, open); break }
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey) return
        search(e.key.toLowerCase())
    }
    e.preventDefault()
  }
  const search = (letter: string) => {
    const now = performance.now()
    const text = now - typed.current.at < 1000 ? typed.current.text + letter : letter
    typed.current = { text, at: now }
    const hit = typeAhead(rows.length, i => rowText(rows[i]!), text, focusIndex)
    if (hit >= 0) moveTo(hit, { shiftKey: false, ctrlKey: false })
  }

  // Mouse --------------------------------------------------------------------------------------------------------
  const press = useRef<Press>(undefined)
  // A second, slow click on the name renames: it acts like the F2 key.
  const rename = useRef<ReturnType<typeof setTimeout>>(undefined)
  const pressF2 = () => { if (document.activeElement === scroller.current) scroller.current!.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key: 'F2', code: 'F2', bubbles: true, cancelable: true })) }
  useEffect(() => () => clearTimeout(rename.current), [])
  const rowFrom = (target: EventTarget | null) => { const el = (target as Element | null)?.closest?.<HTMLElement>('[data-row]'); return el && canvas.current!.contains(el) ? el : undefined }
  const indexFrom = (target: EventTarget | null) => Number(rowFrom(target)?.dataset.row ?? -1)
  const canDrag = !!(p.onDragStart || p.reorderable)
  const onScrollBar = (e: MouseEvent) => { const el = scroller.current!; const b = el.getBoundingClientRect(); return (isRtl() ? e.clientX < b.right - el.clientWidth : e.clientX >= b.left + el.clientWidth) || e.clientY >= b.top + el.clientHeight }
  const onMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    clearTimeout(rename.current)
    const target = e.target as Element
    if (p.disabled || e.button > 2 || target.closest('.k-head') || onScrollBar(e)) return
    const el = rowFrom(target)
    const i = indexFrom(target)
    const toggle = target.closest('.k-toggle')
    if (toggle) { e.preventDefault(); scroller.current!.focus({ preventScroll: true }); if (e.button === 0) tree!.onToggle(rows[i]!, !tree!.expanded(rows[i]!)); return }
    if (el && target.closest(INTERACTIVE)) { el.draggable = false; return }
    const ctrl = multiple && (isMac() ? e.metaKey : e.ctrlKey)
    const shift = multiple && e.shiftKey
    if (!el) {
      if (e.button !== 0 || (!ctrl && !shift)) select(new Set())
      if (e.button === 0 && multiple) startBand(e, ctrl, shift)
      return
    }
    const key = keyAt(i)
    const selected = p.selection.has(key)
    setFocusKey(key)
    if (e.button !== 0) { if (!selected) { anchor.current = key; select(new Set([key])) } return }
    press.current = { index: i }
    const from = indexOf(anchor.current)
    if (shift && from >= 0) select(range(from, i, ctrl ? p.selection : NONE))
    else {
      anchor.current = key
      if (ctrl) { if (selected) press.current.deferred = 'toggle'; else select(new Set(p.selection).add(key)) }
      else if (!selected) select(new Set([key]))
      else if (p.selection.size > 1) press.current.deferred = 'single'
      else if (!shift && i === focusIndex && document.activeElement === scroller.current && target.closest('.k-first > .k-cell-text')) press.current.deferred = 'rename'
    }
    // The label or a selected row can be dragged; from other cells the mouse draws a selection rectangle.
    el.draggable = canDrag && (selected || !multiple || !!target.closest('.k-first > .k-cell-text, .k-first > .k-icon'))
    if (!el.draggable && multiple) startBand(e, ctrl, shift)
  }
  const onMouseUp = (e: MouseEvent) => {
    const down = press.current
    press.current = undefined
    if (!down?.deferred || e.button !== 0 || indexFrom(e.target) !== down.index || !rows[down.index]) return
    const key = keyAt(down.index)
    if (down.deferred === 'rename') { if (columns[0]?.editText && p.onEditEnd) rename.current = setTimeout(pressF2, 500) }
    else if (down.deferred === 'single') select(new Set([key]))
    else { const next = new Set(p.selection); next.delete(key); select(next) }
  }
  const bandSelect = useEffectEvent((first: number, last: number, base: ReadonlySet<string>, invert: boolean) => {
    const hit = last < first ? new Set<string>() : range(first, last)
    if (!invert) { for (const k of base) hit.add(k); select(hit); return }
    const next = new Set(base)
    for (const k of hit) if (!next.delete(k)) next.add(k)
    select(next)
  })
  const stopBand = useRef<() => void>(undefined)
  useEffect(() => () => stopBand.current?.(), [])
  const startBand = (e: MouseEvent, ctrl: boolean, shift: boolean) => {
    const base = ctrl || shift ? p.selection : NONE
    stopBand.current = trackBand(e, {
      scroller: scroller.current!, canvas: canvas.current!, box: band.current!, headerHeight, rowHeight: h, rowWidth: p.headerHidden ? Infinity : total,
      onStart: () => { press.current = undefined },
      onRange: (first, last) => bandSelect(first, last, base, ctrl),
      onCancel: () => bandSelect(0, -1, base, false),
    })
  }
  const onDoubleClick = (e: MouseEvent) => {
    clearTimeout(rename.current)
    const target = e.target as Element
    const row = rows[indexFrom(target)]
    if (p.disabled || !row || e.button !== 0 || target.closest(INTERACTIVE) || target.closest('.k-toggle')) return
    if (p.onActivate) p.onActivate(row)
    else if (tree?.expandable(row)) tree.onToggle(row, !tree.expanded(row))
  }
  const onContextMenu = (e: MouseEvent) => {
    if ((e.target as Element).closest('input,textarea')) return
    e.preventDefault()
    if (p.disabled) return
    const { pointerType } = e.nativeEvent as globalThis.PointerEvent
    if (pointerType || e.button === 2) { p.onContextMenu?.(e, rows[indexFrom(e.target)]); return }
    // Menu key or Shift+F10: open at the focused item.
    const box = (focusIndex >= 0 ? canvas.current!.querySelector(`[data-row="${focusIndex}"] > .k-first`) : null)?.getBoundingClientRect()
    const area = scroller.current!.getBoundingClientRect()
    const at = box ? { clientX: box.left + Math.min(40, box.width / 2), clientY: box.bottom } : { clientX: area.left + 8, clientY: area.top + headerHeight + 8 }
    ;(box ? canvas.current!.querySelector(`[data-row="${focusIndex}"]`)! : canvas.current!).dispatchEvent(new globalThis.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, ...at }))
  }

  // Drag and drop ------------------------------------------------------------------------------------------------
  const [drop, setDrop] = useState<Drop>()
  const [source, setSource] = useState<number>()
  const dragged = useRef<string[]>(undefined)
  const spring = useRef<{ key?: string; timer?: ReturnType<typeof setTimeout> }>({})
  const lastScroll = useRef(0)
  const expandHovered = useEffectEvent((key: string) => {
    const row = rows[indexOf(key)]
    if (row && tree?.expandable(row) && !tree.expanded(row)) tree.onToggle(row, true)
  })
  const showDrop = (next: Drop | undefined) => setDrop(old => !old === !next && old?.row === next?.row && old?.insert === next?.insert ? old : next)
  const endDrag = () => { showDrop(undefined); clearTimeout(spring.current.timer); spring.current = {} }
  useEffect(() => () => clearTimeout(spring.current.timer), [])
  const onDragStart = (e: DragEvent) => {
    const i = indexFrom(e.target)
    if (i < 0 || !canDrag) return
    press.current = undefined
    const key = keyAt(i)
    const picked = p.selection.has(key) ? rows.filter(r => p.selection.has(rowKey(r))) : [rows[i]!]
    dragged.current = picked.map(rowKey)
    setSource(i)
    e.dataTransfer.effectAllowed = 'all'
    if (p.reorderable) e.dataTransfer.setData('application/x-uploadduck-rows', '')
    setDragImage(e, canvas.current!)
    p.onDragStart?.(picked, e)
    if (e.defaultPrevented) { dragged.current = undefined; setSource(undefined) }
  }
  const onDragOver = (e: DragEvent) => {
    const el = scroller.current!
    const area = el.getBoundingClientRect()
    const y = e.clientY - area.top
    if (e.timeStamp - lastScroll.current > 60) {
      const dir = y < headerHeight + 14 ? -1 : y > el.clientHeight - 14 ? 1 : 0
      if (dir) { lastScroll.current = e.timeStamp; el.scrollTop += dir * h }
    }
    const at = (y - headerHeight + el.scrollTop) / h
    if (p.reorderable && dragged.current) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      showDrop({ insert: clamp(Math.round(at), 0, rows.length) })
      return
    }
    const inside = p.headerHidden || (isRtl() ? area.right - e.clientX - el.scrollLeft : e.clientX - area.left + el.scrollLeft) < total
    const row = inside && at >= 0 ? rows[Math.floor(at)] : undefined
    const key = row && rowKey(row)
    if (spring.current.key !== key) {
      clearTimeout(spring.current.timer)
      spring.current = { key, ...(key !== undefined && p.springLoadDelay && { timer: setTimeout(expandHovered, p.springLoadDelay, key) }) }
    }
    const effect = p.onDragOver?.(row, e) ?? 'none'
    if (effect === 'none') { e.dataTransfer.dropEffect = 'none'; showDrop(undefined); return }
    e.preventDefault()
    e.dataTransfer.dropEffect = effect
    showDrop(row ? { row: Math.floor(at) } : {})
  }
  const onDrop = (e: DragEvent) => {
    const target = drop
    endDrag()
    if (!target) return
    e.preventDefault()
    if (target.insert !== undefined) {
      const keys = dragged.current!
      p.reorderable!.onReorder(keys, insertBefore(rows, rowKey, target.insert, new Set(keys)))
    } else p.onDrop?.(target.row === undefined ? undefined : rows[target.row], e)
  }

  // Inline edit --------------------------------------------------------------------------------------------------
  const editIndex = p.editing ? indexOf(p.editing.key) : -1
  useLayoutEffect(() => { if (editIndex >= 0) ensureVisible(editIndex) }, [p.editing?.key, editIndex >= 0])
  const endEdit = useEffectEvent((key: string, text: string | undefined, refocus: boolean) => {
    const row = rows[indexOf(key)]
    if (refocus) scroller.current!.focus({ preventScroll: true })
    if (row) p.onEditEnd?.(row, text)
  })
  const [finishEdit] = useState(() => (key: string, text: string | undefined, refocus: boolean) => endEdit(key, text, refocus))

  useEffect(() => { if (p.autoFocus && !scroller.current!.contains(document.activeElement)) scroller.current!.focus({ preventScroll: true }) }, [])

  const visible: number[] = []
  const to = Math.min(view.to, rows.length)
  for (let i = view.from; i < to; i++) visible.push(i)
  // The dragged and the edited row must stay in the document even when scrolled away.
  for (const i of [source, editIndex]) if (i !== undefined && i >= 0 && i < rows.length && (i < view.from || i >= to)) visible.push(i)
  const shownFocus = focusIndex < 0 ? 0 : focusIndex
  return <div {...root(cx('k-list', p.disabled && 'k-disabled'), p)}>
    <div ref={scroller} className={cx('k-list-scroll', p.headerHidden && 'k-headless')} style={vars as CSSProperties} tabIndex={p.disabled ? -1 : 0} role={tree ? 'treegrid' : 'grid'} aria-rowcount={rows.length} aria-colcount={columns.length} aria-multiselectable={multiple} aria-disabled={p.disabled}
      aria-activedescendant={rows[shownFocus] ? `${id}-${shownFocus}` : undefined} onScroll={() => measureView(true)} onKeyDown={onKeyDown} onMouseDown={onMouseDown} onMouseUp={onMouseUp} onDoubleClick={onDoubleClick} onContextMenu={onContextMenu}
      onDragStart={onDragStart} onDragOver={onDragOver} onDrop={onDrop} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) endDrag() }} onDragEnd={() => { endDrag(); dragged.current = undefined; setSource(undefined) }}>
      {!p.headerHidden && <ListHeader columns={columns.map((c, i) => ({ ...c, width: widths[i]! }))} sort={p.sort} onSort={p.onSortChange && (column => p.onSortChange!({ column, ascending: p.sort?.column === column ? !p.sort.ascending : true }))} onResize={setWidth} onAutosize={autosize} onMove={onMove} pinned={tree || p.icon ? 1 : 0} onContextMenu={p.onHeaderContextMenu} />}
      <div ref={canvas} className="k-list-canvas" style={{ height: rows.length * h }}>
        {visible.map(i => {
          const row = rows[i]!
          const key = rowKey(row)
          const editing = i === editIndex ? p.editing!.column : undefined
          return <Row key={key} id={`${id}-${i}`} rowKey={key} row={row} index={i} height={h} columns={columns as Column<unknown>[]} icon={p.icon as RowProps['icon']} className={p.rowClassName?.(row)} selected={p.selection.has(key)} focused={i === shownFocus} drop={drop?.row === i}
            editing={editing} onEdit={finishEdit} {...(tree && { level: tree.level(row), lines: lines![i], expanded: tree.expandable(row) ? tree.expanded(row) : undefined })} />
        })}
        {drop?.insert !== undefined && <div className="k-insert" style={{ top: clamp(drop.insert * h, 2, Math.max(2, rows.length * h - 2)) }} />}
        <div ref={band} className="k-marquee-box" style={{ display: 'none' }} />
      </div>
      {!rows.length && p.emptyText && <div className="k-list-empty">{p.emptyText}</div>}
    </div>
  </div>
}
