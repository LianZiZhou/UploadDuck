import type { Common, Label } from './types.ts'

export const cx = (...parts: (string | false | null | undefined)[]): string => parts.filter(Boolean).join(' ')

/** Attributes every control puts on its root element. `title` becomes a classic tooltip instead of the native one. */
export const root = (base: string, p: Common): { id?: string; className: string; style?: Common['style']; 'data-tip'?: string } =>
  ({ id: p.id, className: cx(base, p.className), style: p.style, 'data-tip': p.title })

/** Splits `&File` into text and mnemonic; `&&` is a literal ampersand. */
export function parseLabel(label: Label): { text: string; index: number; key?: string } {
  let text = ''
  let index = -1
  for (let i = 0; i < label.length; i++) {
    if (label[i] === '&' && i + 1 < label.length) {
      if (label[i + 1] !== '&' && index < 0) index = text.length
      i++
    }
    text += label[i]
  }
  return index < 0 ? { text, index } : { text, index, key: text[index]!.toLowerCase() }
}
export const plain = (label: Label): string => parseLabel(label).text

export const isMac = (): boolean => typeof document !== 'undefined' && document.documentElement.dataset.platform === 'darwin'

export const isRtl = (): boolean => typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
/** Key with left and right exchanged in a right-to-left window: `ArrowRight` always means forward or deeper. */
export const logicalKey = (key: string): string => !isRtl() ? key : key === 'ArrowRight' ? 'ArrowLeft' : key === 'ArrowLeft' ? 'ArrowRight' : key

/** Letter or digit of a key press independent of the Alt layer of the keyboard layout. */
export function mnemonicKey(e: { key: string; code: string }): string | undefined {
  if (/^Key[A-Z]$/.test(e.code) && !/^\p{L}$/u.test(e.key)) return e.code[3]!.toLowerCase()
  return e.key.length === 1 ? e.key.toLowerCase() : undefined
}

const FOCUSABLE = 'a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([aria-disabled="true"])'
export const isVisible = (e: Element): boolean => e.checkVisibility({ visibilityProperty: true })
/** Tab stops in document order. */
export function tabStops(scope: ParentNode): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(e => e.tabIndex >= 0 && isVisible(e))
}
export function focusFirst(scope: ParentNode): boolean {
  const first = tabStops(scope)[0]
  first?.focus()
  if (isTextInput(first ?? null)) (first as HTMLInputElement).select()
  return !!first
}
/** Controls that need the letters, arrows or Enter for themselves. */
export const isTextInput = (e: EventTarget | null): e is HTMLInputElement | HTMLTextAreaElement =>
  e instanceof HTMLTextAreaElement || (e instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'range', 'submit'].includes(e.type))

export const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v))

/** Follows the pointer until the button is released. `move` gets the distance from the start. */
export function trackPointer(e: { clientX: number; clientY: number; pointerId: number; currentTarget: EventTarget & Element }, move: (dx: number, dy: number, e: PointerEvent) => void, end?: (cancelled: boolean) => void): void {
  const target = e.currentTarget as HTMLElement
  const { clientX, clientY, pointerId } = e
  target.setPointerCapture(pointerId)
  const stop = new AbortController()
  const finish = (cancelled: boolean) => { stop.abort(); end?.(cancelled) }
  target.addEventListener('pointermove', m => move(m.clientX - clientX, m.clientY - clientY, m), { signal: stop.signal })
  target.addEventListener('pointerup', () => finish(false), { signal: stop.signal })
  target.addEventListener('lostpointercapture', () => finish(true), { signal: stop.signal })
  // Escape cancels a drag like in every Win32 tracking loop.
  window.addEventListener('keydown', k => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); finish(true) } }, { signal: stop.signal, capture: true })
}
