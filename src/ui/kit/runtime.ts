/** Per-window services shared by all controls: device pixel unit, activation state, keyboard pipeline, modal stack. */
import { useSyncExternalStore } from 'react'
import { focusFirst, isMac, isTextInput, isVisible, mnemonicKey, tabStops } from './dom.ts'

export function createStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  const get = () => value
  const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
  return {
    get,
    set(next: T) { if (next !== value) { value = next; for (const l of [...listeners]) l() } },
    use: () => useSyncExternalStore(subscribe, get, get),
  }
}

export const pixelRatio = createStore(1)
/** False while another application or window has the focus. */
export const windowActive = createStore(true)
/** Open modal dialogs, topmost last. */
export const modals = createStore<readonly HTMLElement[]>([])

type KeyHook = (e: KeyboardEvent) => void
const captures: KeyHook[] = []
/** Routes every key press to an open menu, without taking the focus from the control behind it. */
export function captureKeys(hook: KeyHook): () => void {
  captures.push(hook)
  return () => { captures.splice(captures.indexOf(hook), 1) }
}

export interface MenuBarHook { activate(): void; mnemonic(key: string): boolean }
let menuBar: MenuBarHook | undefined
export function registerMenuBar(hook: MenuBarHook): () => void { menuBar = hook; return () => { if (menuBar === hook) menuBar = undefined } }
let systemMenu: (() => void) | undefined
export function registerSystemMenu(open: () => void): () => void { systemMenu = open; return () => { if (systemMenu === open) systemMenu = undefined } }

/** Presses, toggles or focuses the control whose label carries the mnemonic. With several candidates only the focus moves. */
export function activateMnemonic(scope: ParentNode, key: string): boolean {
  const matches = [...scope.querySelectorAll<HTMLElement>(`[data-mnemonic="${CSS.escape(key)}"]`)].filter(e => isVisible(e) && !e.closest(':disabled,[aria-disabled="true"]'))
  const targets = matches.map(target).filter(e => e !== undefined)
  if (!targets.length) return false
  if (targets.length > 1) {
    const at = targets.indexOf(document.activeElement as HTMLElement)
    targets[(at + 1) % targets.length]!.focus()
    return true
  }
  const el = targets[0]!
  el.focus()
  if (el instanceof HTMLButtonElement || el.role === 'tab' || (el instanceof HTMLInputElement && !isTextInput(el))) el.click()
  return true
}
function target(e: HTMLElement): HTMLElement | undefined {
  if (e.dataset.field !== undefined) return tabStops(e.parentElement!)[0]
  return e instanceof HTMLLabelElement ? (e.control ?? undefined) : e
}

/** Enter in a single-line edit control presses the default button of its dialog or window. */
export function pressDefault(scope: ParentNode): boolean {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button[data-default]:not(:disabled)')].find(isVisible)
  button?.click()
  return !!button
}

const swallow = (e: Event) => { e.preventDefault(); e.stopPropagation() }
let altArmed = false
function onKeyDown(e: KeyboardEvent) {
  if (e.isComposing) return
  const hook = captures.at(-1)
  if (hook) { altArmed = false; hook(e); swallow(e); return }
  const modal = modals.get().at(-1)
  if (modal && !modal.contains(e.target as Node) && e.key !== 'Alt') { swallow(e); focusFirst(modal); return }
  if (e.key === 'Alt') { if (!e.repeat) altArmed = !modal && !!menuBar && !e.ctrlKey && !e.shiftKey && !isMac(); return }
  altArmed = false
  if (e.key === 'F10' && !e.shiftKey && !e.ctrlKey && !e.altKey && !modal && menuBar) { swallow(e); menuBar.activate(); return }
  if (!e.altKey || e.ctrlKey || e.metaKey || isMac()) return
  if (e.code === 'Space' && systemMenu && !modal) { swallow(e); systemMenu(); return }
  const key = mnemonicKey(e)
  if (key && (activateMnemonic(modal ?? document, key) || (!modal && menuBar?.mnemonic(key)))) swallow(e)
}
function onKeyUp(e: KeyboardEvent) {
  if (e.key !== 'Alt') return
  // Keeps Chromium from entering the native (invisible) system menu.
  e.preventDefault()
  if (altArmed) { altArmed = false; menuBar?.activate() }
}
/** Runs after all other handlers, for windows that are dialogs themselves (bookmark, preferences). */
function onDefaultKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.defaultPrevented && !e.isComposing && !e.altKey && !e.ctrlKey && e.target instanceof HTMLInputElement && isTextInput(e.target) && pressDefault(document)) e.preventDefault()
}

/** A press on a label, gap or bar leaves the focus where it is, as in Win32. */
function keepFocus(e: MouseEvent) {
  if (e.defaultPrevented || !(e.target instanceof Element) || getComputedStyle(e.target).userSelect === 'text') return
  const control = e.target.closest('input,textarea,select,button,label,a[href],[tabindex],[contenteditable],[draggable="true"]')
  if (!control || control.role === 'dialog') e.preventDefault()
}

function trackPixelRatio() {
  const ratio = window.devicePixelRatio || 1
  // One device pixel (or a whole number of them) in CSS units: bevels and dithers stay crisp at 125 or 150 percent.
  document.documentElement.style.setProperty('--px', `${Math.max(1, Math.floor(ratio)) / ratio}px`)
  pixelRatio.set(ratio)
  window.matchMedia(`(resolution: ${ratio}dppx)`).addEventListener('change', trackPixelRatio, { once: true })
}

if (typeof window !== 'undefined') {
  trackPixelRatio()
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('keydown', onDefaultKey)
  window.addEventListener('mousedown', () => { altArmed = false }, true)
  window.addEventListener('mousedown', keepFocus)
  const activate = (active: boolean) => { altArmed = false; windowActive.set(active); document.documentElement.toggleAttribute('data-inactive', !active) }
  window.addEventListener('focus', () => activate(true))
  window.addEventListener('blur', () => activate(false))
}
