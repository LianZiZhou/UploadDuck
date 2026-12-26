import type { Credentials, Host, PathRef, RemoteItem } from '../../../core/contracts/index.ts'
import { toBackendError } from '../../../core/errors.ts'
import { dirname, isDescendant, normalizePath } from '../../../core/util/paths.ts'
import type { BrowserState, DuckBridge, EngineMethods } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import type { Sort } from './columns.ts'
import { emptyHistory, step, visit } from './history.ts'
import type { History } from './history.ts'
import { directoryRef, folderAt } from './items.ts'
import type { Prefs } from './prefs.ts'
import { buildRows, buildSearchRows } from './rows.ts'
import type { Listing, Row } from './rows.ts'
import { createStore } from './store.ts'

export type View = 'list' | 'outline'
export interface Search { query: string; directory: string; results: RemoteItem[]; running: boolean; collapsed: ReadonlySet<string> }
export interface SessionState {
  status: 'idle' | 'connecting' | 'connected'
  /** Server that is connected or being connected. */
  host?: Host
  connection?: BrowserState
  workdir?: PathRef
  history: History
  listings: ReadonlyMap<string, Listing>
  expanded: ReadonlySet<string>
  /** Row keys. */
  selection: ReadonlySet<string>
  view: View
  sort: Sort
  showHidden: boolean
  filter: string
  search?: Search
  editing?: { key: string; column: string }
  busy: boolean
  message: string
}
export interface SessionOptions {
  id: string
  engine: DuckBridge['engine']
  prefs: Prefs
  /** Reports a failure; resolves true when the user wants to try again. */
  onError: (error: unknown, options?: { retry?: boolean }) => Promise<boolean>
  /** The connection has ended and is not opened again. */
  onClosed?: () => void
}
/** Folders kept in memory in addition to the visible ones. The engine has its own cache. */
const CACHED = 200
const NOTHING: ReadonlySet<string> = new Set()
/** Commands that change files. Their results are selected. */
const CHANGES = /^files\.(?!urls|preview|size|share)/
const DISCONNECTED = {
  status: 'idle', host: undefined, connection: undefined, workdir: undefined, history: emptyHistory, listings: new Map<string, Listing>(),
  expanded: NOTHING, selection: NOTHING, filter: '', search: undefined, editing: undefined, message: '',
} as const
const ROW_INPUTS = ['workdir', 'listings', 'expanded', 'view', 'sort', 'showHidden', 'filter', 'search'] as const

export type Session = ReturnType<typeof createSession>
/** Connection, folder contents, navigation and search of one browser window. */
export function createSession({ id, engine, prefs, onError, onClosed }: SessionOptions) {
  const store = createStore<SessionState>({
    ...DISCONNECTED, busy: false,
    view: prefs.get('browser.default.view') === 'list' ? 'list' : 'outline',
    sort: { column: prefs.get('browser.sort.column') || 'name', ascending: prefs.get('browser.sort.ascending') !== 'false' },
    showHidden: prefs.bool('browser.showHidden'),
  })
  const get = store.get
  /** Results that belong to an earlier connection are dropped. */
  let connectionRun = 0
  const loads = new Map<string, { promise: Promise<void>; batch?: Batch }>()
  let searchBatch: Batch | undefined
  const report = (e: unknown) => { void onError(e) }
  /** Folder changes of the user that the engine does not know yet. */
  let navigating = 0

  // ---- activity
  let pending = 0, engineBusy = false
  let changing = 0
  let busyTimer: ReturnType<typeof setTimeout> | undefined
  function updateBusy() {
    if (engineBusy || !pending) { clearTimeout(busyTimer); busyTimer = undefined; store.set({ busy: engineBusy }) }
    // Cached folders answer at once; do not flicker for them.
    else if (!get().busy) busyTimer ??= setTimeout(() => store.set({ busy: true }), 150)
  }
  const call = (async (method: keyof EngineMethods, ...args: never[]) => {
    const change = CHANGES.test(method) ? 1 : 0
    pending++; changing += change; updateBusy()
    try { return await (engine.call as (m: string, ...a: never[]) => Promise<unknown>)(method, ...args) } finally { pending--; changing -= change; updateBusy() }
  }) as DuckBridge['engine']['call']

  // ---- rows
  let rowsFor: SessionState | undefined, rowsCache: Row[] = [], rowsVersions = false
  function rows(state = get()): Row[] {
    const last = rowsFor, versions = prefs.get('browser.columns').split(',').includes('version')
    if (last && versions === rowsVersions && ROW_INPUTS.every(k => last[k] === state[k])) return rowsCache
    rowsFor = state
    rowsVersions = versions
    const { workdir, search, sort, showHidden, listings, expanded, filter } = state
    const base = { sort, showHidden, outline: state.view === 'outline' }
    rowsCache = !workdir ? []
      : search ? buildSearchRows({ ...base, directory: search.directory, results: search.results, collapsed: search.collapsed, known })
      : buildRows({ ...base, directory: workdir.path, listings, expanded, filter, versions })
    return rowsCache
  }
  let selectedFor: { rows: Row[]; selection: ReadonlySet<string>; items: RemoteItem[] } | undefined
  function selected(): RemoteItem[] {
    const { selection } = get()
    const all = rows()
    if (selectedFor?.rows !== all || selectedFor.selection !== selection) selectedFor = { rows: all, selection, items: selection.size ? all.filter(r => selection.has(r.key)).map(r => r.item) : [] }
    return selectedFor.items
  }
  /** Key of the row that shows `item`, also after the folder was listed again. */
  function keyOf(item: RemoteItem): string | undefined {
    return rows().find(({ item: i }) => i === item || (i.path === item.path && i.fileId === item.fileId && !!i.attributes.previousVersion === !!item.attributes.previousVersion && (!i.attributes.previousVersion || i.versionId === item.versionId)))?.key
  }
  /** Item of a loaded folder. */
  function known(path: string): RemoteItem | undefined { return get().listings.get(dirname(path))?.items.find(i => i.path === path && !i.attributes.previousVersion) }
  /** Folder reference with the provider's file id when it has been seen. */
  function folder(path: string): PathRef {
    const { connection, history, workdir } = get()
    if (workdir?.path === path) return workdir
    // The listing is newer than the history: a vault may have been locked or unlocked since the folder was visited.
    const seen = known(path) ?? history.entries.findLast(e => e.path === path)
    return seen ? directoryRef(seen) : folderAt(path, connection?.descriptor)
  }
  function visibleFolders(): string[] {
    const { workdir } = get()
    return workdir ? [...new Set([workdir.path, ...rows().filter(r => r.expanded).map(r => r.item.path)])] : []
  }

  // ---- loading
  function setListing(path: string, listing: Listing | undefined) {
    const listings = new Map(get().listings)
    listings.delete(path)
    if (listing) listings.set(path, listing)
    store.set({ listings })
  }
  function load(directory: PathRef, options: { refresh?: boolean } = {}): Promise<void> {
    const { path } = directory
    const running = loads.get(path)
    if (running && !options.refresh) return running.promise
    running?.batch?.end()
    const before = get().listings.get(path)
    // The old contents stay visible while a folder is listed again.
    const batch = before?.items.length ? undefined : createBatch(items => setListing(path, { items, loading: true }))
    const run = connectionRun
    const entry = { promise: Promise.resolve(), ...(batch && { batch }) }
    const current = () => run === connectionRun && loads.get(path) === entry
    const list = async () => {
      const { showHidden, connection } = get()
      const versions = showHidden && !!connection?.capabilities.versions
      try {
        const items = await call('browser.list', id, directory, { ...(options.refresh && { refresh: true }), ...(versions && { versions: true }) })
        if (!current()) return
        loads.delete(path)
        store.set({ listings: withoutMissing(path, items) })
        updateResults(path, items)
      } catch (e) {
        if (!current()) return
        loads.delete(path)
        setListing(path, before && { ...before, loading: false })
        throw e
      } finally { batch?.end() }
    }
    setListing(path, { items: before?.items ?? [], loading: true })
    loads.set(path, entry)
    return entry.promise = list()
  }
  /** Stores a listing and forgets the contents of subfolders that are gone, so that a new folder of the same name starts empty. */
  function withoutMissing(path: string, items: RemoteItem[]): Map<string, Listing> {
    const present = new Set(items.map(i => i.path))
    const start = path === '/' ? 1 : path.length + 1
    const listings = new Map([...get().listings].filter(([p]) => {
      if (p === path) return false
      if (!isDescendant(p, path)) return true
      const end = p.indexOf('/', start)
      return present.has(end < 0 ? p : p.slice(0, end))
    }))
    return listings.set(path, { items, loading: false })
  }
  /** Search results follow renamed, deleted and changed files. */
  function updateResults(path: string, items: RemoteItem[]) {
    const { search } = get()
    if (!search || search.running || !search.results.some(r => dirname(r.path) === path)) return
    const idOf = (i: RemoteItem) => `${i.path}\0${i.fileId ?? ''}\0${i.attributes.previousVersion ? i.versionId : ''}`
    const now = new Map(items.map(i => [idOf(i), i]))
    // Providers may give a file a new id when its contents change; then only its path tells which one it is.
    const byPath = new Map(items.map(i => [i.path, i]))
    const unique = items.length === byPath.size
    const results = search.results.flatMap(r => { const i = dirname(r.path) === path ? now.get(idOf(r)) ?? (unique ? byPath.get(r.path) : undefined) : r; return i ? [i] : [] })
    store.set({ search: { ...search, results } })
  }
  /** Search results in vaults that are not in the state anymore in which they were searched. */
  function forgetResults(vaults: ReadonlySet<string>) {
    const { search } = get()
    const isOpen = (path: string) => get().connection?.vault === path || known(path)?.attributes.custom?.vault === 'unlocked'
    const results = search?.results.filter(({ vault }) => !vault || !vaults.has(vault.path) || isOpen(vault.path) === vault.unlocked)
    if (search && results!.length !== search.results.length) store.set({ search: { ...search, results: results! } })
  }
  function trimCache() {
    const { listings } = get()
    if (listings.size <= CACHED) return
    const keep = new Set(visibleFolders())
    const old = new Set([...listings.keys()].filter(p => !keep.has(p)).slice(0, listings.size - CACHED))
    store.set({ listings: new Map([...listings].filter(([p]) => !old.has(p))) })
  }
  function selectPaths(paths: Iterable<string>) {
    const wanted = new Set(paths)
    const keys = rows().filter(r => wanted.has(r.item.path) && !r.item.attributes.previousVersion).map(r => r.key)
    if (keys.length) store.set({ selection: new Set(keys) })
  }
  function pruneSelection() {
    const { selection, editing } = get()
    const all = rows()
    if (editing && !all.some(r => r.key === editing.key)) store.set({ editing: undefined })
    if (!selection.size) return
    const present = new Set(all.map(r => r.key))
    const kept = [...selection].filter(k => present.has(k))
    if (kept.length !== selection.size) store.set({ selection: new Set(kept) })
  }

  // ---- navigation
  async function show(directory: PathRef, history: History, select?: string[]): Promise<boolean> {
    navigating++
    try { return await enter(directory, history, select) } finally { navigating-- }
  }
  async function enter(directory: PathRef, history: History, select: string[] = []): Promise<boolean> {
    const before = get()
    const run = connectionRun
    endSearch()
    store.set({ workdir: directory, history, selection: NOTHING, filter: '', search: undefined, editing: undefined })
    const active = () => run === connectionRun && get().workdir === directory
    try {
      const listing = get().listings.get(directory.path)
      if (!listing || listing.loading) await load(directory)
    } catch (e) {
      if (!active()) return false
      if (before.workdir && before.workdir.path !== directory.path) {
        const { workdir, selection, filter, search } = before
        store.set({ workdir, history: before.history, selection, filter, search: search && { ...search, running: false } })
      }
      report(e)
      return false
    }
    if (!active()) return false
    trimCache()
    selectPaths(select)
    await engine.call('browser.setWorkdir', id, directory).catch(report)
    return true
  }
  function navigate(item: PathRef, select?: string[]): Promise<boolean> {
    const directory = directoryRef(item)
    return show(directory, visit(get().history, directory), select)
  }
  function go(by: number): Promise<boolean> {
    const { history, workdir } = get()
    const next = step(history, by)
    return next ? show(next.directory, next.history, workdir && [workdir.path]) : Promise.resolve(false)
  }
  function up(): Promise<boolean> {
    const { workdir } = get()
    return workdir && workdir.path !== '/' ? navigate(folder(dirname(workdir.path)), [workdir.path]) : Promise.resolve(false)
  }
  /** Opens a folder, or selects a file in its folder. Relative paths start at the current folder. */
  async function goTo(text: string): Promise<boolean> {
    const { workdir, connection, listings } = get()
    if (!workdir || !text.trim()) return false
    const run = connectionRun
    const path = resolvePath(text.trim(), workdir.path, connection?.home.path)
    if (path === workdir.path) return true
    if (path === '/' || listings.has(path)) return navigate(folder(path))
    try {
      const item = await call('browser.resolve', id, path)
      if (run !== connectionRun) return false
      const isFile = item.type === 'file' || (item.type === 'symlink' && item.linkTargetType !== 'directory')
      return await (isFile ? navigate(folder(dirname(item.path)), [item.path]) : navigate(item))
    } catch (e) { report(e); return false }
  }
  function setExpanded(path: string, on: boolean) { store.set({ expanded: withKey(get().expanded, path, on) }) }
  async function toggle(item: PathRef, on: boolean): Promise<void> {
    const { search, listings } = get()
    if (search) { store.set({ search: { ...search, collapsed: withKey(search.collapsed, item.path, !on) } }); return }
    setExpanded(item.path, on)
    if (!on || listings.has(item.path)) return
    try { await load(directoryRef(item)) } catch (e) { setExpanded(item.path, false); report(e) }
  }
  /** Lists every visible folder again and forgets the others. */
  async function refresh(): Promise<void> {
    const { search } = get()
    if (search) { await find(search.query); return }
    const visible = visibleFolders()
    store.set({ listings: new Map([...get().listings].filter(([p]) => visible.includes(p))) })
    await reload(visible)
  }
  async function reload(paths: string[]): Promise<void> {
    const run = connectionRun
    await Promise.all(paths.map(async path => {
      try { await load(folder(path), { refresh: true }) } catch (e) {
        if (run !== connectionRun) return
        const gone = toBackendError(e).code === 'not-found'
        if (get().workdir?.path === path) {
          report(e)
          if (gone && path !== '/') await navigate(folder(dirname(path)))
        } else {
          setExpanded(path, false)
          setListing(path, undefined)
          if (!gone) report(e)
        }
      }
    }))
    if (run === connectionRun) pruneSelection()
  }

  // ---- filter and search
  function endSearch() {
    if (get().search?.running) engine.call('browser.stop', id).catch(report)
    searchBatch?.end()
    searchBatch = undefined
  }
  function setFilter(text: string) {
    if (get().search?.query === text) return
    endSearch()
    store.set({ filter: text, search: undefined })
  }
  async function find(query: string): Promise<void> {
    const { workdir } = get()
    if (!workdir) return
    if (!query.trim()) { setFilter(''); return }
    endSearch()
    const update = (patch: Partial<Search>) => { const { search } = get(); if (search && searchBatch === batch) store.set({ search: { ...search, ...patch } }) }
    const batch: Batch = searchBatch = createBatch(results => update({ results }))
    store.set({ search: { query, directory: workdir.path, results: [], running: true, collapsed: NOTHING }, filter: query, selection: NOTHING, editing: undefined })
    try {
      update({ results: await call('browser.search', id, workdir, query), running: false })
    } catch (e) {
      if (searchBatch !== batch) return
      // Keep what was found before the search was stopped or failed.
      batch.flush()
      update({ running: false })
      report(e)
    } finally { batch.end() }
  }

  // ---- connection
  /** The bookmark points to a file: reported before `browser.connect` returns. */
  let selectFirst: string[] | undefined
  function reset() {
    connectionRun++
    for (const l of loads.values()) l.batch?.end()
    loads.clear()
    searchBatch?.end()
    searchBatch = undefined
    engineBusy = false
    selectFirst = undefined
    store.set(DISCONNECTED)
    updateBusy()
  }
  async function attach(connection: BrowserState): Promise<void> {
    const select = selectFirst
    reset()
    store.set({ status: 'connected', host: connection.host, connection })
    await show(connection.workdir, visit(emptyHistory, connection.workdir), select)
  }
  /** `credentials` come from the connection dialog; they are used for this attempt only and never stored here. */
  async function connect(host: Host, credentials?: Credentials): Promise<boolean> {
    await disconnect()
    for (;;) {
      reset()
      const run = connectionRun
      store.set({ status: 'connecting', host, message: t('Opening connection to {0}', host.hostname) })
      try {
        const connection = await (credentials ? call('browser.connect', id, host, credentials) : call('browser.connect', id, host))
        if (run !== connectionRun) return false
        await attach(connection)
        return true
      } catch (e) {
        if (run !== connectionRun) return false
        reset()
        const failed = connectionRun
        if (!await onError(e, { retry: true }) || failed !== connectionRun) return false
      }
    }
  }
  async function disconnect(): Promise<void> {
    if (get().status === 'idle') return
    reset()
    try { await call('browser.disconnect', id) } catch (e) { report(e) }
  }
  /** Adopts a connection that exists already, e.g. after the page was reloaded. */
  async function resume(): Promise<boolean> {
    const connection = await engine.call('browser.state', id)
    if (!connection || get().status !== 'idle') return !!connection
    await attach(connection)
    return true
  }
  /** The engine reconnects after network failures by itself; this is reported when it needs a decision. */
  async function lost(error: unknown): Promise<void> {
    const { host, workdir } = get()
    reset()
    const run = connectionRun
    const retry = await onError(error, { retry: true })
    if (run !== connectionRun || (retry && host && await connect({ ...host, ...(workdir && { workdir: workdir.path }) }))) return
    if (get().status === 'idle') onClosed?.()
  }

  const off = [
    engine.on('list.chunk', c => { if (c.browser === id) loads.get(c.directory)?.batch?.add(c.items) }),
    engine.on('search.chunk', c => { if (c.browser === id && get().search?.query === c.query) searchBatch?.add(c.items) }),
    engine.on('browser.message', m => { if (m.browser === id) { engineBusy = m.busy; store.set({ message: t(m.message) }); updateBusy() } }),
    engine.on('browser.state', s => {
      if (s.id !== id || get().status !== 'connected') return
      store.set({ connection: s, host: s.host })
      // The engine leaves a vault that was locked.
      if (!navigating && s.workdir.path !== get().workdir?.path) void navigate(s.workdir)
    }),
    engine.on('browser.closed', c => {
      if (c.browser !== id || get().status !== 'connected') return
      if (c.error) void lost(c.error); else { reset(); onClosed?.() }
    }),
    engine.on('browser.error', e => { if (e.browser === id) report(e.error) }),
    engine.on('browser.reload', async r => {
      if (r.browser !== id) return
      if (get().status === 'connecting') selectFirst = r.select
      if (get().status !== 'connected') return
      const run = connectionRun
      // A transfer that ends in the background must not replace the files the user is about to delete.
      const own = changing > 0
      const visible = visibleFolders()
      const stale = new Set(r.directories)
      // After a vault was locked or unlocked, the same paths in it mean other files. Everything in a listing is in the same vault.
      const outdated = ([path, { items }]: [string, Listing]) => stale.has(path) || (items[0]?.vault !== undefined && stale.has(items[0].vault.path))
      const old = new Set([...get().listings].filter(outdated).map(([p]) => p))
      store.set({ listings: new Map([...get().listings].filter(([p]) => visible.includes(p) || !old.has(p))) })
      await reload(visible.filter(p => stale.has(p) || old.has(p)))
      forgetResults(stale)
      if (run === connectionRun && r.select?.length && !get().editing && (own || !get().selection.size)) selectPaths(r.select)
    }),
  ]

  return {
    store, rows, selected, keyOf, known, folder, call, connect, disconnect, resume, navigate, go, up, goTo, toggle, refresh, setFilter, find,
    /** Grows with every connection; tells whether something still belongs to the current one. */
    connectionId: () => connectionRun,
    stop() { engine.call('browser.stop', id).catch(report) },
    select(selection: ReadonlySet<string>) { store.set({ selection }) },
    selectAll() { store.set({ selection: new Set(rows().map(r => r.key)) }) },
    async setView(view: View): Promise<void> {
      store.set({ view, editing: undefined })
      prefs.set('browser.default.view', view)
      // Folders that were expanded before may have been dropped from memory.
      await Promise.all(visibleFolders().filter(p => !get().listings.has(p)).map(p => load(folder(p)).catch(report)))
    },
    setSort(sort: Sort) {
      store.set({ sort })
      prefs.set('browser.sort.column', sort.column)
      prefs.set('browser.sort.ascending', String(sort.ascending))
    },
    async setShowHidden(showHidden: boolean): Promise<void> {
      store.set({ showHidden })
      pruneSelection()
      // Old versions are only listed on request.
      if (get().connection?.capabilities.versions) await refresh()
    },
    edit(key: string | undefined) { store.set({ editing: key === undefined ? undefined : { key, column: 'name' } }) },
    dispose() { reset(); for (const f of off) f() },
  }
}

function withKey(set: ReadonlySet<string>, key: string, on: boolean): ReadonlySet<string> {
  const next = new Set(set)
  if (on) next.add(key); else next.delete(key)
  return next
}

/** Absolute, relative and `~` paths; without a trailing slash. */
export function resolvePath(text: string, workdir: string, home = '/'): string {
  return normalizePath(text.startsWith('/') ? text : text === '~' || text.startsWith('~/') ? `${home}/${text.slice(2)}` : `${workdir}/${text}`)
}

interface Batch { add(items: RemoteItem[]): void; flush(): void; end(): void }
/** Collects streamed items. Every update sorts the folder again, so the pause between updates grows with its size. */
function createBatch(apply: (items: RemoteItem[]) => void): Batch {
  const items: RemoteItem[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let ended = false
  const flush = () => { clearTimeout(timer); timer = undefined; if (!ended && items.length) apply([...items]) }
  return {
    add(more) { if (ended) return; for (const i of more) items.push(i); timer ??= setTimeout(flush, Math.max(100, items.length / 20)) },
    flush,
    end() { ended = true; clearTimeout(timer) },
  }
}
