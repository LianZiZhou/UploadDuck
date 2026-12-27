import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildGallery, runPage } from './harness.ts'

// Linux machines without a display cannot open an Electron window.
const headless = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
const dir = join('.tmp', 'ui-kit', `test-${process.pid}`)
let page = ''
beforeAll(async () => { if (!headless) page = await buildGallery(dir) })
afterAll(() => rm(dir, { recursive: true, force: true }))

/** Runs a script in the gallery; every run also asserts that the page logged no error or warning. */
async function run(query: string, script: string, size?: string): Promise<any> {
  const { result, problems } = await runPage({ page, query, script, ...(size && { size }) }) as { result: unknown; problems: string[] }
  expect(problems).toEqual([])
  return result
}
/** On a Mac the Command key selects single rows; a click with Ctrl is a right click there. */
const TOGGLE = process.platform === 'darwin' ? 'meta' : 'control'
const SYSTEM = process.platform === 'darwin' ? `await js('(document.documentElement.dataset.platform = "darwin", 0)')` : ''
/** Computers of GitHub are slow and busy. */
const PATIENCE = process.env.CI ? 10 : 1
const ROW = (key: string) => `'[data-key=${key}] .k-first > .k-cell-text'`

describe.skipIf(headless)('menus', () => {
  test('mouse: submenus open after a delay, items run on release, focus stays in the list', async () => {
    const r = await run('page=browser', `
      await click('.k-menubar-item')
      const opened = await js('document.querySelectorAll(".k-menu").length')
      await move('.k-menu [data-id=editwith]'); await wait(150)
      const early = await js('document.querySelectorAll(".k-menu").length')
      await wait(400)
      const late = await js('document.querySelectorAll(".k-menu").length')
      await click('.k-menu:nth-of-type(n+3) .k-menu-item, .k-menu ~ .k-menu .k-menu-item')
      return { opened, early, late, after: await js('document.querySelectorAll(".k-menu").length'), log: await js('log'), focus: await js('document.activeElement.className') }`)
    expect(r).toMatchObject({ opened: 1, early: 1, late: 2, after: 0, log: ['menu notepad'] })
    expect(r.focus).toContain('k-list-scroll')
  })
  test('press on the bar, drag to an item, release', async () => {
    const r = await run('page=browser', `
      const bar = await point('.k-menubar-item')
      await drag([bar, { x: bar.x + 5, y: bar.y + 24 }, { x: bar.x + 20, y: bar.y + 24 }])
      return { log: await js('log'), open: await js('document.querySelectorAll(".k-menu").length') }`)
    expect(r).toEqual({ log: ['menu new'], open: 0 })
  })
  test('Alt, F10, arrows, mnemonics and Escape', async () => {
    const r = await run('page=browser', `
      const state = () => js('({ active: document.querySelector(".k-menubar-item.k-active")?.textContent, items: [...document.querySelectorAll(".k-menu-item.k-active")].map(e => e.querySelector(".k-label").textContent) })')
      const seen = {}
      await key('Alt'); seen.alt = await state()
      await key('Right'); seen.right = await state()
      await key('Down'); seen.down = await state()
      await key('Left'); seen.left = await state()
      await key('Escape'); seen.escape = await state()
      await key('Escape'); seen.closed = await state()
      await key('F10'); seen.f10 = await state(); await key('Alt'); seen.off = await state()
      await key('f', ['alt']); await key('h'); seen.sub = await state()
      await key('Left'); seen.back = await state()
      await key('Right'); await key('Down'); await key('Return')
      await key('f', ['alt']); await key('d'); seen.disabled = await state(); await key('x')
      await key('h', ['alt']); await key('a')
      return { seen, log: await js('log'), selection: await js('state.selection') }`)
    expect(r.seen).toEqual({
      alt: { active: 'File', items: [] }, right: { active: 'View', items: [] }, down: { active: 'View', items: ['Toolbar'] }, left: { active: 'File', items: ['New Browser'] },
      escape: { active: 'File', items: [] }, closed: { items: [] }, f10: { active: 'File', items: [] }, off: { items: [] },
      sub: { active: 'File', items: ['Edit With', 'Notepad'] }, back: { active: 'File', items: ['Edit With'] }, disabled: { active: 'File', items: ['Delete'] },
    })
    expect(r.log).toEqual(['menu vscode', 'menu exit', 'menu about'])
    expect(r.selection).toEqual(['photo1'])
  })
  test('the path to an open submenu is highlighted again after a diagonal move', async () => {
    const r = await run('page=browser', `
      await click('.k-menubar-item'); await click('.k-menu [data-id=editwith]')
      const p = await point('.k-menu [data-id=editwith]'), sub = await point('.k-menu ~ .k-menu .k-menu-item:nth-child(4)')
      await move([p.x + 20, p.y + 20]); const crossing = await js('document.querySelector(".k-menu .k-active").dataset.id')
      await move([sub.x, sub.y]); await wait(500)
      return { crossing, path: await js('[...document.querySelectorAll(".k-menu-item.k-active")].map(e => e.querySelector(".k-label").textContent)') }`)
    expect(r).toEqual({ crossing: 'async', path: ['Edit With', 'More'] })
  })
  test('asynchronous submenu replaces its placeholder', async () => {
    const r = await run('page=browser', `
      await key('f', ['alt']); await key('u')
      const first = await js('[...document.querySelectorAll(".k-menu")].at(-1).textContent')
      await wait(150)
      return [first, await js('[...document.querySelectorAll(".k-menu")].at(-1).textContent')]`)
    expect(r).toEqual(['Loading...', 'http://www.example.net/'])
  })
  test('a small window scrolls its menus', async () => {
    const r = await run('page=browser', `
      await click('.k-menubar-item')
      const before = await js('({ zones: document.querySelectorAll(".k-menu-scroll").length, fits: document.querySelector(".k-menu").getBoundingClientRect().bottom <= innerHeight })')
      await key('End')
      return { ...before, exit: await js('(() => { const i = document.querySelector(".k-menu [data-id=exit]").getBoundingClientRect(); const l = document.querySelector(".k-menu-list").getBoundingClientRect(); return i.bottom <= l.bottom + 1 })()') }`, '400x110')
    expect(r).toEqual({ zones: 2, fits: true, exit: true })
  })
})

describe.skipIf(headless)('list view', () => {
  test('keyboard selection, focus and type-ahead', async () => {
    const r = await run('page=browser', `
      const sel = () => js('state.selection')
      const out = {}
      await key('Down'); out.down = await sel()
      await key('Down', ['shift']); await key('Down', ['shift']); out.shift = await sel()
      await key('Up', ['shift']); out.shrink = await sel()
      await key('Home'); out.home = await sel()
      await key('Down', ['control']); await key('Down', ['control']); out.focusOnly = await sel()
      await key('Space', ['control']); out.toggle = await sel()
      await key('End'); out.end = await sel()
      await key('b'); out.b = await sel()
      await wait(1100); await key('p'); out.p = await sel(); await key('p'); out.pp = await sel(); await key('h'); await key('o'); out.pho = await sel()
      await key('a', ['control']); out.all = (await sel()).length
      return out`)
    expect(r).toEqual({ down: ['photo2'], shift: ['photo2', 'css', 'index'], shrink: ['photo2', 'css'], home: ['images'], focusOnly: ['images'], toggle: ['images', 'thumb1'], end: ['setup'], b: ['backup'], p: ['thumb1'], pp: ['photo1'], pho: ['photo1'], all: 10 })
  })
  test('tree keys expand, collapse and walk between levels', async () => {
    const r = await run('page=browser', `
      const s = () => js('[state.selection.join(), state.closed.join()]')
      const out = []
      await key('Left'); out.push(await s()); await key('Left'); out.push(await s()); await key('Right'); out.push(await s()); await key('Right'); out.push(await s())
      await click('[data-key=css] .k-toggle'); out.push(await s())
      return { out, log: await js('log') }`)
    expect(r.out).toEqual([['images', 'css'], ['images', 'css,images'], ['images', 'css'], ['thumbs', 'css'], ['thumbs', '']])
    expect(r.log).toEqual(['toggle images false', 'toggle images true', 'toggle css true'])
  })
  test('mouse selection, activation and context menu', async () => {
    const r = await run('page=browser', `${SYSTEM}
      const sel = () => js('state.selection')
      const out = {}
      await click(${ROW('images')}); out.click = await sel()
      await click(${ROW('photo1')}, { modifiers: ['${TOGGLE}'] }); out.ctrl = await sel()
      await click(${ROW('images')}, { modifiers: ['${TOGGLE}'] }); out.ctrlOff = await sel()
      await click(${ROW('photo1')}); await click(${ROW('index')}, { modifiers: ['shift'] }); out.shift = await sel()
      await click(${ROW('css')}); out.single = await sel()
      await click(${ROW('css')}, { count: 2 }); out.dbl = await js('log.splice(0)')
      await click(${ROW('report')}, { button: 'right' }); out.context = [await sel(), await js('document.querySelectorAll(".k-menu-item").length')]
      await click('.k-menu-item'); await wait(50); out.menu = await js('log.splice(0)')
      await click([650, 200]); out.empty = await sel()
      await click([650, 200], { button: 'right' }); out.emptyMenu = await js('log.splice(0)'); await key('Escape')
      return out`)
    expect(r).toEqual({
      click: ['images'], ctrl: ['images', 'photo1'], ctrlOff: ['photo1'], shift: ['photo1', 'photo2', 'css', 'index'], single: ['css'], dbl: ['activate css'],
      context: [['report'], 2], menu: ['context report', 'ctx open', 'ctx closed'], empty: [], emptyMenu: ['context '],
    })
  })
  test('the context menu opens at the focused row for the keyboard', async () => {
    const r = await run('page=browser&select=index', `
      await js('(document.querySelector(".files .k-list-scroll").dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true })), 0)'); await wait(50)
      const menu = await js('(() => { const m = document.querySelector(".k-menu").getBoundingClientRect(); const r = document.querySelector("[data-key=index]").getBoundingClientRect(); return Math.abs(m.top - r.bottom) < 2 && m.left > r.left })()')
      return { menu, log: await js('log') }`)
    expect(r).toEqual({ menu: true, log: ['context index'] })
  })
  test('scroll position and focus survive new rows, another folder starts at the top', async () => {
    const r = await run('page=browser', `
      const top = () => js('Math.round(document.querySelector(".files .k-list-scroll").scrollTop)')
      const make = (prefix, n) => js('(setNodes(Array.from({ length: ' + n + ' }, (_, i) => ({ id: "' + prefix + '" + i, name: "' + prefix + '" + i, level: 0, dir: false }))), 0)')
      const out = {}
      await make('a', 500); await wait(40); await js('(setSelection("a300"), 0)'); await wait(60); out.revealed = await top() > 4000
      const before = await top(); await make('a', 450); await wait(60); out.kept = await top() === before
      await key('Down'); out.next = await js('state.selection')
      await make('b', 500); await wait(60); out.other = await top(); await key('Down'); out.first = await js('state.selection')
      return out`)
    expect(r).toEqual({ revealed: true, kept: true, next: ['a301'], other: 0, first: ['b0'] })
  })
  test('rubber band selects, Ctrl inverts, Escape restores', async () => {
    const r = await run('page=browser', `${SYSTEM}
      const at = async (key, x) => ({ x, y: (await point('[data-key=' + key + ']')).y })
      const sel = () => js('state.selection')
      const out = {}
      await drag([await at('photo2', 600), await at('css', 500), await at('report', 300)]); out.band = await sel()
      await drag([await at('index', 600), await at('index', 300)], { modifiers: ['${TOGGLE}'] }); out.invert = await sel()
      await drag([await at('thumbs', 330), await at('photo1', 340)]); out.fromCell = await sel()
      await drag([await at('css', 600), await at('report', 300)], { release: false }); out.during = await sel(); await key('Escape'); out.cancelled = [await sel(), await js('document.querySelector(".k-marquee-box").style.display')]
      return out`)
    expect(r).toEqual({ band: ['photo2', 'css', 'index', 'report'], invert: ['photo2', 'css', 'report'], fromCell: ['thumbs', 'thumb1', 'photo1'], during: ['css', 'index', 'report'], cancelled: [[], 'none'] })
  })
  test('rename in place', async () => {
    const r = await run('page=browser&select=backup', `
      const out = {}
      await key('F2'); out.selected = await js('(() => { const e = document.activeElement; return e.value.slice(e.selectionStart, e.selectionEnd) })()')
      await type('site'); await key('Return'); out.log = await js('log.splice(0)'); out.focus = await js('document.activeElement.className')
      await key('F2'); await type('x'); await key('Escape'); out.cancel = await js('log.splice(0)')
      await key('F2'); await type('y'); await click(${ROW('index')}); out.blur = [await js('log.splice(0)'), await js('state.selection')]
      await wait(600); await click(${ROW('index')}); await wait(650); out.slow = await js('document.activeElement.value'); await key('Escape')
      return out`)
    expect(r).toEqual({ selected: 'backup', log: ['edit backup site.tar.gz'], focus: expect.stringContaining('k-list-scroll'), cancel: ['edit backup '], blur: [['edit backup y.tar.gz'], ['index']], slow: 'index.html' })
  })
  test('columns resize, autosize, reorder and sort', async () => {
    const r = await run('page=browser', `
      const out = {}
      const edge = async id => { const p = await js('(() => { const b = document.querySelector("[data-column=' + id + ']").getBoundingClientRect(); return { x: Math.round(b.right) - 1, y: Math.round(b.top + 8) } })()'); return p }
      const e = await edge('name')
      await drag([e, { x: e.x + 20, y: e.y }, { x: e.x + 50, y: e.y }]); out.resize = await js('state.columns')
      await click([(await edge('name')).x, e.y], { count: 2 }); out.auto = (await js('state.columns'))[0]
      await click('[data-column=size]'); out.sort = await js('state.sort'); await click('[data-column=size]'); out.sort2 = await js('state.sort'); await click('[data-column=kind]'); out.unsortable = await js('state.sort')
      const from = await point('[data-column=kind]'), to = await point('[data-column=size]')
      await drag([from, { x: from.x - 30, y: from.y }, { x: to.x - 30, y: to.y }]); out.order = (await js('state.columns')).map(c => c[0])
      const first = await point('[data-column=name]')
      await drag([first, { x: first.x + 200, y: first.y }]); out.fixed = (await js('state.columns')).map(c => c[0])
      return out`)
    expect(r.resize).toEqual([['name', 230], ['size', 80], ['modified', 120], ['kind', 90]])
    expect(r.auto[1]).toBeGreaterThan(140)
    expect(r.auto[1]).toBeLessThan(180)
    expect([r.sort, r.sort2, r.unsortable]).toEqual([{ column: 'size', ascending: true }, { column: 'size', ascending: false }, { column: 'size', ascending: false }])
    expect(r.order).toEqual(['name', 'kind', 'size', 'modified'])
    expect(r.fixed).toEqual(['name', 'kind', 'size', 'modified'])
  })
  test('drag and drop with spring loading', async () => {
    const r = await run('page=browser', `
      const out = {}
      const p = k => point('[data-key=' + k + '] .k-first > .k-cell-text')
      out.moved = await dnd([await p('index'), await p('report'), await p('images')]); out.log = await js('log.splice(0)')
      await dnd([await p('index'), await p('report')]); out.refused = await js('log.splice(0)')
      await dnd([await p('index'), await p('css')], { hold: 700 }); out.spring = await js('log.splice(0)')
      await dnd([await p('index'), [600, 300].reduce((x, y) => ({ x, y }))]); out.area = await js('log.splice(0)')
      out.marks = await js('document.querySelectorAll(".k-row.k-drop, .k-insert").length')
      return out`)
    expect(r).toEqual({ moved: true, log: ['drag index', 'drop images index.html'], refused: ['drag index'], spring: ['drag index', 'toggle css true', 'drop css index.html'], area: ['drag index', 'drop  index.html'], marks: 0 })
  })
  test('reorder with insertion mark, controls inside cells', async () => {
    const r = await run('page=browser', `
      const p = k => point('.bookmarks [data-key=' + k + '] b')
      const out = {}
      const gamma = await p('gamma'), alpha = await p('alpha')
      await dnd([alpha, { x: gamma.x, y: gamma.y - 15 }]); out.order = await js('bookmarks.rows')
      await click('.bookmarks .k-check'); await click('.bookmarks [data-key=beta] .k-button')
      return { ...out, log: await js('log'), checked: await js('bookmarks.checked'), selection: await js('bookmarks.selection'), wide: await js('document.querySelector(".bookmarks .k-row").offsetWidth === document.querySelector(".bookmarks .k-list-scroll").clientWidth') }`)
    expect(r).toEqual({ order: ['beta', 'alpha', 'gamma', 'delta'], log: ['reorder alpha gamma', 'stop beta'], checked: true, selection: ['alpha'], wide: true })
  })
  test('right-to-left windows mirror rows, keys, menus and column borders', async () => {
    const r = await run('page=browser', `
      const out = {}
      await js('(document.documentElement.dir = "rtl", 0)'); await wait(100)
      out.aligned = await js('["name", "size"].map((id, i) => { const h = document.querySelector("[data-column=" + id + "]").getBoundingClientRect(), c = document.querySelector("[data-key=images] .k-cell:nth-child(" + (i + 1) + ")").getBoundingClientRect(); return Math.abs(h.right - c.right) < 1 && Math.abs(h.left - c.left) < 1 })')
      await click('[data-key=images] .k-first > .k-cell-text')
      const s = () => js('[state.selection.join(), state.closed.join()]')
      await key('Right'); out.collapsed = await s(); await key('Left'); out.expanded = await s(); await key('Left'); out.inside = await s()
      const e = await js('(() => { const b = document.querySelector("[data-column=name]").getBoundingClientRect(); return { x: Math.round(b.left) + 1, y: Math.round(b.top + 8), w: b.width } })()')
      await drag([{ x: e.x, y: e.y }, { x: e.x - 20, y: e.y }, { x: e.x - 50, y: e.y }]); out.wider = Math.round((await js('state.columns'))[0][1] - e.w)
      await key('f', ['alt']); await key('h'); out.submenu = await js('(() => { const [a, b] = [...document.querySelectorAll(".k-menu")].map(m => m.getBoundingClientRect()); return b.right <= a.left + 7 })()')
      await key('Right'); out.back = await js('document.querySelectorAll(".k-menu").length'); await key('Left'); out.again = await js('document.querySelectorAll(".k-menu").length')
      return out`)
    expect(r).toEqual({ aligned: [true, true], collapsed: ['images', 'css,images'], expanded: ['images', 'css'], inside: ['thumbs', 'css'], wider: 50, submenu: true, back: 1, again: 2 })
  })
  test('100 000 rows stay virtual and fast', async () => {
    const r = await run('page=huge', `
      const rows = () => js('document.querySelectorAll(".k-row").length')
      const visible = () => js('(() => { const s = document.querySelector(".k-list-scroll").getBoundingClientRect(); return document.elementFromPoint(s.left + 60, s.bottom - 30)?.closest(".k-row")?.dataset.key })()')
      const out = { rows: await rows() }
      await key('End'); out.end = await visible(); out.rowsAtEnd = await rows()
      await key('a', ['control']); out.all = await js('hugeSelection.size')
      out.times = await js('(async () => { const s = document.querySelector(".k-list-scroll"); const times = []; for (let i = 0; i < 60; i++) { const t = performance.now(); s.scrollTop = i * 22222; s.dispatchEvent(new Event("scroll")); s.offsetHeight; times.push(performance.now() - t); await new Promise(requestAnimationFrame) } return times.sort((a, b) => a - b) })()')
      return { ...out, median: out.times[30], times: undefined }`)
    expect(r.rows).toBeLessThan(120)
    expect(r.rowsAtEnd).toBeLessThan(120)
    expect(r.end).toMatch(/^r9999\d$/)
    expect(r.all).toBe(100_000)
    // Development build of React; one frame has 16 ms.
    expect(r.median).toBeLessThan(16 * PATIENCE)
  })
})

describe.skipIf(headless)('controls', () => {
  test('mnemonics, check boxes, radio buttons, spin box', async () => {
    const r = await run('page=controls', `
      const c = () => js('controls')
      const out = {}
      await key('s', ['alt']); out.server = await js('[document.activeElement.id, document.activeElement.selectionEnd - document.activeElement.selectionStart]')
      await type('host'); await key('Return'); out.commit = await js('log.splice(0)')
      await key('a', ['alt']); out.check = (await c()).check; await key('Space'); out.space = (await c()).check
      await key('d', ['alt']); out.radio = (await c()).radio; await key('Down'); out.radioDown = (await c()).radio
      await key('o', ['alt']); await key('Up'); await key('Up'); await key('PageDown'); out.spin = (await c()).spin
      await js('document.activeElement.select()'); await type('70000'); await key('Tab'); out.clamped = (await c()).spin
      await click('.k-updown button:last-child'); out.down = (await c()).spin
      await key('c', ['alt']); out.button = await js('log.splice(0)')
      return out`)
    expect(r).toEqual({ server: ['server', 15], commit: ['commit host'], check: false, space: true, radio: 'default', radioDown: 'active', spin: 13, clamped: 65535, down: 65534, button: ['cancel'] })
  })
  test('combo boxes', async () => {
    const r = await run('page=controls', `
      const c = () => js('controls')
      const open = () => js('document.querySelectorAll(".k-droplist").length')
      const out = {}
      await key('p', ['alt']); await key('Down'); out.skipSeparator = (await c()).combo; await key('w'); out.typed = (await c()).combo; await key('Up'); out.skipDisabled = (await c()).combo
      await key('F4'); out.f4 = await open(); await key('Home'); out.pending = (await c()).combo; await key('Escape'); out.escape = [await open(), (await c()).combo]
      await key('Down', ['alt']); await key('Home'); await key('Return'); out.enter = [await open(), (await c()).combo]
      await click('.k-combo .k-drop'); await click('.k-option:nth-child(2)'); out.mouse = [await open(), (await c()).combo]
      await key('u', ['alt']); await type('ftp://a'); await key('Return'); await key('F4'); await key('Down'); await key('Return'); out.editable = [(await c()).url, await js('log')]
      return out`)
    expect(r).toEqual({ skipSeparator: 's3', typed: 'dav', skipDisabled: 's3', f4: 1, pending: 's3', escape: [0, 's3'], enter: [0, 'ftp'], mouse: [0, 'sftp'], editable: ['ftp://ftp.example.org', ['connect ftp://a', 'connect ftp://ftp.example.org']] })
  })
  test('context menu of edit controls', async () => {
    const r = await run('page=controls', `
      const text = async () => (await js('controls')).text
      const pick = async letter => { await click('#server', { button: 'right', dx: -70 }); await key(letter); await wait(60) }
      const out = {}
      await click('#server'); await js('document.activeElement.setSelectionRange(0, 4)'); await pick('d'); out.deleted = await text()
      await pick('u'); out.undone = await text()
      await click('#server', { button: 'right' }); out.items = await js('[...document.querySelectorAll(".k-menu-item")].map(e => (e.ariaDisabled === "true" ? "-" : "") + e.textContent)'); await key('Escape')
      out.focus = await js('document.activeElement.id')
      return out`)
    expect(r).toEqual({ deleted: 'example.org', undone: 'ftp.example.org', items: ['-Undo', '-Cut', '-Copy', 'Paste', '-Delete', 'Select All'], focus: 'server' })
  })
  test('tabs, slider, tooltip', async () => {
    const r = await run('page=controls', `
      const c = () => js('controls')
      const out = {}
      await key('g', ['alt']); await key('Right'); out.right = (await c()).tab; await key('Right'); await key('Right'); out.skipDisabled = (await c()).tab; await wait(100); out.focus = await js('document.activeElement.textContent')
      await click('.k-tab-page textarea'); await key('Tab', ['control']); out.ctrlTab = (await c()).tab
      await click('[data-tab=metadata]'); out.click = (await c()).tab; await click('[data-tab=off]'); out.disabled = (await c()).tab
      const thumb = await point('.k-thumb'); await drag([thumb, { x: thumb.x + 40, y: thumb.y }, { x: thumb.x + 60, y: thumb.y }]); out.slide = (await c()).slide > 45; await key('Home'); out.home = (await c()).slide; await key('PageDown'); out.page = (await c()).slide
      await move('[data-tip="Choose a folder"]'); await wait(620); out.tip = await js('document.querySelector(".k-tip")?.textContent'); await key('Escape'); out.noTip = await js('document.querySelector(".k-tip")')
      return out`)
    expect(r).toEqual({ right: 'permissions', skipDisabled: 'versions', focus: 'Versions', ctrlTab: 'general', click: 'metadata', disabled: 'metadata', slide: true, home: 0, page: 20, tip: 'Choose a folder', noTip: null })
  })
  test('toolbar buttons, split menus and overflow', async () => {
    const wide = await run('page=browser', `
      const out = {}
      await click('[data-item=connect] .k-tool'); await click('[data-item=back] .k-tool'); await click('[data-item=up] .k-tool')
      await click('[data-item=action] .k-tool'); await click('.k-menu-item'); out.log = await js('log.splice(0)'); out.focus = await js('document.activeElement.className')
      await click('[data-item=back] .k-tool-arrow'); out.menu = await js('document.querySelector(".k-menu").textContent'); await click('[data-item=back] .k-tool-arrow'); out.closed = await js('document.querySelector(".k-menu")')
      out.overflow = await js('document.querySelector(".k-tool-overflow")')
      return out`)
    expect(wide).toEqual({ log: ['tool connect', 'tool back', 'tool info'], focus: expect.stringContaining('k-list-scroll'), menu: 'imagescss', closed: null, overflow: null })
    const narrow = await run('page=browser', `
      await click('.k-tool-overflow .k-tool')
      const labels = await js('[...document.querySelectorAll(".k-menu-item")].map(e => e.textContent)')
      await click('.k-menu-item:last-child'); return { labels, log: await js('log') }`, '300x300')
    expect(narrow.labels.at(-1)).toBe('Disconnect')
    expect(narrow.log).toEqual(['tool disconnect'])
  })
})

describe.skipIf(headless)('dialogs', () => {
  test('focus, Tab cycle, Enter, Escape, isolation from window shortcuts', async () => {
    const r = await run('page=dialog', `
      const out = {}
      await js('(window.leaked = [], window.addEventListener("keydown", e => leaked.push(e.key)), 0)')
      const id = () => js('document.activeElement.id || document.activeElement.textContent')
      out.first = [await id(), await js('document.activeElement.selectionEnd')]
      const order = []; for (let i = 0; i < 4; i++) { await key('Tab'); order.push(await id()) } out.order = order
      await key('Tab', ['shift']); out.back = await id()
      await key('c', ['alt']); out.log = await js('log.splice(0)'); out.gone = await js('dialogOpen')
      await click('#server'); await js('openDialog()'); await wait(50); await key('Return'); out.enter = await js('log.splice(0)'); out.restored = await id()
      await js('openDialog()'); await wait(50); await key('F2'); await key('Escape'); out.escape = await js('log.splice(0)')
      out.leaked = await js('leaked.filter(k => k !== "Alt")')
      return out`)
    expect(r).toEqual({ first: ['name', 15], order: ['region', 'Create', 'Cancel', 'name'], back: 'Cancel', log: ['dialog cancel'], gone: false, enter: ['dialog submit untitled folder'], restored: 'server', escape: ['dialog close'], leaked: [] })
  })
  test('message boxes', async () => {
    const r = await run('page=controls', `
      const ask = keys => js('(window.answer = undefined, showMessageBox({ caption: "Delete", message: "Really delete?", icon: "warning", buttons: [{ id: "yes", label: "&Yes", default: true }, { id: "no", label: "&No" }, { id: "cancel", label: "Cancel", cancel: true }], checkbox: { label: "&Always" } }).then(a => { answer = a }), 0)')
      const out = []
      for (const keys of [['Return'], ['Escape'], ['n'], ['a', 'y'], ['Right', 'Tab', 'Return']]) { await ask(); await wait(50); for (const k of keys) await key(k); await wait(30); out.push(await js('answer')) }
      return out`)
    expect(r).toEqual([{ button: 'yes', checked: false }, { button: 'cancel', checked: false }, { button: 'no', checked: false }, { button: 'yes', checked: true }, { button: 'no', checked: false }])
  })
  test('the default button of the window answers Enter in an edit control', async () => {
    expect(await run('page=controls', `await click('.k-field:nth-of-type(6) input, input[type=password]'); await key('Return'); return js('log')`)).toEqual(['ok'])
  })
  test('moves by its caption and stays centred before', async () => {
    const r = await run('page=dialog', `
      const box = () => js('(() => { const b = document.querySelector(".k-dialog").getBoundingClientRect(); return [b.left, b.top, b.width] })()')
      const a = await box(); const c = await point('.k-dialog .k-caption-text')
      await drag([c, { x: c.x + 30, y: c.y + 20 }, { x: c.x + 60, y: c.y + 40 }]); const b = await box()
      return { centred: Math.abs(a[0] * 2 + a[2] - await js('innerWidth')) <= 1, dx: b[0] - a[0], dy: b[1] - a[1] }`)
    expect(r).toEqual({ centred: true, dx: 60, dy: 40 })
  })
})
