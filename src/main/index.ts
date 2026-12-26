import { app, crashReporter, dialog, ipcMain, nativeTheme, powerMonitor, shell } from 'electron'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SerializedError } from '../core/errors.ts'
import { toBackendError } from '../core/errors.ts'
import { createFileLogger, parseLogLevel } from '../core/logging/index.ts'
import { createAppPaths, createPreferences } from '../core/preferences/index.ts'
import { layeredOptions } from '../core/util/options.ts'
import type { ShellReply } from '../preload/client.ts'
import { DEFAULTS } from '../shared/defaults.ts'
import { setCatalogue, t } from '../shared/i18n.ts'
import { pruneDumps } from './dumps.ts'
import { createEnding } from './ending.ts'
import { startEngine } from './engine.ts'
import type { EngineProcess } from './engine.ts'
import { availableLocales, chooseLocale, loadCatalogue } from './locale.ts'
import { installMenus, NEW_BROWSER } from './native-menus.ts'
import { createOpener } from './opener.ts'
import { createPlatform, launchArguments } from './platform.ts'
import { prepareSecurity, secureSession, trusted } from './security.ts'
import { createShell } from './shell.ts'
import { argumentTargets, fileTarget, targetArguments, urlTarget } from './targets.ts'
import type { OpenTarget } from './targets.ts'
import { createUpdates } from './updates.ts'
import { createWindowStateStore } from './window-state.ts'
import { createWindowManager, NEW_WINDOW } from './windows.ts'
import type { ShellWindow } from './windows.ts'

/** Equals `appId` in electron-builder.yml, so that notifications and pinned icons belong to the installed application. */
const APP_ID = 'net.uploadduck.app'
/** Automated tests run without visible windows and questions. */
const hidden = process.env.UPLOADDUCK_HIDDEN === '1'

const dist = __dirname
const paths = createAppPaths()
const log = createFileLogger({ directory: paths.logs, name: 'main' })
/** Reports about crashes of native code. They hold parts of the memory, which may include passwords, and never leave the computer. */
const dumps = join(paths.logs, 'Crashes')
const oauthSchemes = new Set<string>()
/** Arguments given by the user. Unpackaged, they follow the application folder, which tools may precede with switches of their own. */
const userArguments = process.argv.slice(1 + (app.isPackaged ? 0 : process.argv.findIndex((a, i) => i > 0 && resolve(a) === app.getAppPath())))
/** Folder of the first start; relative arguments refer to it. */
const startFolder = process.cwd()

process.on('uncaughtException', e => log.error('Uncaught exception', { message: e.message, stack: e.stack }))
process.on('unhandledRejection', e => log.error('Unhandled rejection', { message: String(e), stack: (e as Error | undefined)?.stack }))

app.setName('UploadDuck')
// The current folder changes below, and a restart takes the environment over.
if (process.env.UPLOADDUCK_HOME) process.env.UPLOADDUCK_HOME = paths.support
app.setPath('userData', paths.support)
// Browser caches stay out of the folder with bookmarks and settings.
app.setPath('sessionData', join(paths.support, 'Chromium'))
if (process.platform === 'win32') app.setAppUserModelId(APP_ID)
prepareSecurity()

/** Targets that arrive before the application is ready. */
let queue: OpenTarget[] | undefined = []
let openTargets = (targets: OpenTarget[]): void => { queue?.push(...targets) }
app.on('open-file', (e, path) => { e.preventDefault(); openTargets([fileTarget(path)]) })
app.on('open-url', (e, url) => { e.preventDefault(); openTargets([urlTarget(url, oauthSchemes)]) })

if (app.requestSingleInstanceLock({ args: userArguments })) {
  // The start folder can be one with downloads. Windows would look there for programs and libraries first, and nobody could delete it.
  process.chdir(process.platform === 'win32' ? process.env.SystemRoot ?? 'C:\\Windows' : '/')
  recordCrashes()
  app.whenReady().then(run).catch((e: Error) => fatal(e.message))
} else {
  // Without access to its folder the lock is refused as well, and the application would end without a word.
  const problem = problemWith(paths.support)
  if (problem === undefined) app.quit(); else void app.whenReady().then(() => fatal(problem))
}

/** Before any other process of the application starts, as only those that follow are watched. */
function recordCrashes(): void {
  // Under its own name, electron.exe would add a helper for crashes to the registry of whoever develops or tests this.
  if (!app.isPackaged) return
  try {
    mkdirSync(dumps, { recursive: true, mode: 0o700 })
    app.setPath('crashDumps', dumps)
    crashReporter.start({ uploadToServer: false })
    void pruneDumps(dumps)
  } catch (e) { log.warn('Crashes are not recorded', { message: (e as Error).message }) }
}

function problemWith(folder: string): string | undefined {
  const probe = join(folder, `probe-${process.pid}.tmp`)
  try { mkdirSync(folder, { recursive: true }); writeFileSync(probe, ''); rmSync(probe); return undefined } catch (e) { return (e as Error).message }
}

/** Nothing works without the parts created in `run`. An invisible process that keeps the lock would block every later start. */
function fatal(detail: string): void {
  const text = `${t('UploadDuck cannot be started.')}\n\n${detail}`
  log.error('Start failed', { detail })
  if (hidden) process.stderr.write(text); else dialog.showErrorBox(app.getName(), text)
  app.exit(1)
}

function hasFiles(folder: string): boolean {
  try { return readdirSync(folder).length > 0 } catch { return false }
}

function run(): void {
  const stored = createPreferences(paths)
  /** Changes made since the start; the engine owns the file. */
  const changes = new Map<string, string | undefined>()
  const prefs = layeredOptions(key => changes.has(key) ? changes.get(key) ?? DEFAULTS[key] : stored.get(key))
  log.level = parseLogLevel(prefs.get('logging.level'))

  const locales = availableLocales(dist)
  const locale = chooseLocale([prefs.getString('application.language', ''), ...app.getPreferredSystemLanguages()].filter(Boolean), locales)
  const messages = loadCatalogue(dist, locale)
  if (messages) setCatalogue(locale, messages)

  // The classic controls have fixed light colours; native dialogs and menus follow them.
  nativeTheme.themeSource = 'light'
  secureSession(join(dist, 'ui'))
  const icon = join(dist, 'resources', 'icons', process.platform === 'win32' ? 'icon.ico' : '256x256.png')
  const states = createWindowStateStore(join(paths.support, 'windows.json'))
  const windows = createWindowManager({ dist, prefs, states, log, hidden, ...(process.platform !== 'darwin' && existsSync(icon) && { icon }),
    async onHang(w) {
      const { response } = await dialog.showMessageBox({
        type: 'warning', title: app.getName(), message: t('The window does not respond.'), detail: w.win.getTitle(),
        buttons: [t('Wait'), t('Close Window')], defaultId: 0, cancelId: 0, noLink: true,
      })
      return response === 1
    },
    onCrash() { void report('error', t('A window was closed because it stopped working twice.'), t('Running transfers continue.')) },
  })
  const platform = createPlatform({ dist, prefs, log, oauthSchemes, show: transfer => { const recent = windows.list()[0]; if (transfer || !recent) windows.open(transfer ? 'transfers' : 'browser'); else windows.reveal(recent) } })
  const updates = createUpdates(prefs, paths.support, log, run => ending.endWith(run))

  /** Transfers at work. The count of `setProgress` is late, because the engine collects changes for the task bar. */
  const busy = new Set<string>()
  let reporting: Promise<void> | undefined
  const tell = (state: 'lost' | 'failed', error: SerializedError) => { for (const w of windows.list()) if (w.usesEngine) w.postEngine({ state, error }) }
  const connect = (w: ShellWindow) => {
    w.usesEngine = true
    try { w.postEngine({ state: 'connected' }, engine.connect(w.id, w.kind)) } catch (e) { w.postEngine({ state: 'failed', error: toBackendError(e).toJSON() }) }
  }
  const engine: EngineProcess = startEngine({
    module: join(dist, 'engine.cjs'), paths, version: app.getVersion(), locale, platform, log,
    onLost(error) {
      busy.clear()
      void pruneDumps(dumps)
      void platform.setProgress(undefined, 0)
      tell('lost', error)
      // One message is enough while it is open.
      reporting ??= report('warning', t('The background process stopped unexpectedly and has been started again.'),
        t('Open connections were closed and running transfers were interrupted. You can continue them in the Transfers window.')).finally(() => { reporting = undefined })
    },
    onRestarted() { for (const w of windows.list()) if (w.usesEngine) connect(w) },
    async onFailed(error) {
      busy.clear()
      void platform.setProgress(undefined, 0)
      tell('failed', error)
      const { response } = await dialog.showMessageBox({
        type: 'error', title: app.getName(), message: t('The background process cannot be started.'), detail: t(error.message),
        buttons: [t('Try Again'), t('Exit')], defaultId: 0, cancelId: 1, noLink: true,
      })
      if (response === 1) app.quit()
      return response === 0
    },
  })

  async function report(type: 'warning' | 'error', message: string, detail: string): Promise<void> {
    const { response } = await dialog.showMessageBox({ type, title: app.getName(), message, detail, buttons: [t('OK'), t('Show Log File')], defaultId: 0, cancelId: 0, noLink: true })
    if (response === 1) shell.showItemInFolder(log.file)
  }

  // ---- pages
  const shellFor = createShell({ dist, paths, prefs, windows, updates, locale, locales, relaunch: () => ending.endWith(() => { restart([]); return false }) })
  ipcMain.on('messages', e => { e.returnValue = trusted(e) && windows.find(e.sender) ? messages ?? null : null })
  ipcMain.on('engine-connect', e => {
    const w = trusted(e) ? windows.find(e.sender) : undefined
    if (w) connect(w)
  })
  ipcMain.handle('shell', async (e, method: unknown, args: unknown): Promise<ShellReply> => {
    const w = trusted(e) ? windows.find(e.sender) : undefined
    if (!w) throw new Error('Access denied')
    const methods = shellFor(w) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    if (typeof method !== 'string' || !Object.hasOwn(methods, method) || !Array.isArray(args)) throw new Error('Unknown method')
    try { return { value: await methods[method]!(...args) } } catch (error) { return { error: toBackendError(error).toJSON() } }
  })

  // ---- engine events
  engine.client.on('prefs.changed', ({ key, value }) => {
    changes.set(key, value)
    if (key === 'logging.level') log.level = parseLogLevel(prefs.get(key))
  })
  // A question without a window that could show it.
  engine.client.on('prompt', () => { windows.open('transfers') })
  const running = new Set<string>()
  engine.client.on('transfer.removed', ({ id }) => { busy.delete(id) })
  engine.client.on('transfer.changed', ({ id, state }) => {
    if (['preparing', 'prompt', 'running'].includes(state)) busy.add(id); else busy.delete(id)
    if (state === 'running') running.add(id)
    else if (['complete', 'failed', 'stopped'].includes(state) && running.delete(id) && prefs.getBoolean('queue.window.open.transfer.stop', false)) windows.open('transfers')
  })

  // ---- targets of the operating system
  const opener = createOpener({
    engine: engine.client, windows, log,
    onError(e) { const { title, message } = toBackendError(e); void report('error', t(title), t(message)) },
  })
  openTargets = targets => { if (!ending.startAgain(targetArguments(targets))) void opener.open(targets) }
  app.on('second-instance', (_, _argv, folder, data) => {
    const given = (data as { args?: unknown } | null)?.args
    const args = Array.isArray(given) ? given.filter(a => typeof a === 'string') : []
    const targets = argumentTargets(args, folder, oauthSchemes)
    if (ending.startAgain(targetArguments(targets))) return
    if (targets.length) openTargets(targets)
    const recent = windows.list()[0]
    if (args.includes(NEW_BROWSER) || !recent) windows.open('browser', recent && NEW_WINDOW)
    else if (!targets.length) windows.reveal(recent)
  })

  installMenus({ engine: engine.client, windows, supportLog: join(paths.logs, 'uploadduck.log'), hidden })

  // ---- life cycle
  const restart = (args: string[]) => {
    const [execPath, own = []] = launchArguments()
    app.relaunch({ args: [...own, ...args], ...(execPath && { execPath }) })
  }
  const ending = createEnding({
    quit: () => app.quit(), exit: () => app.exit(), restart,
    active: () => hidden ? 0 : busy.size,
    async ask() {
      const { response } = await dialog.showMessageBox({
        type: 'question', title: app.getName(), message: t('Transfers are still running.'), detail: t('They are interrupted when you exit now. You can continue them later in the Transfers window.'),
        buttons: [t('Exit'), t('Cancel')], defaultId: 1, cancelId: 1, noLink: true,
      })
      if (response !== 0) windows.open('transfers')
      return response === 0
    },
    stop: () => Promise.allSettled([engine.stop(), states.flush()]),
  })
  app.on('before-quit', e => ending.beforeQuit(e))
  app.on('will-quit', e => ending.willQuit(e))
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' || ending.requested) app.quit() })
  app.on('activate', () => { if (!windows.list().length && !ending.startAgain([])) windows.open('browser') })
  // Windows and Linux end the session without a regular quit; the engine still gets the chance to save its state. macOS asks to quit.
  if (process.platform === 'win32') app.on('browser-window-created', (_, win) => { win.on('session-end', () => ending.shutdown()) })
  if (process.platform === 'linux') powerMonitor.on('shutdown', ((e: Electron.Event) => { e.preventDefault(); ending.shutdown() }) as () => void)

  // ---- first windows
  const targets = [...queue!, ...argumentTargets(userArguments, startFolder, oauthSchemes)]
  queue = undefined
  // A window for the target takes the place of the initial one.
  // Only macOS programs can be used without a window.
  const initial = process.platform !== 'darwin' || prefs.getBoolean('browser.open.untitled', true) || (prefs.getBoolean('browser.serialize', true) && hasFiles(paths.sessions))
  if (!targets.some(x => x.kind === 'url' || x.kind === 'bookmark') && initial) windows.open('browser')
  if (targets.length) openTargets(targets)
  updates.schedule(version => { void platform.notify(t('Update available'), t('UploadDuck {0} can be installed in the preferences.', version)) })
  log.info('Started', { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, locale })
}
