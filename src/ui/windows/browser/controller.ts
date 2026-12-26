import type { ArchiveFormat, Credentials, Host, RemoteItem } from '../../../core/contracts/index.ts'
import { isCanceled } from '../../../core/errors.ts'
import { refOf } from '../../../core/util/paths.ts'
import type { BookmarkSource, DuckBridge, ShellMethods, WindowParams } from '../../../shared/api.ts'
import { command } from '../../../shared/commands.ts'
import { t } from '../../../shared/i18n.ts'
import { LINKS } from '../../../shared/links.ts'
import { completions } from './bookmark-list.ts'
import { createBookmarks } from './bookmarks.ts'
import type { RemoteClipboard } from './clipboard.ts'
import { toggleColumn } from './columns.ts'
import { isEnabled } from './command-state.ts'
import type { CommandContext, Pane } from './command-state.ts'
import { canGo } from './history.ts'
import { directoryRef, isNavigable } from './items.ts'
import { createLogBuffer } from './log-buffer.ts'
import { createOperations } from './operations.ts'
import type { Prefs } from './prefs.ts'
import { createSession } from './session.ts'
import { createStore } from './store.ts'
import { parseToolbar } from './toolbar-config.ts'
import type { Ui } from './ui.ts'

export type AppInfo = Awaited<ReturnType<ShellMethods['app.info']>>
export interface WindowState {
  pane: Pane
  bookmarkFilter: string
  logOpen: boolean
  /** Shown in the status bar instead of the last message. */
  hint?: string
  /** Asks a field to take the focus; the number makes every request different. */
  focus?: { field: 'search' | 'quickConnect'; request: number }
}
export interface Page {
  /** The focus is in a text field, which handles the editing commands itself. */
  textFocused(): boolean
  edit(action: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'): void
}
export interface ControllerOptions { id: string; params: WindowParams; duck: Pick<DuckBridge, 'engine' | 'shell'>; prefs: Prefs; ui: Ui; info: AppInfo; clipboard: RemoteClipboard; page: Page; activateWindow: (id: string) => void }
/** Opened with `File > New Browser`: neither the workspace nor the default bookmark is opened. */
export const NEW_WINDOW = 'new'

export type Controller = ReturnType<typeof createController>
/** Connects the parts of a browser window and executes its commands. */
export function createController({ id, params, duck, prefs, ui, info, clipboard, page, activateWindow }: ControllerOptions) {
  const { engine, shell } = duck
  const store = createStore<WindowState>({ pane: 'bookmarks', bookmarkFilter: '', logOpen: prefs.bool('browser.logdrawer.open') })
  const log = createLogBuffer()
  const setPane = (pane: Pane) => store.set({ pane })
  const session = createSession({
    id, engine, prefs, onError: ui.error,
    onClosed: () => { if (prefs.bool('browser.disconnect.bookmarks.show')) setPane('bookmarks') },
  })
  const operations = createOperations({ id, duck, session, prefs, ui, clipboard, platform: info.platform })
  const bookmarks = createBookmarks({ duck, prefs, ui, session, operations })
  let hintTimer: ReturnType<typeof setTimeout> | undefined
  /** Shows a text in the status bar for a while. */
  function showHint(hint: string | undefined) {
    clearTimeout(hintTimer)
    store.set({ hint })
    if (hint) hintTimer = setTimeout(() => store.set({ hint: undefined }), 10_000)
  }
  /** Set once the user agreed to close the window. */
  let closing = false

  function context(): CommandContext {
    const s = session.store.get(), w = store.get()
    const { descriptor, capabilities } = s.connection ?? {}
    return {
      pane: w.pane, logOpen: w.logOpen, connected: s.status === 'connected', busy: s.busy || s.status === 'connecting', view: s.view, showHidden: s.showHidden,
      ...(s.workdir && { workdir: s.workdir, target: operations.target() }), ...(descriptor && { descriptor }), ...(capabilities && { capabilities }),
      selection: w.pane === 'files' ? session.selected() : [], bookmarks: w.pane === 'files' ? [] : bookmarks.selected(w.pane),
      bookmarkOpen: bookmarks.store.get().bookmarks.some(b => b.uuid === s.host?.uuid),
      canBack: canGo(s.history, -1), canForward: canGo(s.history, 1), toolbarVisible: prefs.bool('browser.toolbar.visible'), editing: page.textFocused(),
      helpUrl: descriptor?.help || LINKS.help, issuesUrl: LINKS.issues,
    }
  }

  // ---- connection
  async function mayDisconnect(): Promise<boolean> {
    const { status, host } = session.store.get()
    return status !== 'connected' || operations.confirm('browser.confirm.disconnect', { title: t('Disconnect'), message: t('Do you want to close the connection to {0}?', host!.nickname || host!.hostname), ok: t('Disconnect') })
  }
  async function connect(host: Host, credentials?: Credentials) {
    if (!await mayDisconnect()) return
    log.clear()
    setPane('files')
    if (!await session.connect(host, credentials) && session.store.get().status === 'idle') setPane('bookmarks')
  }
  async function disconnect() {
    if (!await mayDisconnect()) return
    await session.disconnect()
    if (prefs.bool('browser.disconnect.bookmarks.show')) setPane('bookmarks')
  }
  async function openConnection(host?: Host) {
    const answer = await ui.connection(host)
    if (answer) await connect(answer.host, answer.credentials)
  }
  /** Nickname or address of a bookmark, a host name, or a URL. */
  async function quickConnect(text: string) {
    const input = text.trim()
    if (!input) return
    const { bookmarks: hosts, history, descriptors } = bookmarks.store.get()
    const known = completions([...hosts, ...history], input, descriptors, Infinity).find(c => [c.value, c.label, c.host.nickname].some(x => x?.toLowerCase() === input.toLowerCase()))
    await connect(known?.host ?? await engine.call('host.parse', input))
  }

  // ---- start and end
  async function start() {
    // Connecting must not wait for the bookmarks.
    const loaded = bookmarks.start()
    loaded.catch(report)
    if (await session.resume()) { setPane('files'); return }
    if (params.host) { await connect(params.host); return }
    if (params.tab === NEW_WINDOW) return
    const [first, ...others] = prefs.bool('browser.serialize') ? await engine.call('workspace.restore') : []
    if (first) {
      for (const host of others) await shell.call('window.open', 'browser', { host })
      await connect(first)
      return
    }
    const wanted = params.bookmarkUuid ?? prefs.get('browser.open.bookmark.default')
    if (!wanted) return
    await loaded
    const host = bookmarks.store.get().bookmarks.find(b => b.uuid === wanted)
    if (host) await connect(host)
  }
  /** Returns false when the window has to stay open until the user has agreed. */
  function beforeClose(): boolean {
    if (closing || session.store.get().status !== 'connected' || !prefs.bool('browser.confirm.disconnect')) return true
    mayDisconnect().then(async ok => { if (ok) { closing = true; await shell.call('window.control', 'close') } }).catch(report)
    return false
  }
  const report = (e: unknown) => { void ui.error(e) }

  // ---- info window follows the selection
  let notifyTimer: ReturnType<typeof setTimeout> | undefined
  function infoParams(): WindowParams {
    const { workdir } = session.store.get()
    const items = store.get().pane === 'files' ? session.selected() : []
    return { browserId: id, items: items.length ? items.map(refOf) : workdir ? [workdir] : [] }
  }
  let lastSelection = session.store.get().selection
  const offSelection = session.store.subscribe(() => {
    const { selection, status } = session.store.get()
    if (selection === lastSelection) return
    lastSelection = selection
    if (status !== 'connected' || !prefs.bool('browser.info.inspector')) return
    clearTimeout(notifyTimer)
    notifyTimer = setTimeout(() => { shell.call('window.notify', 'info', infoParams()).catch(report) }, 200)
  })

  // ---- commands
  const files = () => session.selected()
  const one = () => files()[0]!
  const pane = () => store.get().pane
  const source = (): BookmarkSource => { const p = pane(); return p === 'files' ? 'bookmarks' : p }
  const focus = (field: 'search' | 'quickConnect') => store.set({ focus: { field, request: (store.get().focus?.request ?? 0) + 1 } })
  const togglePane = (p: Pane) => setPane(pane() === p ? 'files' : p)
  async function open(item: RemoteItem) {
    if (isNavigable(item)) await session.navigate(item)
    else if (item.attributes.previousVersion || prefs.bool('browser.doubleclick.edit')) await operations.edit([item])
    else await operations.download([item])
  }
  const editing = (action: Parameters<Page['edit']>[0], otherwise?: () => unknown) => () => page.textFocused() ? page.edit(action) : otherwise?.()
  const text = (args: unknown) => typeof args === 'string' ? args : undefined
  const urlsFor = async (kind: string | undefined) => { const urls = await operations.urls(files()); return urls.find(u => u.kind === kind) ?? urls[0] }

  const actions: Record<string, (args?: unknown) => unknown> = {
    'file.newBrowser': () => shell.call('window.open', 'browser', { tab: NEW_WINDOW }),
    'file.openConnection': () => openConnection(),
    'file.newDownload': () => operations.newDownload(),
    'file.newFolder': () => operations.newFolder(),
    'file.newVault': () => operations.newVault(),
    'file.newFile': () => operations.newFile(),
    'file.newSymlink': () => operations.newSymlink(one()),
    'file.rename': () => session.edit([...session.store.get().selection][0]),
    'file.duplicate': () => operations.duplicateAs(one()),
    'file.openUrl': async args => { if (args === undefined) return operations.openWeb(files()); const u = await urlsFor(text(args)); if (u) await operations.openUrls(u.urls) },
    'file.edit': () => operations.edit(files()),
    'file.editWith': args => operations.edit(files(), text(args)),
    'file.info': () => shell.call('window.open', 'info', infoParams()),
    'file.download': () => operations.download(files()),
    'file.downloadAs': () => operations.downloadAs(one()),
    'file.downloadTo': () => operations.downloadTo(files()),
    'file.upload': args => Array.isArray(args) ? operations.upload(args as string[]) : operations.chooseUpload(),
    'file.synchronize': () => operations.synchronize(files()),
    'file.share': () => operations.share(one(), 'download'),
    'file.requestFiles': () => operations.share(one(), 'upload'),
    'file.delete': () => operations.remove(files()),
    'file.revert': () => operations.revert(files()),
    'file.restore': () => operations.restore(files()),
    'file.createArchive': args => operations.archive(files(), (text(args) ?? session.store.get().connection!.capabilities.archive[0]) as ArchiveFormat),
    'file.expandArchive': () => operations.expand(files()),
    'file.print': () => operations.print(),
    'file.close': () => shell.call('window.control', 'close'),
    'app.quit': () => shell.call('app.quit'),
    'edit.undo': editing('undo'),
    'edit.redo': editing('redo'),
    'edit.cut': editing('cut', () => operations.copy(files(), true)),
    'edit.copy': editing('copy', () => operations.copy(files(), false)),
    'edit.copyUrl': async args => { const u = await urlsFor(text(args)); if (u) await operations.copyUrls(u.urls) },
    'edit.paste': editing('paste', () => operations.paste()),
    'edit.selectAll': editing('selectAll', () => { const p = pane(); if (p === 'files') session.selectAll(); else bookmarks.select(new Set(bookmarks.store.get()[p].map(h => h.uuid))) }),
    'edit.find': () => focus('search'),
    'edit.preferences': () => shell.call('window.open', 'preferences'),
    'view.toggleToolbar': () => prefs.set('browser.toolbar.visible', String(!prefs.bool('browser.toolbar.visible'))),
    'view.customizeToolbar': async () => {
      const answer = await ui.toolbar(parseToolbar(prefs.get('browser.toolbar')), prefs.bool('browser.toolbar.labels'))
      if (!answer) return
      prefs.set('browser.toolbar', answer.items.join(','))
      prefs.set('browser.toolbar.labels', String(answer.labels))
      prefs.set('browser.toolbar.visible', 'true')
    },
    'view.columns': args => { const c = text(args); if (c) prefs.set('browser.columns', toggleColumn(prefs.get('browser.columns').split(','), c).join(',')) },
    'view.list': () => session.setView('list'),
    'view.outline': () => session.setView('outline'),
    'view.hidden': () => session.setShowHidden(!session.store.get().showHidden),
    'view.encoding': async args => { const encoding = text(args); if (encoding) { await session.call('browser.setEncoding', id, encoding); await session.refresh() } },
    'view.logDrawer': () => { const logOpen = !store.get().logOpen; store.set({ logOpen }); prefs.set('browser.logdrawer.open', String(logOpen)) },
    'go.refresh': () => session.refresh(),
    'go.folder': async () => {
      const { workdir } = session.store.get()
      const path = await ui.text({ title: t('Go to Folder'), message: t('Enter the path of the folder:'), value: workdir!.path, ok: t('Go'), icon: 'folder-open' })
      if (path) { setPane('files'); await session.goTo(path) }
    },
    'go.back': () => session.go(-1),
    'go.forward': () => session.go(1),
    'go.up': () => session.up(),
    'go.inside': () => session.navigate(directoryRef(one())),
    'go.quickConnect': () => { prefs.set('browser.toolbar.visible', 'true'); focus('quickConnect') },
    'go.search': () => { const { filter } = session.store.get(); setPane('files'); if (filter.trim()) return session.find(filter); focus('search') },
    'go.sendCommand': () => operations.sendCommand(),
    'go.terminal': () => { const { host, workdir } = session.store.get(); const [item] = files(); return shell.call('shell.openTerminal', host!, item && isNavigable(item) ? item.path : workdir!.path) },
    'go.stop': () => { if (session.store.get().status === 'connecting') { setPane('bookmarks'); return session.disconnect() } session.stop() },
    'go.disconnect': disconnect,
    'bookmark.toggle': () => setPane(pane() === 'files' ? 'bookmarks' : 'files'),
    'bookmark.new': async () => { const [from] = pane() === 'history' || pane() === 'bonjour' ? bookmarks.selected(source()) : []; await bookmarks.create(from); if (pane() !== 'files') setPane('bookmarks') },
    'bookmark.edit': () => { const { host } = session.store.get(); const h = pane() === 'files' ? host : bookmarks.selected(source())[0]; return h && bookmarks.edit(h) },
    'bookmark.delete': () => bookmarks.remove(source(), bookmarks.selected(source())),
    'bookmark.duplicate': async () => { await bookmarks.duplicate(bookmarks.selected(source())); setPane('bookmarks') },
    'bookmark.import': () => bookmarks.importDialog(),
    'bookmark.export': () => bookmarks.exportDialog(bookmarks.selected(source())),
    'bookmark.sortNickname': () => bookmarks.sort('nickname'),
    'bookmark.sortHostname': () => bookmarks.sort('hostname'),
    'bookmark.sortProtocol': () => bookmarks.sort('protocol'),
    'bookmark.history': () => togglePane('history'),
    'bookmark.bonjour': () => togglePane('bonjour'),
    'bookmark.list': args => { const host = bookmarks.store.get().bookmarks.find(b => b.uuid === args); return host && connect(host) },
    'window.minimize': () => shell.call('window.control', 'minimize'),
    'window.transfers': () => shell.call('window.open', 'transfers'),
    'window.activity': () => shell.call('window.open', 'activity'),
    'window.list': args => { const target = text(args); if (target) activateWindow(target) },
    'help.help': () => shell.call('shell.openExternal', context().helpUrl),
    'help.log': () => shell.call('shell.openPath', info.logFile),
    'help.report': () => shell.call('shell.openExternal', LINKS.issues),
    'help.updates': () => shell.call('window.open', 'preferences', { tab: 'update' }),
    'help.licenses': () => shell.call('window.open', 'about', { tab: 'licenses' }),
    'help.about': () => shell.call('window.open', 'about'),
  }
  /** Runs a command if it is available. Every failure ends in a message box. */
  async function run(commandId: string, args?: unknown): Promise<void> {
    const action = actions[command(commandId).id]
    if (!action || !isEnabled(commandId, context())) return
    await attempt(() => action(args))
  }
  async function attempt(work: () => unknown): Promise<void> {
    try { await work() } catch (e) { if (!isCanceled(e)) await ui.error(e) }
  }

  const off = [
    offSelection,
    engine.on('log', l => { if (l.browser === id) log.add(l.kind, l.line) }),
    // The native menu has already served text fields.
    shell.on('command', c => { if (!(page.textFocused() && c.command.startsWith('edit.') && c.command !== 'edit.find' && c.command !== 'edit.preferences')) void run(c.command, c.args) }),
    shell.on('open-host', ({ host }) => { void attempt(() => connect(host)) }),
  ]
  return {
    id, store, session, operations, bookmarks, prefs, log, info, ui, clipboard, showHint,
    commands: Object.keys(actions),
    start: () => attempt(start), context, run, attempt, setPane, beforeClose,
    connect: (host: Host) => attempt(() => connect(host)),
    openConnection: (host?: Host) => attempt(() => openConnection(host)),
    quickConnect: (input: string) => attempt(() => quickConnect(input)),
    open: (item: RemoteItem) => attempt(() => open(item)),
    dispose() { clearTimeout(notifyTimer); clearTimeout(hintTimer); for (const f of off) f(); session.dispose(); bookmarks.dispose(); prefs.dispose() },
  }
}
