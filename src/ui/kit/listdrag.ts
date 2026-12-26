import type { DragEvent } from 'react'
import { clamp, isRtl } from './dom.ts'

export interface BandOptions {
  scroller: HTMLElement
  canvas: HTMLElement
  /** Element that shows the rectangle. */
  box: HTMLElement
  headerHeight: number
  rowHeight: number
  /** A rectangle completely beside the rows touches none of them. */
  rowWidth: number
  onStart: () => void
  /** Rows covered by the rectangle; `last < first` = none. Called when the range changes. */
  onRange: (first: number, last: number) => void
  onCancel: () => void
}
/** Draws a selection rectangle until the button is released; returns a function that aborts it. */
export function trackBand(e: { clientX: number; clientY: number }, o: BandOptions): () => void {
  const origin = o.canvas.getBoundingClientRect()
  const start = { x: e.clientX - origin.left, y: e.clientY - origin.top }
  let pointer = { x: e.clientX, y: e.clientY }
  let active = false
  let shown = ''
  let frame = 0
  const stop = new AbortController()
  const update = () => {
    const view = o.scroller.getBoundingClientRect()
    const area = o.canvas.getBoundingClientRect()
    const x = clamp(pointer.x, view.left, view.left + o.scroller.clientWidth) - area.left
    const y = clamp(pointer.y, view.top + o.headerHeight, view.top + o.scroller.clientHeight) - area.top
    const [left, right, top, bottom] = [Math.min(x, start.x), Math.max(x, start.x), Math.min(y, start.y), Math.max(y, start.y)]
    Object.assign(o.box.style, { display: 'block', left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` })
    const first = Math.floor(top / o.rowHeight)
    const beside = isRtl() ? right <= area.width - o.rowWidth : left >= o.rowWidth
    const last = beside ? -1 : Math.floor(bottom / o.rowHeight)
    if (`${first}:${last}` !== shown) { shown = `${first}:${last}`; o.onRange(first, last) }
  }
  // Outside of the view the list scrolls, faster with more distance.
  const scroll = () => {
    const view = o.scroller.getBoundingClientRect()
    const beyond = (at: number, low: number, high: number) => at < low ? at - low : at > high ? at - high : 0
    const dy = beyond(pointer.y, view.top + o.headerHeight, view.top + o.scroller.clientHeight)
    const dx = beyond(pointer.x, view.left, view.left + o.scroller.clientWidth)
    if (active && (dx || dy)) { o.scroller.scrollBy(dx / 4, dy / 4); update() }
    frame = requestAnimationFrame(scroll)
  }
  const end = () => { stop.abort(); cancelAnimationFrame(frame); o.box.style.display = 'none' }
  window.addEventListener('mousemove', m => {
    pointer = { x: m.clientX, y: m.clientY }
    if (!active && Math.abs(pointer.x - e.clientX) < 5 && Math.abs(pointer.y - e.clientY) < 5) return
    if (!active) { active = true; o.onStart() }
    update()
  }, { signal: stop.signal })
  window.addEventListener('mouseup', end, { signal: stop.signal })
  window.addEventListener('blur', end, { signal: stop.signal })
  window.addEventListener('keydown', k => {
    if (k.key !== 'Escape') return
    k.preventDefault()
    k.stopPropagation()
    if (active) o.onCancel()
    end()
  }, { signal: stop.signal, capture: true })
  frame = requestAnimationFrame(scroll)
  return end
}

/** Translucent icons and labels of the dragged rows, like the drag image of the shell. */
export function setDragImage(e: DragEvent, canvas: HTMLElement) {
  const cells = [...canvas.querySelectorAll('.k-row.k-sel > .k-first, .k-row:active > .k-first')].slice(0, 12)
  if (!cells.length) return
  const image = document.createElement('div')
  image.className = 'k-drag-image'
  for (const cell of cells) {
    const line = document.createElement('div')
    for (const part of cell.querySelectorAll(':scope > .k-icon, :scope > .k-cell-text')) line.append(part.cloneNode(true))
    image.append(line)
  }
  document.body.append(image)
  e.dataTransfer.setDragImage(image, 12, 8)
  setTimeout(() => image.remove())
}
