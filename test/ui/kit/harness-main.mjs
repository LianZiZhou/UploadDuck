import { app, BrowserWindow } from 'electron'
import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const { page, query, size, scale, out, script } = JSON.parse(process.argv.at(-1))
const [width, height] = size.split('x').map(Number)
app.disableHardwareAcceleration()
// Electron only becomes ready after this module has been evaluated.
app.whenReady().then(run)

async function run() {
  const win = new BrowserWindow({ width, height, useContentSize: true, show: false, frame: false, webPreferences: { offscreen: { deviceScaleFactor: scale }, contextIsolation: false } })
  const web = win.webContents
  const problems = []
  web.on('console-message', e => { if (e.level === 'error' || e.level === 'warning') problems.push(e.message) })
  const url = pathToFileURL(page)
  url.search = query
  await win.loadURL(url.href)
  web.focus()

  // Drags are intercepted: a hidden test window must never start a real drag on the desktop.
  web.debugger.attach()
  await web.debugger.sendCommand('Input.setInterceptDrags', { enabled: true })
  // Focus events also reach a hidden window.
  await web.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  let intercepted
  web.debugger.on('message', (_e, method, params) => { if (method === 'Input.dragIntercepted') intercepted = params.data })

  const wait = ms => new Promise(r => setTimeout(r, ms))
  const js = code => web.executeJavaScript(`(async () => (${code}))()`, true)
  /** Position of a selector, or [x, y]; `dx`/`dy` move away from its centre. */
  async function point(target, dx = 0, dy = 0) {
    if (Array.isArray(target)) return { x: target[0] + dx, y: target[1] + dy }
    const p = await js(`(() => { const e = document.querySelector(${JSON.stringify(target)}); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })()`)
    if (!p) throw new Error('Nothing matches ' + target)
    return { x: Math.round(p.x + dx), y: Math.round(p.y + dy) }
  }
  const mouse = (type, p, rest = {}) => web.sendInputEvent({ type, ...p, ...rest })
  async function move(target, dx, dy, modifiers = []) { mouse('mouseMove', await point(target, dx, dy), { modifiers }); await wait(20) }
  async function click(target, { dx = 0, dy = 0, button = 'left', count = 1, modifiers = [] } = {}) {
    const p = await point(target, dx, dy)
    mouse('mouseMove', p)
    for (let n = 1; n <= count; n++) { mouse('mouseDown', p, { button, clickCount: n, modifiers }); mouse('mouseUp', p, { button, clickCount: n, modifiers }) }
    await wait(40)
  }
  /** Press at the first point, move through the others, release at the last. */
  async function drag(points, { modifiers = [], release = true } = {}) {
    const held = [...modifiers, 'leftButtonDown']
    mouse('mouseMove', points[0]); mouse('mouseDown', points[0], { button: 'left', clickCount: 1, modifiers }); await wait(20)
    for (const p of points.slice(1)) { mouse('mouseMove', p, { modifiers: held, button: 'left' }); await wait(30) }
    if (release) mouse('mouseUp', points.at(-1), { button: 'left', clickCount: 1, modifiers })
    await wait(40)
  }
  /** HTML drag and drop from the first point over the others; `hold` waits at the last one before the drop. */
  async function dnd(points, { modifiers = [], hold = 0, drop = true } = {}) {
    intercepted = undefined
    const flags = modifiers.includes('control') ? 2 : 0
    const [start, ...rest] = points
    mouse('mouseMove', start); mouse('mouseDown', start, { button: 'left', clickCount: 1, modifiers }); await wait(30)
    for (const d of [4, 8, 12]) { mouse('mouseMove', { x: start.x + d, y: start.y + 1 }, { modifiers: [...modifiers, 'leftButtonDown'], button: 'left' }); await wait(20) }
    await wait(60)
    if (!intercepted) { mouse('mouseUp', start, { button: 'left', clickCount: 1 }); await wait(40); return false }
    const send = (type, p) => web.debugger.sendCommand('Input.dispatchDragEvent', { type, x: p.x, y: p.y, data: intercepted, modifiers: flags })
    await send('dragEnter', rest[0])
    for (const p of rest) { await send('dragOver', p); await wait(80) }
    for (let t = 0; t < hold; t += 80) { await send('dragOver', rest.at(-1)); await wait(80) }
    if (drop) await send('drop', rest.at(-1))
    mouse('mouseUp', rest.at(-1), { button: 'left', clickCount: 1 })
    await wait(80)
    return true
  }
  async function key(keyCode, modifiers = []) {
    web.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Return') web.sendInputEvent({ type: 'char', keyCode: '\u000d', modifiers })
    else if (keyCode === 'Space') web.sendInputEvent({ type: 'char', keyCode: ' ', modifiers })
    else if (keyCode.length === 1 && !modifiers.some(m => m === 'alt' || m === 'control')) web.sendInputEvent({ type: 'char', keyCode, modifiers })
    web.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await wait(25)
  }
  async function type(text) { for (const c of text) await key(c) }

  try {
    await wait(250)
    const AsyncFunction = (async () => {}).constructor
    const result = script ? await new AsyncFunction('js', 'click', 'drag', 'dnd', 'key', 'type', 'wait', 'point', 'move', 'mouse', 'web', script)(js, click, drag, dnd, key, type, wait, point, move, mouse, web) : null
    await wait(100)
    if (out) await writeFile(out, (await web.capturePage()).toPNG())
    process.stdout.write('RESULT ' + JSON.stringify({ result: result ?? null, problems }) + '\n')
    app.exit(0)
  } catch (e) {
    process.stderr.write(`${e.stack}\n${problems.join('\n')}\n`)
    app.exit(1)
  }
}
