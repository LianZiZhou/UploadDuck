import type { ArchiveFormat, Credentials, Host, PathRef, RemoteItem } from '../../../core/contracts/index.ts'
import { isCanceled } from '../../../core/errors.ts'
import { refOf } from '../../../core/util/paths.ts'
import type { BookmarkSource, DuckBridge, ShellMethods, WindowParams } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { LINKS } from '../../../shared/links.ts'
import { completions } from './bookmark-list.ts'
import { splitPassword } from '../bookmark/draft.ts'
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
import type { SessionState } from './session.ts'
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

  /** What the window shows now. Menus keep it for the time they are open, see `run`. */
  function context(): CommandContext {
    const s = session.store.get(), w = store.get()
    const { descriptor, capabilities } = s.connection ?? {}
    return {
      connectionId: session.connectionId(), pane: w.pane, logOpen: w.logOpen, connected: s.status === 'connected', busy: s.busy || s.status === 'connecting', view: s.view, showHidden: s.showHidden,
      ...(s.workdir && { workdir: s.workdir, target: operations.target() }), ...(descriptor && { descriptor }), ...(capabilities && { capabilities }),
      selection: w.pane === 'files' ? session.selected() : [], bookmarks: w.pane === 'files' ? [] : visibleBookmarks(w.pane).filter(h => bookmarks.store.get().selection.has(h.uuid)), vaults: prefs.bool('cryptomator.enable'),
      bookmarkOpen: bookmarks.store.get().bookmarks.some(b => b.uuid === s.host?.uuid),
      ...vaultState(s), canBack: canGo(s.history, -1), canForward: canGo(s.history, 1), toolbarVisible: prefs.bool('browser.toolbar.visible'), editing: page.textFocused(),
      helpUrl: descriptor?.help || LINKS.help, issuesUrl: LINKS.issues,
    }
  }

  /** Vault around the open folder, or the open folder itself while it shows the encrypted files of a locked one. */
  function vaultState({ connection, workdir, listings }: SessionState): Pick<CommandContext, 'vault' | 'lockedVault'> {
    if (connection?.vault !== undefined) return { vault: session.folder(connection.vault) }
    const locked = workdir && listings.get(workdir.path)?.items.some(i => i.name === 'vault.cryptomator' || i.name === 'masterkey.cryptomator')
    return locked ? { lockedVault: workdir } : {}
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
    if (known) { await connect(known.host); return }
    const { url, password } = splitPassword(input)
    const host = await engine.call('host.parse', url)
    await (password === undefined ? connect(host) : connect(host, { ...(host.username && { username: host.username }), password, save: false }))
  }

  /** Space on a Mac. */
  async function quickLook() {
    const [item, more] = session.selected()
    if (item && !more && item.type === 'file') await shell.call('shell.quickLook', await session.call('files.preview', id, refOf(item)))
  }

  // ---- files opened with the application: dock icon, second start, command line
  /** The current folder, if files can be stored there. */
  function receivingFolder(): PathRef | undefined {
    const { workdir } = session.store.get()
    return workdir && isEnabled('file.upload', { ...context(), pane: 'files', target: workdir }) ? workdir : undefined
  }
  async function chooseServer(): Promise<{ host: Host; credentials?: Credentials } | undefined> {
    // The files may arrive before the bookmarks of a new window.
    await bookmarks.start()
    const { bookmarks: all, descriptors } = bookmarks.store.get()
    const open = receivingFolder() && session.store.get().host
    // The open server need not be a bookmark.
    const hosts = [...(open && !all.some(h => h.uuid === open.uuid) ? [open] : []), ...all.filter(h => !h.readOnly)]
    if (!hosts.length) return ui.connection()
    const recent = hosts.reduce((a, b) => (b.lastAccessed ?? 0) > (a.lastAccessed ?? 0) ? b : a)
    const { uuid } = hosts.find(h => h.uuid === session.store.get().host?.uuid) ?? recent
    const host = await ui.chooseHost({ hosts, descriptors, selected: uuid })
    return host && { host }
  }
  /** Files that wait for the answer. The system may hand over every file of a selection separately. */
  let waiting: string[] | undefined
  /** Always asks for the server, because the window in front may show another one than the user has in mind. */
  async function uploadOpened(paths: string[]) {
    if (waiting) { waiting.push(...paths); return }
    const files = waiting = [...paths]
    let host: Host
    try {
      const choice = await chooseServer()
      if (!choice) return
      host = choice.host
      // A connection that this window has got in the meantime is left alone.
      if (session.store.get().status === 'idle') {
        await connect(host, choice.credentials)
        if (session.store.get().status !== 'connected') return
      }
    } finally { waiting = undefined }
    const folder = session.store.get().host?.uuid === host.uuid ? receivingFolder() : undefined
    if (folder) { setPane('files'); await operations.upload(files, folder) } else await operations.uploadTo(host, files)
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
    await loaded
    if (!bookmarks.store.get().bookmarks.length && !prefs.bool('bookmark.import.offered')) {
      prefs.set('bookmark.import.offered', 'true')
      await bookmarks.offerImport()
    }
    if (!wanted) return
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
  function infoParams({ workdir, selection: items }: Pick<CommandContext, 'workdir' | 'selection'> = context()): WindowParams {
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
  const pane = () => store.get().pane
  const visibleBookmarks = (source: BookmarkSource) => bookmarks.visible(source, store.get().bookmarkFilter)
  const sourceOf = (p: Pane): BookmarkSource => p === 'files' ? 'bookmarks' : p
  const focus = (field: 'search' | 'quickConnect') => store.set({ focus: { field, request: (store.get().focus?.request ?? 0) + 1 } })
  const togglePane = (p: Pane) => setPane(pane() === p ? 'files' : p)
  async function open(item: RemoteItem) {
    if (isNavigable(item)) await session.navigate(item)
    else if (item.attributes.previousVersion || prefs.bool('browser.doubleclick.edit')) await operations.edit([item])
    else await operations.download([item])
  }
  const editing = (action: Parameters<Page['edit']>[0], otherwise?: Action) => (args: unknown, at: CommandContext) => page.textFocused() ? page.edit(action) : otherwise?.(args, at)
  const text = (args: unknown) => typeof args === 'string' ? args : undefined
  /** By label, since there can be several signed addresses, or by kind. */
  const urlsFor = async (items: RemoteItem[], wanted: string | undefined) => { const urls = await operations.urls(items); return urls.find(u => u.label === wanted) ?? urls.find(u => u.kind === wanted) ?? urls[0] }

  /** Work on `at`, not on the present selection: it may have changed since the user opened the menu. */
  type Action = (args: unknown, at: CommandContext) => unknown
  const actions: Record<string, Action> = {
    'file.newBrowser': () => shell.call('window.open', 'browser', { tab: NEW_WINDOW }),
    'file.openConnection': () => openConnection(),
    'file.newDownload': () => operations.newDownload(),
    'file.newFolder': (_, at) => operations.newFolder(at.target!),
    'file.newVault': (_, at) => operations.newVault(at.target!),
    'file.newFile': (_, at) => operations.newFile(at.target!),
    'file.newSymlink': (_, at) => operations.newSymlink(at.selection[0]!),
    'file.rename': (_, at) => session.edit(session.keyOf(at.selection[0]!)),
    'file.duplicate': (_, at) => operations.duplicateAs(at.selection[0]!),
    'file.unlockVault': (_, at) => operations.unlockVault(at.selection[0] ?? at.lockedVault!),
    'file.lockVault': (_, at) => operations.lockVault(at.selection[0] ?? at.vault!),
    'file.openUrl': async (args, at) => { if (args === undefined) return operations.openWeb(at.selection); const u = await urlsFor(at.selection, text(args)); if (u) await operations.openUrls(u.urls) },
    'file.edit': (_, at) => operations.edit(at.selection),
    'file.editWith': (args, at) => operations.edit(at.selection, text(args)),
    'file.info': (_, at) => shell.call('window.open', 'info', infoParams(at)),
    'file.download': (_, at) => operations.download(at.selection),
    'file.downloadAs': (_, at) => operations.downloadAs(at.selection[0]!),
    'file.downloadTo': (_, at) => operations.downloadTo(at.selection),
    'file.upload': (_, at) => operations.chooseUpload(at.target!),
    'file.synchronize': (_, at) => operations.synchronize(at.selection[0] ?? at.workdir!),
    'file.share': (_, at) => operations.share(at.selection[0]!, 'download'),
    'file.requestFiles': (_, at) => operations.share(at.selection[0]!, 'upload'),
    'file.delete': (_, at) => operations.remove(at.selection),
    'file.revert': (_, at) => operations.revert(at.selection),
    'file.restore': (_, at) => operations.restore(at.selection),
    'file.createArchive': (args, at) => operations.archive(at.selection, (text(args) ?? at.capabilities!.archive[0]) as ArchiveFormat),
    'file.expandArchive': (_, at) => operations.expand(at.selection),
    'file.print': () => operations.print(),
    'file.close': () => shell.call('window.control', 'close'),
    'app.quit': () => shell.call('app.quit'),
    'edit.undo': editing('undo'),
    'edit.redo': editing('redo'),
    'edit.cut': editing('cut', (_, at) => operations.copy(at.selection, true)),
    'edit.copy': editing('copy', (_, at) => operations.copy(at.selection, false)),
    'edit.copyUrl': async (args, at) => { const u = await urlsFor(at.selection, text(args)); if (u) await operations.copyUrls(u.urls) },
    'edit.paste': editing('paste', (_, at) => operations.paste(at.target!)),
    'edit.selectAll': editing('selectAll', () => { const p = pane(); if (p === 'files') session.selectAll(); else bookmarks.select(new Set(visibleBookmarks(p).map(h => h.uuid))) }),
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
    'go.inside': (_, at) => session.navigate(directoryRef(at.selection[0]!)),
    'go.quickConnect': async () => {
      if (parseToolbar(prefs.get('browser.toolbar')).includes('quick.connect')) { prefs.set('browser.toolbar.visible', 'true'); focus('quickConnect'); return }
      const address = await ui.text({ title: t('Quick Connect'), message: t('Enter a server name, an address or the name of a bookmark:'), ok: t('Connect'), icon: 'connect' })
      if (address) await quickConnect(address)
    },
    'go.search': () => { const { filter } = session.store.get(); setPane('files'); if (filter.trim()) return session.find(filter); focus('search') },
    'go.sendCommand': () => operations.sendCommand(),
    'go.terminal': (_, at) => { const [item] = at.selection; return shell.call('shell.openTerminal', session.store.get().host!, item && isNavigable(item) ? item.path : at.workdir!.path) },
    'go.stop': () => { if (session.store.get().status === 'connecting') { setPane('bookmarks'); return session.disconnect() } session.stop() },
    'go.disconnect': disconnect,
    'bookmark.toggle': () => setPane(pane() === 'files' ? 'bookmarks' : 'files'),
    'bookmark.new': async (_, at) => { await bookmarks.create(at.pane === 'history' || at.pane === 'bonjour' ? at.bookmarks[0] : undefined); if (pane() !== 'files') setPane('bookmarks') },
    'bookmark.edit': (_, at) => { const h = at.pane === 'files' ? session.store.get().host : at.bookmarks[0]; return h && bookmarks.edit(h) },
    'bookmark.delete': (_, at) => bookmarks.remove(sourceOf(at.pane), at.bookmarks),
    'bookmark.duplicate': async (_, at) => { await bookmarks.duplicate(at.bookmarks); setPane('bookmarks') },
    'bookmark.import': () => bookmarks.importDialog(),
    'bookmark.export': (_, at) => bookmarks.exportDialog(at.bookmarks),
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
    'help.help': (_, at) => shell.call('shell.openExternal', at.helpUrl),
    'help.log': () => shell.call('shell.openPath', info.logFile),
    'help.report': () => shell.call('shell.openExternal', LINKS.issues),
    'help.updates': () => shell.call('window.open', 'preferences', { tab: 'update' }),
    'help.licenses': () => shell.call('window.open', 'about', { tab: 'licenses' }),
    'help.about': () => shell.call('window.open', 'about'),
  }
  /**
   * Runs a command if it is available. Every failure ends in a message box. Menus pass the state in which they were opened, so
   * that a command gets the files that were selected then.
   */
  async function run(commandId: string, args?: unknown, at: CommandContext = context()): Promise<void> {
    const action = actions[commandId]
    if (!action || !isEnabled(commandId, at)) return
    // The files of an earlier connection do not mean anything on this one.
    if (at.connected && at.connectionId !== session.connectionId() && at.pane === 'files') return
    await attempt(() => action(args, at))
  }
  async function attempt(work: () => unknown): Promise<void> {
    try { await work() } catch (e) { if (!isCanceled(e)) await ui.error(e) }
  }

  const off = [
    offSelection,
    engine.on('log', l => { if (l.browser === id) log.add(l.kind, l.line) }),
    shell.on('command', c => {
      if (c.command === 'file.upload' && Array.isArray(c.args)) { void attempt(() => uploadOpened(c.args as string[])); return }
      // The native menu has already served text fields.
      if (!(page.textFocused() && c.command.startsWith('edit.') && c.command !== 'edit.find' && c.command !== 'edit.preferences')) void run(c.command, c.args)
    }),
    // Any web page can open such an address. It must not end a connection or a login in progress.
    shell.on('open-host', ({ host }) => { void attempt(() => session.store.get().status === 'idle' ? connect(host) : shell.call('window.open', 'browser', { host })) }),
  ]
  return {
    id, store, session, operations, bookmarks, prefs, log, info, ui, clipboard, showHint,
    commands: Object.keys(actions),
    start: () => attempt(start), context, run, attempt, setPane, beforeClose,
    connect: (host: Host) => attempt(() => connect(host)),
    openConnection: (host?: Host) => attempt(() => openConnection(host)),
    quickConnect: (input: string) => attempt(() => quickConnect(input)),
    open: (item: RemoteItem) => attempt(() => open(item)),
    quickLook: () => attempt(quickLook),
    dispose() { clearTimeout(notifyTimer); clearTimeout(hintTimer); for (const f of off) f(); session.dispose(); bookmarks.dispose(); clipboard.close(); prefs.dispose() },
  }
}
