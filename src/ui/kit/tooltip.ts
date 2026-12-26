/** Classic tooltips for every element with `data-tip`, and label tips for clipped text (`data-tip-clipped`). */
import { clamp } from './dom.ts'

const DELAY = 500
const VISIBLE = 10_000
let tip: HTMLElement | undefined
let owner: Element | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let hiddenAt = 0

function hide() {
  clearTimeout(timer)
  owner = undefined
  if (!tip) return
  tip.remove()
  tip = undefined
  hiddenAt = performance.now()
}
function show(text: string, x: number, y: number, over?: DOMRect) {
  tip = document.createElement('div')
  tip.className = over ? 'k-tip k-tip-label' : 'k-tip'
  tip.role = 'tooltip'
  tip.textContent = text
  document.body.append(tip)
  const { offsetWidth: w, offsetHeight: h } = tip
  const left = over ? over.left - 3 : x
  const top = over ? over.top + (over.height - h) / 2 : y + 20 + h > innerHeight ? y - h - 4 : y + 20
  tip.style.left = `${Math.round(clamp(left, 0, Math.max(0, innerWidth - w)))}px`
  tip.style.top = `${Math.round(clamp(top, 0, Math.max(0, innerHeight - h)))}px`
  timer = setTimeout(hide, VISIBLE)
}
function onMove(e: MouseEvent) {
  const target = e.target instanceof Element ? e.target.closest('[data-tip],[data-tip-clipped]') ?? undefined : undefined
  if (target === owner && (tip || !target)) return
  if (target !== owner) { hide(); owner = target }
  if (!target || e.buttons) return
  clearTimeout(timer)
  const { clientX, clientY } = e
  timer = setTimeout(() => {
    if (!target.isConnected) return
    const text = target.getAttribute('data-tip')
    if (text) show(text, clientX, clientY)
    else if (target.hasAttribute('data-tip-clipped') && [target, ...target.querySelectorAll('.k-name')].some(e => e.scrollWidth > e.clientWidth)) show(target.textContent ?? '', clientX, clientY, target.getBoundingClientRect())
  }, performance.now() - hiddenAt < 300 ? 60 : DELAY)
}

if (typeof window !== 'undefined') {
  const passive = { capture: true, passive: true }
  window.addEventListener('mousemove', onMove, passive)
  for (const type of ['mousedown', 'keydown', 'wheel', 'blur', 'dragstart'] as const) window.addEventListener(type, hide, passive)
  document.documentElement.addEventListener('mouseleave', hide)
}
