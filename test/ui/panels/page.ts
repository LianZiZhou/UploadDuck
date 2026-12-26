import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'

const DIR = '.tmp/ui-panels/test'
/** Electron needs a display, also for windows that are never shown. */
export const hasDisplay = process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)

const run = (args: string[]) => spawnSync('node', args, { encoding: 'utf8', timeout: 90_000, shell: false })

export function buildUi(): void {
  const r = run(['scripts/build.mjs', '--dev', '--ui-only', `--out=${DIR}`])
  if (r.status !== 0) throw new Error(`UI build failed:\n${r.stderr}`)
}

/** Helpers available to page scripts. `calls` records everything the window asked of the application. */
const PRELUDE = `
const calls = []
for (const side of ['engine', 'shell']) {
  const real = duck[side].call
  duck[side].call = (method, ...args) => { calls.push([method, ...args]); return overrides[method] ? Promise.resolve(overrides[method](...args)) : real(method, ...args) }
}
const overrides = {}
const wait = ms => new Promise(r => setTimeout(r, ms))
const all = (selector, root = document) => [...root.querySelectorAll(selector)]
const textOf = e => e.textContent.trim()
const find = (selector, text) => { const e = all(selector).find(x => textOf(x) === text || x.getAttribute('aria-label') === text || x.title === text); if (!e) throw new Error('No ' + selector + ' with ' + text + ': ' + all(selector).map(textOf).join(' | ')); return e }
const pointer = (e, type, x = {}) => { const b = e.getBoundingClientRect(); e.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: b.left + b.width / 2, clientY: b.top + b.height / 2, ...x })) }
// Synthetic events do not move the focus, and an unfocused page sends no blur events.
const focus = e => { const old = document.activeElement; const next = e.closest('button, input, textarea, [tabindex]'); if (old === next) return; if (old !== document.body && !document.hasFocus()) old.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); next?.focus() }
const until = async (selector, n = 0) => { for (let i = 0; i < 40; i++) { const e = all(selector)[n]; if (e) return e; await wait(50) } throw new Error('Timed out waiting for ' + selector) }
const click = async (e, x) => { e.scrollIntoView({ block: 'nearest' }); await wait(20); for (const type of ['pointerdown', 'mousedown']) pointer(e, type, x); focus(e); for (const type of ['pointerup', 'mouseup', 'click']) pointer(e, type, x); await wait(60) }
const doubleClick = async e => { await click(e); await click(e, { detail: 2 }); pointer(e, 'dblclick', { detail: 2 }); await wait(60) }
const rightClick = async e => { pointer(e, 'pointerdown', { button: 2 }); pointer(e, 'mousedown', { button: 2 }); pointer(e, 'contextmenu', { button: 2 }); await wait(80) }
const key = async (k, x = {}, e = document.activeElement) => { e.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...x })); await wait(60) }
const type = async (e, text) => { focus(e); if (!document.hasFocus()) e.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); Object.getOwnPropertyDescriptor(e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(e, text); e.dispatchEvent(new Event('input', { bubbles: true })); await wait(60) }
const leave = async () => { focus(document.querySelector('.pref-pages [tabindex="0"]')); await wait(60) }
const field = label => { const e = all('.k-field').find(f => textOf(f.querySelector('.k-field-label')) === label); if (!e) throw new Error('No field ' + label); return e.querySelector('input, textarea, [role=combobox], .k-combo-value') }
const did = method => calls.filter(c => c[0] === method).map(c => c.slice(1))
`

/** Opens a window with mock data, runs `script` (the body of an async function) in it and returns the result. */
export function inWindow<T>(kind: string, script: string, options: { size?: string; params?: object; shot?: string } = {}): T {
  mkdirSync(DIR, { recursive: true })
  const file = `${DIR}/script-${kind}.js`
  writeFileSync(file, `(async () => {${PRELUDE}\n${script}\n})()`)
  const r = run(['scripts/ui-shot.mjs', '--ui', `${DIR}/ui`, '--kind', kind, '--size', options.size ?? '760x560', '--run', file, '--out', `${DIR}/${options.shot ?? kind}.png`, ...(options.params ? ['--params', JSON.stringify(options.params)] : [])])
  if (r.status !== 0) throw new Error(`Script failed: ${r.stderr}`)
  if (/\[error\]/.test(r.stderr)) throw new Error(`Errors in the console: ${r.stderr}`)
  const line = r.stdout.trim().split('\n').pop()!
  return (line === 'undefined' ? undefined : JSON.parse(line)) as T
}
