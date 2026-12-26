import type { Host, ProtocolDescriptor, SkippedEntry } from '../../../core/contracts/index.ts'
import type { BookmarkSource, DuckBridge } from '../../../shared/api.ts'
import { t, tn } from '../../../shared/i18n.ts'
import { filterHosts, hostTitle } from './bookmark-list.ts'
import type { Operations } from './operations.ts'
import { nameList } from './operations.ts'
import type { Prefs } from './prefs.ts'
import type { Session } from './session.ts'
import { createStore } from './store.ts'
import type { Ui } from './ui.ts'

export interface BookmarksState extends Record<BookmarkSource, Host[]> { descriptors: ProtocolDescriptor[]; /** UUIDs. */ selection: ReadonlySet<string> }
export interface BookmarksOptions { duck: Pick<DuckBridge, 'engine' | 'shell'>; prefs: Prefs; ui: Ui; session: Session; operations: Operations }
const SOURCES: BookmarkSource[] = ['bookmarks', 'history', 'bonjour']

/** Settings of a connection as a new bookmark. */
export function bookmarkOf(host: Host, path?: string): Host {
  const { uuid: _, workdir: _w, lastAccessed: _l, ...rest } = host
  return { ...rest, uuid: crypto.randomUUID(), ...(path && { defaultPath: path }) }
}
/** Addresses in dropped text: one per line, comments of `text/uri-list` are skipped. */
export function droppedUrls(text: string): string[] {
  return text.split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#') && /^[a-z][a-z\d+.-]*:\/\/\S+$/i.test(x))
}

export type Bookmarks = ReturnType<typeof createBookmarks>
export function createBookmarks({ duck: { engine, shell }, prefs, ui, session, operations }: BookmarksOptions) {
  const store = createStore<BookmarksState>({ bookmarks: [], history: [], bonjour: [], descriptors: [], selection: new Set() })
  const report = (e: unknown) => { void ui.error(e) }
  async function load(source: BookmarkSource) {
    const hosts = await engine.call('bookmarks.list', source)
    store.set({ [source]: hosts })
  }
  const loadDescriptors = async () => store.set({ descriptors: await engine.call('protocols.list') })
  const off = [
    engine.on('bookmarks.changed', ({ source }) => { load(source).catch(report) }),
    engine.on('protocols.changed', () => { loadDescriptors().catch(report) }),
  ]
  const title = (h: Host) => hostTitle(h, store.get().descriptors)
  const openEditor = (host: Host) => shell.call('window.open', 'bookmark', { bookmarkUuid: host.uuid })
  async function add(host: Host): Promise<Host> {
    const saved = await engine.call('bookmarks.save', host)
    store.set({ selection: new Set([saved.uuid]) })
    return saved
  }
  /** Moves imported bookmarks to the place where they were dropped. */
  async function place(hosts: Host[], before?: Host) {
    if (!hosts.length) return
    store.set({ selection: new Set(hosts.map(h => h.uuid)) })
    if (!before) return
    const added = hosts.map(h => h.uuid)
    const order = (await engine.call('bookmarks.list', 'bookmarks')).map(h => h.uuid).filter(u => !added.includes(u))
    const at = order.indexOf(before.uuid)
    await reorder([...order.slice(0, at), ...added, ...order.slice(at)])
  }
  async function reorder(uuids: string[]) {
    const hosts = new Map(store.get().bookmarks.map(h => [h.uuid, h]))
    store.set({ bookmarks: uuids.flatMap(u => hosts.get(u) ?? []) })
    await engine.call('bookmarks.reorder', uuids)
    await load('bookmarks')
  }

  const bookmarks = {
    store, title, load, reorder,
    async start() { await Promise.all([loadDescriptors(), ...SOURCES.map(load)]) },
    select(selection: ReadonlySet<string>) { store.set({ selection }) },
    /** Entries that the filter leaves over. Commands never act on hidden ones. */
    visible(source: BookmarkSource, filter: string): Host[] { return filterHosts(store.get()[source], filter, store.get().descriptors) },
    /** From the selected history or Bonjour entry, else from the open connection, else empty. */
    async create(from?: Host) {
      const { status, host, workdir } = session.store.get()
      const base = from ? bookmarkOf(from) : status === 'connected' && host ? bookmarkOf(host, workdir?.path) : await engine.call('host.create', prefs.get('connection.protocol.default'))
      await openEditor(await add(base))
    },
    edit: (host: Host) => openEditor(host),
    async duplicate(hosts: Host[]) { for (const h of hosts) await add({ ...bookmarkOf(h), nickname: t('{0} copy').replace('{0}', () => title(h)) }) },
    async remove(source: BookmarkSource, hosts: Host[]) {
      const history = source === 'history'
      const { ok } = await ui.confirm({
        title: history ? t('Delete History') : t('Delete Bookmark'), icon: 'question', ok: t('&Delete'), dangerous: !history,
        message: history ? t('Do you want to delete the selected entries?') : t('Do you want to delete the selected bookmarks?'), detail: nameList(hosts.map(h => ({ name: title(h) }))),
      })
      if (ok) await engine.call('bookmarks.remove', source, hosts.map(h => h.uuid))
    },
    async sort(by: 'nickname' | 'hostname' | 'protocol') { await engine.call('bookmarks.sort', by); await load('bookmarks') },
    /** For the first start: says nothing unless there is something to import. */
    async offerImport() {
      const importers = await engine.call('bookmarks.importers')
      if (importers.some(i => i.found)) await bookmarks.importFrom(await ui.importBookmarks(importers))
    },
    async importDialog() { await bookmarks.importFrom(await ui.importBookmarks(await engine.call('bookmarks.importers'))) },
    async importFrom(choice: Awaited<ReturnType<Ui['importBookmarks']>>) {
      if (!choice) return
      if (choice.files) {
        const paths = await shell.call('dialog.open', { title: t('Import Bookmarks'), files: true, multiple: true, filters: [{ name: t('Bookmarks'), extensions: ['duck'] }] })
        if (paths.length) await place(await engine.call('bookmarks.importFiles', paths))
        return
      }
      const added: Host[] = [], skipped: SkippedEntry[] = [], failed: unknown[] = []
      for (const importer of choice.importers) try {
        const result = await engine.call('bookmarks.importFrom', importer)
        added.push(...result.added)
        skipped.push(...result.skipped)
      } catch (e) { failed.push(e) }
      await place(added)
      for (const e of failed) await ui.error(e)
      if (failed.length && !skipped.length) return
      const summary = added.length ? tn(added.length, '1 bookmark was imported.', '{0} bookmarks were imported.') : t('No new bookmarks were found.')
      const left = skipped.length ? `\n\n${t('Not imported:')}\n${nameList(skipped.map(s => ({ name: `${s.name}: ${t(s.reason)}` })))}` : ''
      await ui.message(t('Import Bookmarks'), summary + left)
    },
    async exportDialog(hosts: Host[]) {
      const [folder] = await shell.call('dialog.open', { title: t('Export Bookmarks'), directories: true, button: t('Export') })
      if (folder) await engine.call('bookmarks.exportFiles', hosts.map(h => h.uuid), folder)
    },
    /** An empty folder name means a temporary one. */
    async dragOut(hosts: Host[]) { await shell.call('drag.start', await engine.call('bookmarks.exportFiles', hosts.map(h => h.uuid), '')) },
    /** Local files or addresses dropped on the list; `target` is the bookmark under the pointer. */
    async drop(paths: string[], text: string, target?: Host) {
      const profiles = paths.filter(p => /\.cyberduckprofile$/i.test(p))
      const files = paths.filter(p => /\.duck$/i.test(p))
      const uploads = paths.filter(p => !profiles.includes(p) && !files.includes(p))
      for (const p of profiles) await engine.call('profiles.install', p)
      if (files.length) await place(await engine.call('bookmarks.importFiles', files), target)
      if (uploads.length && target) await operations.uploadTo(target, uploads)
      if (paths.length) return
      const added: Host[] = []
      for (const url of droppedUrls(text)) added.push(await engine.call('bookmarks.save', await engine.call('host.parse', url)))
      await place(added, target)
    },
    dispose() { for (const f of off) f() },
  }
  return bookmarks
}
