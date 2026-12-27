import type { ElectronApplication, Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { buildApp, calls, electronPath, environment, launch, ready, removeApp, startAgain } from './support/app.ts'

// The real main process, preload script and page bridge in Electron, with a small engine and page from ./support.
let dir: string, home: string
let app: ElectronApplication
let page: Page
let running = false
const start = async () => { app = await launch(dir, home); running = true; page = await ready(await app.firstWindow()) }
type Outcome = { value?: unknown; error?: Record<string, unknown> }
const attempt = (p: Page, side: 'engine' | 'shell', ...call: unknown[]): Promise<Outcome> =>
  p.evaluate(([s, c]) => (window as unknown as { attempt(...a: unknown[]): Promise<Outcome> }).attempt(s, ...c as unknown[]), [side, call] as const)
const value = async (p: Page, side: 'engine' | 'shell', ...call: unknown[]) => { const r = await attempt(p, side, ...call); expect(r.error).toBeUndefined(); return r.value }
const control = (p: Page, ...command: unknown[]) => value(p, 'engine', 'browser.command', 'x', JSON.stringify(command), {})
const events = (p: Page, name: string) => p.evaluate(n => (window as unknown as { events: [string, unknown][] }).events.filter(e => e[0] === n).map(e => e[1]), name)
const open = async (...call: unknown[]) => {
  const [opened] = await Promise.all([app.waitForEvent('window'), value(page, 'shell', 'window.open', ...call)])
  return ready(opened)
}
/** The answer may get lost, because the page ends. */
const close = (p: Page) => Promise.all([p.waitForEvent('close'), attempt(p, 'shell', 'window.control', 'close').catch(() => {})])

beforeAll(async () => {
  dir = await buildApp('shell-test')
  home = join(dir, 'home')
  await mkdir(home)
  await writeFile(join(home, 'preferences.json'), '{"application.language":"de"}')
  await start()
}, 90_000)
afterAll(async () => { if (running) await app.close(); await removeApp(dir) }, 40_000)

test('the page gets its window, its language and an engine port', async () => {
  expect(await value(page, 'shell', 'window.params')).toEqual({ kind: 'browser', id: 'browser-1', params: {} })
  expect(await value(page, 'shell', 'app.info')).toMatchObject({ name: 'UploadDuck', version: '9.8.7', locale: 'de', locales: ['de', 'en'], supportFolder: home, platform: process.platform })
  expect(await page.evaluate(() => window.duckMessages)).toEqual({ Transfers: 'Übertragungen' })
  expect(await control(page, 'init')).toMatchObject({ version: '9.8.7', locale: 'de', paths: { support: home } })
})

test('failures of the engine and the shell arrive as BackendError with all fields', async () => {
  expect((await attempt(page, 'engine', 'browser.list', 'browser-1', { path: '/a', type: 'directory' })).error)
    .toEqual({ name: 'BackendError', code: 'quota-exceeded', title: 'Insufficient disk space', message: '552 Quota exceeded', path: '/a', status: 552, retryAfter: 1500 })
  expect((await attempt(page, 'shell', 'drag.start', [join(home, 'missing.txt')])).error).toMatchObject({ name: 'BackendError', code: 'local-not-found', path: join(home, 'missing.txt') })
  expect((await attempt(page, 'shell', 'updates.check')).error).toMatchObject({ code: 'unsupported' })
})

test('the page is sandboxed and only sees the bridge', async () => {
  expect(await page.evaluate(() => ({ require: typeof (globalThis as Record<string, unknown>).require, process: typeof (globalThis as Record<string, unknown>).process, native: Object.keys(window.duckNative!).sort(), origin: location.origin })))
    .toEqual({ require: 'undefined', process: 'undefined', native: ['connectEngine', 'invoke', 'onEvent', 'pathForFile'], origin: 'app://ui' })
  const prefs = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => (w.webContents as unknown as { getLastWebPreferences(): Record<string, unknown> }).getLastWebPreferences()))
  for (const p of prefs) expect(p).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false })
  expect(await page.evaluate(() => fetch('https://127.0.0.1:1/').then(() => 'loaded', () => 'blocked'))).toBe('blocked')
  expect(await page.evaluate(() => {
    const script = document.createElement('script')
    script.textContent = 'window.injected = true'
    document.body.append(script)
    return 'injected' in window
  })).toBe(false)
})

test('pages cannot navigate, open windows or get permissions', async () => {
  await page.evaluate(() => { location.href = 'https://example.net/' })
  await page.evaluate(() => { location.href = 'file:///C:/' })
  await new Promise(r => setTimeout(r, 300))
  expect(page.url()).toBe('app://ui/index.html')
  expect(await page.evaluate(() => window.open('app://ui/index.html'))).toBeNull()
  const permission = (name: string) => page.evaluate(n => navigator.permissions.query({ name: n as PermissionName }).then(p => p.state), name)
  expect([await permission('geolocation'), await permission('notifications'), await permission('clipboard-read')]).toEqual(['denied', 'denied', 'granted'])
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('messages from anything but an own page are refused', async () => {
  const outcome = await app.evaluate(async ({ BrowserWindow, app: a }) => {
    const { join: j } = process.getBuiltinModule('node:path')
    const w = new BrowserWindow({ show: false, webPreferences: { preload: j(a.getAppPath(), 'dist', 'preload.cjs') } })
    await w.loadURL('data:text/html,<p>foreign</p>')
    const r = await w.webContents.executeJavaScript("({ messages: typeof duckMessages, call: duckNative.invoke('app.info', []).then(() => 'answered', e => String(e)) })").catch((e: Error) => ({ call: String(e) })) as { messages?: string; call: unknown }
    const call = await w.webContents.executeJavaScript("duckNative.invoke('app.info', []).then(() => 'answered', e => String(e))") as string
    w.destroy()
    return { messages: r.messages, call }
  })
  expect(outcome.call).toContain('Access denied')
})

test('arguments of shell calls are checked', async () => {
  for (const call of [['window.open', 'devtools'], ['window.open', 'info', 'x'], ['shell.openPath', 'relative.txt'], ['shell.openPath', 5], ['fs.stat', {}], ['handler.setDefault', 'https', true], ['window.setBounds', { width: 'wide' }], ['clipboard.writeText', null], ['shell.openExternal', 'file:///C:/Windows/System32/calc.exe'], ['shell.openExternal', 'ms-settings:'], ['shell.openExternal', 'javascript:alert(1)']]) {
    expect((await attempt(page, 'shell', ...call)).error, JSON.stringify(call)).toMatchObject({ code: 'invalid-argument' })
  }
  expect((await attempt(page, 'shell', 'constructor')).error).toHaveProperty('foreign')
  expect((await calls(app)).filter(c => c[0] !== 'showMessageBox')).toEqual([])
  await value(page, 'shell', 'shell.openExternal', 'https://example.net/a?b=c')
  expect(await calls(app)).toContainEqual(['openExternal', 'https://example.net/a?b=c'])
})

test('single windows are reused, follow notify, and early events are not lost', async () => {
  const transfers = await open('transfers')
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()))).toContain('Übertragungen')
  expect(await value(page, 'shell', 'window.open', 'transfers')).toBe('transfers-1')

  const opened = app.waitForEvent('window')
  await value(page, 'shell', 'window.open', 'info', { browserId: 'browser-1', tab: 'general' })
  // The page of this window has not even been loaded yet.
  await value(page, 'shell', 'window.notify', 'info', { browserId: 'browser-1', tab: 'acl' })
  const info = await ready(await opened)
  await vi.waitFor(async () => expect(await events(info, 'window.params')).toEqual([{ browserId: 'browser-1', tab: 'acl' }]))

  await value(page, 'engine', 'prefs.set', 'browser.info.inspector', 'false')
  await vi.waitFor(async () => { await value(page, 'shell', 'window.notify', 'info', { tab: 'metadata' }); expect(await events(info, 'window.params')).toHaveLength(1) })
  const second = await open('info', { browserId: 'browser-1', tab: 's3' })
  expect(await value(second, 'shell', 'window.params')).toMatchObject({ id: 'info-2', params: { tab: 's3' } })
  await close(second)
  await close(transfers)
})

test('a second browser window closes together with its info window', async () => {
  const browser = await open('browser', { host: { uuid: 'u', protocol: 'ftp', hostname: 'h', port: 21 } })
  expect(await value(browser, 'shell', 'window.params')).toMatchObject({ id: 'browser-2', params: { host: { hostname: 'h' } } })
  const info = await open('info', { browserId: 'browser-2' })
  await Promise.all([info.waitForEvent('close'), close(browser)])
})

test('a second start hands its files and addresses to the running application', async () => {
  const file = join(home, 'report.txt')
  await writeFile(file, 'x')
  // Electron accepts an address only as the last argument, which keeps others from adding switches behind it.
  await startAgain(dir, home, [file, '--ignored', 'sftp://files.example.net/pub'])
  await vi.waitFor(async () => expect(await events(page, 'open-host')).toMatchObject([{ host: { hostname: 'files.example.net' } }]), 5000)
  await vi.waitFor(async () => expect(await events(page, 'command')).toEqual([{ command: 'file.upload', args: [file] }]))
  await startAgain(dir, home, ['x-uploadduck-action:oauth?code=c1&state=s1'])
  await vi.waitFor(async () => expect(await control(page, 'calls')).toEqual([['oauth.callback', 'x-uploadduck-action:oauth?code=c1&state=s1']]))
  // The first window has its server now, so the next address gets a window of its own.
  await writeFile(join(home, 'My Server.duck'), '')
  const [next] = await Promise.all([app.waitForEvent('window'), startAgain(dir, home, [join(home, 'My Server.duck')])])
  await ready(next)
  expect(await value(next, 'shell', 'window.params')).toMatchObject({ params: { host: { hostname: 'My Server.duck' } } })
  await close(next)
}, 60_000)

test('links cannot smuggle in control characters', async () => {
  const boxes = async () => (await calls(app)).filter(c => c[0] === 'showMessageBox').length
  const before = await boxes(), windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  await startAgain(dir, home, ['ftp://u%0d%0aDELE%20x@files.example.net/'])
  await vi.waitFor(async () => expect(await boxes()).toBe(before + 1), 5000)
  expect(await events(page, 'open-host')).toHaveLength(1)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(windows)
})

test('no process works in the folder the application was started from', async () => {
  const folder = process.platform === 'win32' ? process.env.SystemRoot!.toLowerCase() : '/'
  expect((await app.evaluate(() => process.cwd())).toLowerCase()).toBe(folder)
  expect((await control(page, 'cwd') as string).toLowerCase()).toBe(folder)
})

test('downloaded programs are shown, not started', async () => {
  const folder = join(home, 'setup')
  await mkdir(folder)
  for (const f of ['setup.exe', 'letter.txt', 'tool.command']) await writeFile(join(home, f), '')
  const before = (await calls(app)).length
  for (const f of ['setup.exe', 'letter.txt', 'setup']) await value(page, 'shell', 'shell.openPath', join(home, f))
  const separator = process.platform === 'win32' ? '\\' : '/'
  const program = process.platform === 'win32' ? [['showItemInFolder', join(home, 'setup.exe')]] : [[expect.any(String), join(home, 'setup.exe')]]
  expect((await calls(app)).slice(before)).toEqual([...program, ['openPath', join(home, 'letter.txt')], ['openPath', folder + separator]])
  if (process.platform !== 'darwin') expect((await attempt(page, 'shell', 'shell.quickLook', join(home, 'letter.txt'))).error).toMatchObject({ code: 'unsupported' })
})

test.runIf(process.platform === 'win32')('the number of transfers appears on the task bar button when wanted', async () => {
  await app.evaluate(({ BrowserWindow }) => {
    const log = (globalThis as unknown as { calls: unknown[][] }).calls
    for (const w of BrowserWindow.getAllWindows()) w.setOverlayIcon = (image, text) => { log.push(['setOverlayIcon', image?.isEmpty(), text]) }
  })
  const overlays = async () => (await calls(app)).filter(c => c[0] === 'setOverlayIcon').map(c => c.slice(1))
  await control(page, 'platform', 'setProgress', 0.5, 2)
  expect((await overlays()).filter(o => o[1])).toEqual([])
  await value(page, 'engine', 'prefs.set', 'queue.dock.badge', 'true')
  await vi.waitFor(async () => { await control(page, 'platform', 'setProgress', 0.5, 12); expect((await overlays()).at(-1)).toEqual([false, '12 active transfers']) })
  await control(page, 'platform', 'setProgress', undefined, 0)
  expect((await overlays()).at(-1)![1]).toBe('')
})

test('a page that crashes is loaded again once; stuck pages can be closed', async () => {
  const boxes = async () => (await calls(app)).filter(c => c[0] === 'showMessageBox').map(c => (c[1] as { message: string }).message)
  const transfers = await open('transfers')
  const crash = () => app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(w => w.getTitle() === 'Übertragungen')!.webContents.forcefullyCrashRenderer() })
  const isOpen = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.getTitle() === 'Übertragungen'))
  void transfers
  // A script that was sent to an ending page is never answered.
  const loaded = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.getTitle() === 'Übertragungen').map(w => Promise.race([w.webContents.executeJavaScript('document.body.dataset.ready ?? ""').catch(() => ''), new Promise(done => setTimeout(done, 500, ''))]))[0])
  await crash()
  await vi.waitFor(async () => expect(await loaded()).toMatch(/^transfers-/), 5000)
  await crash()
  await vi.waitFor(async () => expect(await isOpen()).toBe(false), 5000)
  expect(await boxes()).toContain('A window was closed because it stopped working twice.')

  await open('transfers')
  const hang = (response: number) => app.evaluate(({ BrowserWindow, dialog }, answer) => {
    const { showMessageBox } = dialog
    dialog.showMessageBox = (async () => { dialog.showMessageBox = showMessageBox; return { response: answer, checkboxChecked: false } }) as never
    BrowserWindow.getAllWindows().find(w => w.getTitle() === 'Übertragungen')!.emit('unresponsive')
  }, response)
  await hang(0)
  expect(await isOpen()).toBe(true)
  await hang(1)
  await vi.waitFor(async () => expect(await isOpen()).toBe(false))
})

test('platform services for the engine', async () => {
  const secret = 'pässwörd'
  const { value: cipher, error } = await attempt(page, 'engine', 'browser.command', 'x', JSON.stringify(['platform', 'encrypt', secret]), {}) as { value: string; error?: unknown }
  // Linux needs a keyring, which a computer without a desktop does not have.
  if (error && process.platform === 'linux') expect(error).toMatchObject({ code: 'unsupported' })
  else {
    expect(error).toBeUndefined()
    expect(Buffer.from(cipher, 'base64').includes(secret)).toBe(false)
    expect(await control(page, 'platform', 'decrypt', cipher)).toBe(secret)
  }
  expect(await control(page, 'platform', 'resolveSystemProxy', 'http://127.0.0.1/')).toBe('DIRECT')
  await control(page, 'platform', 'setProgress', 0.5, 2)
  await control(page, 'platform', 'setProgress', undefined, 0)
  await control(page, 'platform', 'openExternal', `https://login.example.net/authorize?redirect_uri=${encodeURIComponent('x-uploadduck-action:oauth')}`)
  await control(page, 'platform', 'openExternal', pathToFileURL(join(home, 'a.pdf')).href)
  await control(page, 'platform', 'openExternal', pathToFileURL(join(home, 'a.exe')).href)
  // Only recorded: the trash belongs to the person at the computer.
  await control(page, 'platform', 'trash', join(home, 'report.txt'))
  const refused = async (path: string) => (await attempt(page, 'engine', 'browser.command', 'x', JSON.stringify(['platform', 'trash', path]), {})).error?.code
  expect([await refused('report.txt'), await refused(join(home, 'nothing.txt'))]).toEqual(['invalid-argument', 'local-not-found'])
  if (process.platform === 'win32') expect(await refused('\\Windows\\win.ini')).toBe('invalid-argument')
  const made = await calls(app)
  expect(made.filter(c => c[0] === 'trashItem')).toEqual([['trashItem', join(home, 'report.txt')]])
  expect(made.find(c => c[0] === 'setAsDefaultProtocolClient')?.[1]).toBe('x-uploadduck-action')
  expect(made).toContainEqual(['openPath', join(home, 'a.pdf')])
  expect(made).toContainEqual(['showItemInFolder', join(home, 'a.exe')])
  expect((await attempt(page, 'engine', 'browser.command', 'x', JSON.stringify(['platform', 'openExternal', 'ms-settings:']), {})).error).toMatchObject({ code: 'invalid-argument' })
})

test('files, dialogs, protocol handlers and dragging', async () => {
  expect(await value(page, 'shell', 'fs.stat', home)).toMatchObject({ exists: true, directory: true })
  expect(await value(page, 'shell', 'fs.stat', join(home, 'nothing'))).toEqual({ exists: false, directory: false, size: 0, modified: 0 })
  expect(await value(page, 'shell', 'dialog.open', { files: true, directories: true, multiple: true, title: 'T' })).toEqual(['C:\\chosen.txt'])
  await value(page, 'shell', 'handler.setDefault', 'sftp', true)
  // A real drag would take over the mouse of the person at the computer.
  await app.evaluate(({ webContents }) => {
    const log = (globalThis as unknown as { calls: unknown[][] }).calls
    for (const c of webContents.getAllWebContents()) c.startDrag = item => { log.push(['startDrag', item.files, (item.icon as Electron.NativeImage).isEmpty()]) }
  })
  const files = [join(home, 'report.txt'), join(home, 'preferences.json')]
  expect((await attempt(page, 'shell', 'drag.start', files)).error).toMatchObject({ code: 'canceled' })
  await page.mouse.move(50, 50)
  await page.mouse.down()
  await value(page, 'shell', 'drag.start', files)
  await page.mouse.up()
  const made = await calls(app)
  expect(made.at(-1)).toEqual(['startDrag', files, false])
  expect(made.filter(c => c[0] === 'setAsDefaultProtocolClient').at(-1)?.[1]).toBe('sftp')
  expect(made.find(c => c[0] === 'showOpenDialog')?.[2]).toMatchObject({ title: 'T', properties: expect.arrayContaining(['openFile', 'multiSelections']) })
})

test('printing renders the document without scripts', async () => {
  await app.evaluate(({ BrowserWindow, app: a }) => {
    void BrowserWindow
    a.once('browser-window-created', (_, w) => {
      w.webContents.print = (async (_options: unknown, done: (ok: boolean, reason: string) => void) => {
        Object.assign(globalThis, { printed: { url: w.webContents.getURL().split('/').slice(0, 3).join('/'), title: w.webContents.getTitle(), pdf: (await w.webContents.printToPDF({})).subarray(0, 5).toString() } })
        done(true, '')
      }) as never
    })
  })
  await value(page, 'shell', 'print.listing', '<title>Listing</title><script>document.title = "script ran"</script><h1>Files</h1>')
  expect(await app.evaluate(() => (globalThis as unknown as { printed: unknown }).printed)).toEqual({ url: 'app://print', title: 'Listing', pdf: '%PDF-' })
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2)
})

test('after a crash of the engine calls fail clearly, connections are reported closed and work goes on', async () => {
  await value(page, 'engine', 'browser.connect', 'browser-1', { uuid: 'u', protocol: 'sftp', hostname: 'h', port: 22 })
  await vi.waitFor(async () => expect(await events(page, 'browser.state')).toHaveLength(1))
  const boxes = async () => (await calls(app)).filter(c => c[0] === 'showMessageBox' && /background process/.test((c[1] as { message: string }).message))
  const waiting = attempt(page, 'engine', 'browser.search', 'browser-1', {}, 'x')
  await control(page, 'crash')
  expect((await waiting).error).toMatchObject({ code: 'connection-lost' })
  // Waits for the new process.
  expect(await control(page, 'calls')).toEqual([])
  expect(await events(page, 'browser.closed')).toMatchObject([{ browser: 'browser-1', error: { code: 'connection-lost' } }])
  // Tells the windows to read again what they have from the ended process.
  expect(await events(page, 'engine.restarted')).toEqual([null])
  await control(page, 'emit', 'log', { kind: 'info', line: 'after' })
  await vi.waitFor(async () => expect(await events(page, 'log')).toEqual([{ kind: 'info', line: 'after' }]))
  await vi.waitFor(async () => expect(await boxes()).toHaveLength(1))
})

test('an engine that cannot start is reported and started again when the user wants it', async () => {
  const boxes = async () => (await calls(app)).filter(c => c[0] === 'showMessageBox').map(c => c[1] as { detail: string; buttons: string[] })
  const before = (await boxes()).length, restarts = (await events(page, 'engine.restarted')).length
  await writeFile(join(home, 'fail-once.txt'), '')
  await control(page, 'crash')
  await vi.waitFor(async () => expect((await boxes()).slice(before)).toContainEqual(expect.objectContaining({ detail: 'Folder is locked', buttons: ['Try Again', 'Exit'] })), 5000)
  // The test answers `Try Again`.
  await vi.waitFor(async () => expect((await attempt(page, 'engine', 'browser.command', 'x', '["calls"]', {})).value).toEqual([]), 5000)
  // Once for the process that could not start and once for the one after it.
  expect(await events(page, 'engine.restarted')).toHaveLength(restarts + 2)
})

test('an engine that always ends during its start is not started for ever', async () => {
  const boxes = async () => (await calls(app)).filter(c => c[0] === 'showMessageBox').map(c => (c[1] as { message: string }).message)
  const failed = async () => (await boxes()).filter(m => m === 'The background process cannot be started.').length
  const before = await failed()
  await writeFile(join(home, 'crash-early.txt'), '3')
  await control(page, 'crash')
  await vi.waitFor(async () => expect(await failed()).toBe(before + 1), 10_000)
  // The test answers `Try Again`.
  await vi.waitFor(async () => expect((await attempt(page, 'engine', 'browser.command', 'x', '["calls"]', {})).value).toEqual([]), 5000)
}, 20_000)

test('a reloaded page gets a new port', async () => {
  await page.reload()
  await ready(page)
  expect(await control(page, 'init')).toMatchObject({ version: '9.8.7' })
  expect(await value(page, 'shell', 'window.params')).toMatchObject({ id: 'browser-1' })
  // The engine is still the same.
  expect(await events(page, 'engine.restarted')).toEqual([])
})

test('quitting stops the engine in order; windows return with their size and do not grow', async () => {
  const quit = async () => {
    const child = app.process()
    await Promise.all([new Promise(done => child.once('exit', done)), value(page, 'shell', 'app.quit').catch(() => {})])
    running = false
    expect(await readFile(join(home, 'shutdown.txt'), 'utf8')).toBe('main')
    await rm(join(home, 'shutdown.txt'))
    return (JSON.parse(await readFile(join(home, 'windows.json'), 'utf8')) as { browser: { x: number; y: number; width: number; height: number } }).browser
  }
  await value(page, 'shell', 'window.setBounds', { width: 700, height: 500 })
  const saved = await quit()
  // Scaled displays round.
  expect(Math.abs(saved.width - 700) + Math.abs(saved.height - 500)).toBeLessThanOrEqual(2)
  expect(existsSync(join(home, 'Chromium'))).toBe(true)
  for (let i = 0; i < 2; i++) {
    await start()
    // Any event that stores the position again.
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.emit('move') })
    expect(await quit()).toEqual(saved)
  }
}, 60_000)

test('a second start while the first one is ending is not lost', async () => {
  const pids = async () => (await readFile(join(home, 'starts.txt'), 'utf8')).trim().split('\n')
  await start()
  const file = join(home, 'late.txt')
  await writeFile(file, 'x')
  await writeFile(join(home, 'slow-shutdown.txt'), '')
  const child = app.process(), before = (await pids()).length
  const ended = new Promise(done => child.once('exit', done))
  await value(page, 'shell', 'app.quit').catch(() => {})
  running = false
  await vi.waitFor(() => expect(existsSync(join(home, 'slow-shutdown.txt'))).toBe(false))
  await startAgain(dir, home, [file])
  await ended
  try {
    await vi.waitFor(async () => expect(await readFile(join(home, 'notes.txt'), 'utf8')).toContain(JSON.stringify(file)), { timeout: 20_000, interval: 200 })
  } finally { for (const pid of (await pids()).slice(before)) try { process.kill(Number(pid)) } catch { /* ended by itself */ } }
}, 60_000)

test('an engine that hangs does not keep the application from ending', async () => {
  await start()
  await control(page, 'hang')
  const child = app.process(), from = Date.now()
  await Promise.all([new Promise(done => child.once('exit', done)), value(page, 'shell', 'app.quit').catch(() => {})])
  running = false
  expect(Date.now() - from).toBeLessThan(15_000)
}, 30_000)

test('a data folder that cannot be used is reported instead of ending without a word', async () => {
  const failure = await promisify(execFile)(electronPath, [dir], { env: environment(join(home, 'late.txt', 'below a file')), timeout: 30_000 }).catch((e: { code: number; stderr: string }) => e)
  expect(failure).toMatchObject({ code: 1, stderr: expect.stringContaining('UploadDuck cannot be started.') as string })
}, 40_000)
