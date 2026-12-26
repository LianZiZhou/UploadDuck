import { app, BrowserWindow, screen } from 'electron'
import type { WebContents } from 'electron'
import { join } from 'node:path'
import type { Logger, OptionReader } from '../core/contracts/index.ts'
import type { EngineNews } from '../preload/client.ts'
import type { ShellEvents, WindowKind, WindowParams } from '../shared/api.ts'
import { t } from '../shared/i18n.ts'
import { placeWindow } from './bounds.ts'
import type { Rect, SizeRules } from './bounds.ts'
import { PAGE } from './security.ts'
import type { WindowStateStore } from './window-state.ts'

const KINDS: Record<WindowKind, SizeRules & { title: string; fixed?: boolean }> = {
  browser: { title: 'UploadDuck', width: 780, height: 560, minWidth: 480, minHeight: 320 },
  transfers: { title: 'Transfers', width: 760, height: 480, minWidth: 560, minHeight: 300 },
  info: { title: 'Info', width: 440, height: 560, minWidth: 380, minHeight: 400 },
  preferences: { title: 'Preferences', width: 740, height: 600, minWidth: 640, minHeight: 480 },
  bookmark: { title: 'Bookmark', width: 440, height: 560, minWidth: 380, minHeight: 240, fixed: true },
  activity: { title: 'Activity', width: 480, height: 320, minWidth: 360, minHeight: 200 },
  about: { title: 'About UploadDuck', width: 480, height: 470, minWidth: 320, minHeight: 200, fixed: true },
}
/** Face colour of the classic controls, so that a window never flashes white. */
const BACKGROUND = '#c0c0c0'
/** Parameters of a window that the user has opened: it neither restores the last sessions nor opens the default bookmark. */
export const NEW_WINDOW: WindowParams = { tab: 'new' }
/** A page that crashes again so soon will not recover by loading it once more. */
const CRASH_INTERVAL = 60_000

export interface ShellWindow {
  /** Also the `BrowserId` of browser windows. */
  readonly id: string
  readonly kind: WindowKind
  readonly win: BrowserWindow
  params: WindowParams
  /** Browser windows: has been given a server to connect to. */
  claimed: boolean
  /** Waits until the page is able to receive events. */
  send<K extends keyof ShellEvents>(event: K, payload: ShellEvents[K]): void
  setTitle(title: string): void
  /** Called when the page has built its bridge. */
  pageReady(): void
  /** The left mouse button is held down in the page. */
  pressed: boolean
  /** The page wants a connection to the engine, also after a restart of the engine. */
  usesEngine: boolean
  postEngine(news: EngineNews, port?: Electron.MessagePortMain): void
}
export interface WindowManager {
  /** Shows the existing window of single kinds, otherwise opens one. */
  open(kind: WindowKind, params?: WindowParams): ShellWindow
  notify(kind: WindowKind, params: WindowParams): void
  /** Brings a window to the front. */
  reveal(w: ShellWindow): void
  find(contents: WebContents): ShellWindow | undefined
  /** Most recently used first. */
  list(kind?: WindowKind): ShellWindow[]
  onChange(listener: () => void): void
}
export interface WindowManagerOptions {
  dist: string
  icon?: string
  prefs: OptionReader
  states: WindowStateStore
  log: Logger
  /** Automated tests run without visible windows. */
  hidden: boolean
  /** Resolves true to close a window whose page is stuck. */
  onHang(w: ShellWindow): Promise<boolean>
  /** A window was closed because its page kept crashing. */
  onCrash(): void
}

export function createWindowManager(options: WindowManagerOptions): WindowManager {
  const { prefs, states, log } = options
  const windows: ShellWindow[] = []
  const listeners: (() => void)[] = []
  const counters = new Map<WindowKind, number>()
  const changed = () => { for (const l of listeners) l() }
  const inspector = () => prefs.getBoolean('browser.info.inspector', true)

  function existing(kind: WindowKind, params: WindowParams): ShellWindow | undefined {
    if (kind === 'browser' || (kind === 'info' && !inspector())) return undefined
    const uuid = bookmarkOf(params)
    return windows.find(w => w.kind === kind && (kind !== 'bookmark' || (uuid !== undefined && bookmarkOf(w.params) === uuid)))
  }

  function create(kind: WindowKind, params: WindowParams): ShellWindow {
    const number = (counters.get(kind) ?? 0) + 1
    counters.set(kind, number)
    const rules = KINDS[kind]
    const saved = states.get(kind)
    const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const areas = [cursor, ...screen.getAllDisplays().filter(d => d.id !== cursor.id)].map(d => d.workArea)
    // Windows of fixed size follow their content; only their position is remembered.
    const bounds = placeWindow(rules, saved && rules.fixed ? { ...saved, width: rules.width, height: rules.height } : saved, areas, windows.map(w => w.win.getNormalBounds()))
    const win = new BrowserWindow({
      ...bounds, show: false, frame: false, roundedCorners: false, backgroundColor: BACKGROUND, title: t(rules.title),
      minWidth: rules.minWidth, minHeight: rules.minHeight, resizable: !rules.fixed, maximizable: !rules.fixed, fullscreenable: !rules.fixed,
      ...(options.icon && { icon: options.icon }),
      webPreferences: {
        preload: join(options.dist, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
        spellcheck: false, navigateOnDragDrop: false, devTools: !app.isPackaged,
      },
    })
    // On scaled displays a new window is a little too large and sizes read back are rounded up. Uncorrected, windows would grow with every start.
    win.setBounds(bounds)
    const initial = win.getNormalBounds()
    let ready = false
    const early: (() => void)[] = []
    const contents = win.webContents
    const w: ShellWindow = {
      id: `${kind}-${number}`, kind, win, params, claimed: params.host !== undefined, usesEngine: false, pressed: false,
      send(event, payload) {
        const send = () => { if (!contents.isDestroyed()) contents.send('shell-event', event, payload) }
        if (ready) send(); else early.push(send)
      },
      setTitle(title) { win.setTitle(title); changed() },
      pageReady() { ready = true; for (const send of early.splice(0)) send() },
      postEngine(news, port) { if (!contents.isDestroyed()) contents.postMessage('engine', news, port ? [port] : []) },
    }
    windows.unshift(w)

    const state = () => { if (ready) w.send('window.state', { maximized: win.isMaximized(), focused: win.isFocused(), fullscreen: win.isFullScreen() }) }
    const remember = () => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return
      const now = win.getNormalBounds()
      const exact = (side: keyof Rect) => now[side] === initial[side] ? bounds[side] : now[side]
      states.set(kind, { x: exact('x'), y: exact('y'), width: exact('width'), height: exact('height'), ...(win.isMaximized() && { maximized: true }) })
    }
    win.on('maximize', () => { state(); remember() })
    win.on('unmaximize', () => { state(); remember() })
    win.on('enter-full-screen', state)
    win.on('leave-full-screen', state)
    win.on('resize', remember)
    win.on('move', remember)
    win.on('blur', state)
    win.on('focus', () => {
      windows.splice(windows.indexOf(w), 1)
      windows.unshift(w)
      state()
      changed()
    })
    // Titles come from `window.setTitle`; the document's own title is the same for all windows.
    win.on('page-title-updated', e => e.preventDefault())
    win.on('closed', () => {
      windows.splice(windows.indexOf(w), 1)
      // An info window cannot work without the connection of its browser window.
      if (kind === 'browser') for (const info of windows.filter(o => o.kind === 'info' && o.params.browserId === w.id)) info.win.close()
      changed()
    })
    win.once('ready-to-show', () => {
      if (options.hidden) return
      if (saved?.maximized && !rules.fixed) win.maximize()
      win.show()
    })

    contents.on('before-mouse-event', (_, mouse) => { if (mouse.button === 'left' && mouse.type !== 'mouseMove') w.pressed = mouse.type === 'mouseDown' })

    let crashed = -Infinity
    // Only a new document loses the bridge; `did-start-loading` also reports navigations that were refused.
    contents.on('did-navigate', () => { ready = false; w.usesEngine = false })
    contents.on('did-fail-load', (_, code, description) => log.error('Window failed to load', { window: w.id, code, description }))
    contents.on('preload-error', (_, path, error) => log.error('Preload script failed', { path, message: error.message }))
    contents.on('console-message', e => { if (e.level === 'error') log.error(`window ${w.id}: ${e.message}`) })
    contents.on('render-process-gone', (_, { reason, exitCode }) => {
      if (reason === 'clean-exit') return
      log.error('Window process ended', { window: w.id, reason, exitCode })
      // One reload repairs an accident; a page that keeps crashing must not loop.
      const again = Date.now() - crashed < CRASH_INTERVAL
      crashed = Date.now()
      if (again) { win.destroy(); options.onCrash() } else contents.reload()
    })
    // The page draws the caption bar, so a stuck page takes the button to close it along.
    let hanging = false
    win.on('unresponsive', () => {
      if (hanging) return
      hanging = true
      log.warn('Window does not respond', { window: w.id })
      void options.onHang(w).then(close => { if (close && hanging && !win.isDestroyed()) win.destroy(); hanging = false })
    })
    win.on('responsive', () => { hanging = false })
    void contents.setVisualZoomLevelLimits(1, 1).catch(() => {})
    // The failure itself is reported by did-fail-load.
    win.loadURL(PAGE).catch(() => {})
    changed()
    return w
  }

  function reveal({ win }: ShellWindow): void {
    if (options.hidden || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
  }

  return {
    reveal,
    open(kind, params = {}) {
      const w = existing(kind, params)
      if (!w) return create(kind, params)
      if (Object.keys(params).length) { w.params = params; w.send('window.params', params) }
      reveal(w)
      return w
    },
    notify(kind, params) {
      // Without the inspector every info window belongs to a fixed selection.
      if (kind === 'info' && !inspector()) return
      for (const w of windows) if (w.kind === kind) { w.params = params; w.send('window.params', params) }
    },
    find: contents => windows.find(w => !w.win.isDestroyed() && w.win.webContents === contents),
    list: kind => windows.filter(w => kind === undefined || w.kind === kind),
    onChange(listener) { listeners.push(listener) },
  }
}

function bookmarkOf(params: WindowParams): string | undefined { return params.bookmarkUuid ?? params.host?.uuid }
