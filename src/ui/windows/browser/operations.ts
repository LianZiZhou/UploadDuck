import type { Host, PathRef, RemoteItem, TransferRequest, TransferRoot, UrlEntry } from '../../../core/contracts/index.ts'
import { BackendError, isCanceled } from '../../../core/errors.ts'
import { basename, dirname, joinPath, normalizePath, refOf } from '../../../core/util/paths.ts'
import type { BrowserState, Capabilities, DuckBridge } from '../../../shared/api.ts'
import { DEFAULTS } from '../../../shared/defaults.ts'
import { t, tn } from '../../../shared/i18n.ts'
import { descriptorOf } from './bookmark-list.ts'
import { filesAllowed } from './command-state.ts'
import type { RemoteClipboard } from './clipboard.ts'
import { dropKind, ITEMS_TYPE, serverKey, serverType } from './drop.ts'
import type { DropKind, RemotePayload } from './drop.ts'
import { childRef, directoryRef, folderAt, isNavigable } from './items.ts'
import { visibleText } from '../../kit/text.ts'
import { duplicateName, localBasename, localJoin, localName, nameProblem } from './names.ts'
import type { Platform } from './names.ts'
import type { Prefs } from './prefs.ts'
import { listingHtml } from './print.ts'
import { topmost } from './rows.ts'
import type { Session } from './session.ts'
import type { FolderQuestion, Question, Ui } from './ui.ts'

export interface OperationsOptions { id: string; duck: Pick<DuckBridge, 'engine' | 'shell'>; session: Session; prefs: Prefs; ui: Ui; clipboard: RemoteClipboard; platform: Platform }
/** More pages than this are only opened after a question. */
const MANY_PAGES = 10

/** Reference to the current file. A version id addresses that version only: deleting it would destroy it for good. */
export function targetRef(item: RemoteItem): PathRef {
  const { versionId, ...ref } = refOf(item)
  return versionId !== undefined && (item.attributes.previousVersion || item.attributes.deleteMarker) ? { ...ref, versionId } : ref
}

/** `"a", "b" and 3 more` */
export function nameList(items: { name: string }[], limit = 10): string {
  const names = items.slice(0, limit).map(i => `\u2022 ${visibleText(i.name)}`)
  return [...names, ...(items.length > limit ? [tn(items.length - limit, '... and 1 more', '... and {0} more')] : [])].join('\n')
}

/** URL kinds that exist for every file, with one URL per file. */
export function commonUrls(lists: UrlEntry[][]): { kind: UrlEntry['kind']; label: string; urls: string[] }[] {
  const [first = [], ...rest] = lists
  return first.flatMap(entry => {
    const others = rest.map(list => list.find(u => u.kind === entry.kind && u.label === entry.label))
    return others.every(u => u !== undefined) ? [{ kind: entry.kind, label: entry.label, urls: [entry.url, ...others.map(u => u.url)] }] : []
  })
}

/** What becomes of deleted files. Whether a bucket keeps versions is only known to the server. */
function deleteMessage({ versions, versioningConfig }: Capabilities, trash: boolean, old: boolean): string {
  if (trash) return t('Do you want to move the following files to the trash?')
  if (old) return t('Really delete the following versions? They cannot be restored.')
  if (versions && versioningConfig) return t('Really delete the following files? They can only be restored if versioning is enabled for the volume.')
  if (versions) return t('Really delete the following files? They can only be restored if the server keeps previous versions.')
  return t('Really delete the following files? This cannot be undone.')
}

export type Operations = ReturnType<typeof createOperations>
export function createOperations({ id, duck: { engine, shell }, session, prefs, ui, clipboard, platform }: OperationsOptions) {
  const { call } = session
  const connection = (): BrowserState => {
    const c = session.store.get().connection
    if (!c) throw new BackendError('connection-lost', t('Not connected'))
    return c
  }
  /** Folder for new items: the selected folder, or the one of the selected file. Only visible as such in the outline. */
  function target(): PathRef | undefined {
    const { workdir, view, search } = session.store.get()
    const [item, more] = session.selected()
    if (!workdir || !item || more || (view === 'list' && !search)) return workdir
    return isNavigable(item) ? directoryRef(item) : session.folder(dirname(item.path))
  }
  const existsIn = (directory: PathRef) => {
    const names = new Set(session.store.get().listings.get(directory.path)?.items.filter(i => !i.attributes.previousVersion).map(i => i.name))
    return (name: string) => names.has(name)
  }
  const newNameProblem = (directory: PathRef) => { const exists = existsIn(directory); return (name: string) => nameProblem(name) ?? (exists(name) ? t('This name already exists.') : undefined) }
  /** Positive whole number from the bookmark, the connection profile or the preferences, in this order. */
  function count(key: string): number {
    const { host, descriptor } = connection()
    const n = Number(host.custom?.[key] ?? descriptor.properties?.[key] ?? prefs.get(key))
    return Number.isInteger(n) && n > 0 ? n : Number(DEFAULTS[key])
  }
  /** Asks unless switched off; the check box switches it off. */
  async function confirm(key: string, question: Omit<Question, 'checkbox'>): Promise<boolean> {
    if (!prefs.bool(key)) return true
    const { ok, checked } = await ui.confirm({ icon: 'question', ...question, checkbox: t('Do not ask again') })
    if (ok && checked) prefs.set(key, 'false')
    return ok
  }
  function folderQuestion(directory: PathRef): FolderQuestion {
    const { capabilities: { location, regions, defaultRegion }, descriptor } = connection()
    const volume = descriptor.volumesAtRoot && directory.path === '/'
    return { directory, volume, regions: volume && location ? regions : [], ...(defaultRegion && { defaultRegion }), exists: existsIn(directory) }
  }
  function reveal(directory: PathRef) {
    const { workdir, view, expanded, search } = session.store.get()
    if (!search && view === 'outline' && directory.path !== workdir?.path && !expanded.has(directory.path)) void session.toggle(directory, true)
  }
  function checkFolder(directory: PathRef) {
    if (!filesAllowed(directory, connection().descriptor)) throw new BackendError('unsupported', t('Files cannot be stored here. Open a volume first.'), { path: directory.path })
  }

  // ---- transfers
  async function transfer(request: TransferRequest) {
    await engine.call('transfers.add', request, id)
    const mode = request.host.transferMode ?? prefs.get('queue.transfer.type')
    if (mode !== 'browser' && prefs.bool('queue.window.open.transfer.start')) await shell.call('window.open', 'transfers')
  }
  async function uploadRoots(paths: string[], directory: PathRef): Promise<TransferRoot[]> {
    return Promise.all(paths.map(async local => {
      const stat = await shell.call('fs.stat', local)
      if (!stat.exists) throw new BackendError('local-not-found', undefined, { path: local })
      return { remote: childRef(directory, localBasename(local, platform), stat.directory ? 'directory' : 'file'), local }
    }))
  }
  async function upload(paths: string[], directory: PathRef) {
    if (!paths.length) return
    checkFolder(directory)
    await transfer({ kind: 'upload', host: connection().host, roots: await uploadRoots(paths, directory) })
  }
  /** Copies between servers; also used when the server cannot copy by itself. */
  function copyBetween({ host, items }: RemotePayload, targetHost: Host, directory: PathRef) {
    return transfer({ kind: 'copy', host, targetHost, roots: topmost(items).map(i => ({ remote: targetRef(i), target: childRef(directory, i.name, i.type === 'volume' ? 'directory' : i.type) })) })
  }
  /** Start folder of a bookmark; asks when it has none. */
  async function folderOf(host: Host): Promise<PathRef | undefined> {
    const descriptor = descriptorOf(host, await engine.call('protocols.list'))
    const usable = (path: string) => filesAllowed({ path: normalizePath(path), type: 'directory' }, descriptor)
    if (host.defaultPath?.startsWith('/') && usable(host.defaultPath)) return folderAt(normalizePath(host.defaultPath), descriptor)
    const problem = (path: string) => !path.startsWith('/') ? t('Enter an absolute path.') : usable(path) ? undefined : t('Files cannot be stored here. Enter a path that begins with a volume.')
    const path = await ui.text({ title: t('Upload'), message: t('Enter the folder on {0} that receives the files:', host.nickname || host.hostname), value: '/', ok: t('Upload'), icon: 'upload', validate: problem })
    return path === undefined ? undefined : folderAt(normalizePath(path), descriptor)
  }
  async function duplicate(items: RemoteItem[], directory: PathRef) {
    const exists = existsIn(directory)
    for (const item of items) await call('files.duplicate', id, targetRef(item), duplicateName(item, prefs.get('browser.duplicate.format'), exists))
  }

  const operations = {
    target, confirm,
    async newFolder(directory: PathRef) {
      const answer = await ui.newFolder(folderQuestion(directory))
      if (!answer) return
      await call('files.mkdir', id, directory, answer.name, answer.region ? { region: answer.region } : {})
      reveal(directory)
    },
    async newVault(directory: PathRef) {
      const answer = await ui.newVault(folderQuestion(directory))
      if (!answer) return
      const { name, ...options } = answer
      await call('files.mkvault', id, directory, name, options)
      reveal(directory)
    },
    async newFile(directory: PathRef) {
      checkFolder(directory)
      const name = await ui.text({ title: t('New File'), message: t('Create a new empty file in {0}.', directory.path), value: t('Untitled') + '.txt', ok: t('Create'), icon: 'file-new', validate: newNameProblem(directory) })
      if (!name) return
      await call('files.touch', id, directory, name)
      reveal(directory)
    },
    async newSymlink(item: RemoteItem) {
      const directory = session.folder(dirname(item.path))
      const name = await ui.text({ title: t('New Symbolic Link'), message: t('Enter the name of the symbolic link to {0}.', item.name), value: t('{0} link', item.name), ok: t('Create'), icon: 'symlink', validate: newNameProblem(directory) })
      if (name) await call('files.symlink', id, targetRef(item), name)
    },
    async duplicateAs(item: RemoteItem) {
      const directory = session.folder(dirname(item.path))
      const name = await ui.text({ title: t('Duplicate File'), message: t('Enter the name of the copy of {0}.', item.name), value: duplicateName(item, prefs.get('browser.duplicate.format'), existsIn(directory)), ok: t('Duplicate'), icon: 'copy', validate: nameProblem })
      if (name) await call('files.duplicate', id, targetRef(item), name)
    },
    /** End of inline editing. */
    async rename(item: RemoteItem, name: string) {
      if (name === item.name) return
      const problem = nameProblem(name)
      if (problem) throw new BackendError('invalid-filename', problem, { path: item.path })
      if (await confirm('browser.move.confirm', { title: t('Rename'), message: t('Do you want to rename "{0}" to "{1}"?', item.name, name), ok: t('Rename') })) await call('files.rename', id, targetRef(item), name)
    },
    async remove(selection: RemoteItem[], permanently = false) {
      const items = topmost(selection)
      if (!items.length) return
      const { capabilities } = connection()
      const volumes = items.filter(i => i.type === 'volume')
      const old = items.some(i => i.attributes.previousVersion || i.attributes.deleteMarker)
      const trash = !permanently && capabilities.trash && prefs.bool('browser.delete.trash') && !old && !volumes.length
      const detail = nameList(items)
      if (volumes.length) {
        // Too much is lost at once to let a preference skip the question.
        const { ok } = await ui.confirm({
          title: t('Delete Volume'), icon: 'warning', dangerous: true, ok: volumes.length === 1 ? t('Delete Volume') : t('Delete Volumes'), detail,
          message: t('Everything in the following volumes will be deleted for good, including all folders, old versions and unfinished uploads. This cannot be undone.'),
        })
        if (!ok) return
      } else if (!await confirm('browser.delete.confirm', { title: t('Delete'), message: deleteMessage(capabilities, trash, old), detail, ok: t('&Delete'), icon: 'warning', dangerous: !trash })) return
      await call('files.delete', id, items.map(targetRef), { trash })
    },
    async revert(items: RemoteItem[]) {
      const { ok } = await ui.confirm({ title: t('Revert'), message: t('Do you want to replace the current files with the selected versions?'), detail: nameList(items), ok: t('Revert'), icon: 'question' })
      if (ok) for (const i of items) await call('files.revert', id, targetRef(i))
    },
    async restore(items: RemoteItem[]) {
      const days = await ui.restoreDays(items, count('s3.glacier.restore.expiration.days'))
      if (days) await call('files.restore', id, items.map(targetRef), days)
    },
    archive: (items: RemoteItem[], format: BrowserState['capabilities']['archive'][number]) => call('files.archive', id, topmost(items).map(targetRef), format),
    expand: (items: RemoteItem[]) => call('files.expand', id, items.map(targetRef)),
    lockVault: (item: PathRef) => call('files.lockVault', id, directoryRef(item)),
    unlockVault: (item: PathRef) => call('files.unlockVault', id, directoryRef(item)),

    // ---- transfers
    upload,
    async chooseUpload(directory: PathRef) {
      const { workdir } = session.store.get()
      const { host, descriptor } = connection()
      const directories = [directory, ...(workdir && workdir.path !== directory.path ? [workdir] : [])].filter(d => filesAllowed(d, descriptor))
      const answer = await ui.upload({ directories, server: host.hostname, platform })
      if (answer) await upload(answer.paths, answer.directory)
    },
    /** Drop on a bookmark: uploads without opening the server in a window. */
    async uploadTo(host: Host, paths: string[]) {
      const directory = await folderOf(host)
      if (directory) await transfer({ kind: 'upload', host, roots: await uploadRoots(paths, directory) })
    },
    async copyTo(host: Host, payload: RemotePayload) {
      const directory = await folderOf(host)
      if (directory) await copyBetween(payload, host, directory)
    },
    download(items: RemoteItem[], folder?: string) {
      return transfer({ kind: 'download', host: connection().host, roots: topmost(items).map(i => ({ remote: targetRef(i), ...(folder && { local: localJoin(folder, i.name === '/' ? connection().host.hostname : i.name, platform) }) })) })
    },
    async downloadAs(item: RemoteItem) {
      const { downloadFolder } = connection().host
      const name = localName(item.name, platform)
      const local = await shell.call('dialog.save', { title: t('Download {0} As', item.name), defaultPath: downloadFolder ? localJoin(downloadFolder, name, platform) : name, button: t('Download') })
      if (local) await transfer({ kind: 'download', host: connection().host, roots: [{ remote: targetRef(item), local }] })
    },
    async downloadTo(items: RemoteItem[]) {
      const { downloadFolder } = connection().host
      const [folder] = await shell.call('dialog.open', { title: t('Download To'), directories: true, button: t('Download'), ...(downloadFolder && { defaultPath: downloadFolder }) })
      if (folder) await operations.download(items, folder)
    },
    /** Works without a connection. */
    async newDownload() {
      const answer = await ui.download()
      if (!answer) return
      const { defaultPath = '/', ...host } = await engine.call('host.parse', answer.url)
      const path = normalizePath(defaultPath)
      const folder = path === '/' || defaultPath.endsWith('/')
      await transfer({ kind: 'download', host, roots: [{ remote: { path, type: folder ? 'directory' : 'file' }, ...(answer.folder && { local: localJoin(answer.folder, path === '/' ? host.hostname : basename(path), platform) }) }] })
    },
    async synchronize(folder: PathRef) {
      const { host } = connection()
      const directory = directoryRef(folder)
      const local = await ui.synchronize({ directory, server: host.hostname })
      if (local) await transfer({ kind: 'sync', host, roots: [{ remote: directory, local }] })
    },

    // ---- moving files around
    /** Resolves false when the user declined. */
    async drop(kind: DropKind, payload: RemotePayload, directory: PathRef): Promise<boolean> {
      const items = topmost(payload.items)
      if (kind === 'move') {
        if (!await confirm('browser.move.confirm', { title: t('Move'), message: t('Do you want to move the following files to {0}?', directory.path), detail: nameList(items), ok: t('Move') })) return false
        await call('files.move', id, items.map(targetRef), directory)
      } else if (kind === 'copy') await call('files.copy', id, items.map(targetRef), directory)
      else if (kind === 'duplicate') await duplicate(items, directory)
      else await copyBetween(payload, connection().host, directory)
      return true
    },
    async copy(items: RemoteItem[], cut: boolean) {
      const { host } = connection()
      clipboard.write({ browserId: id, host, items, cut })
      // Replaces files on the system clipboard, so that `paste` knows which of the two is newer.
      const base = await engine.call('host.url', host, '/')
      await shell.call('clipboard.writeText', items.map(i => base.replace(/\/$/, '') + i.path).join('\n'))
    },
    async paste(directory: PathRef) {
      const files = await shell.call('clipboard.readFiles')
      if (files.length) { await upload(files, directory); return }
      const payload = clipboard.read()
      if (!payload) return
      checkFolder(directory)
      const { host, capabilities, descriptor } = connection()
      const kind = dropKind({ types: [ITEMS_TYPE, serverType(payload.host)], payload, copy: !payload.cut }, { host, directory, capabilities, descriptor })
      if (!kind) return
      const done = await operations.drop(kind, payload, directory)
      if (done && payload.cut && serverKey(payload.host) === serverKey(host)) clipboard.write(undefined)
    },
    /** Downloads to temporary files and hands them to the system's drag and drop. Resolves false when the button was released before. */
    async dragOut(items: RemoteItem[]): Promise<boolean> {
      const paths = await Promise.all(topmost(items).map(i => call('files.preview', id, targetRef(i))))
      try { await shell.call('drag.start', paths); return true } catch (e) { if (isCanceled(e)) return false; throw e }
    },

    // ---- opening
    async edit(items: RemoteItem[], editor?: string) {
      const old = items.filter(i => i.attributes.previousVersion)
      for (const i of old) await shell.call('shell.openPath', await call('files.preview', id, targetRef(i)))
      const results = await Promise.allSettled(items.filter(i => !old.includes(i)).map(i => editor ? call('editor.open', id, i, editor) : call('editor.open', id, i)))
      for (const r of results) if (r.status === 'rejected') await ui.error(r.reason)
    },
    async urls(items: RemoteItem[]) { return commonUrls(await Promise.all(items.map(i => call('files.urls', id, i)))) },
    async openUrls(urls: string[]) {
      if (urls.length > MANY_PAGES && !(await ui.confirm({ title: t('Open URL'), message: tn(urls.length, 'Do you want to open the page in the web browser?', 'Do you want to open {0} pages in the web browser?'), ok: t('Open'), icon: 'question' })).ok) return
      for (const url of urls) await shell.call('shell.openExternal', url)
    },
    copyUrls: (urls: string[]) => shell.call('clipboard.writeText', urls.join('\n')),
    async openWeb(items: RemoteItem[]) {
      const urls = await operations.urls(items)
      const best = urls.find(u => u.kind === 'web') ?? urls.find(u => u.kind === 'cdn') ?? urls.find(u => /^https?:/.test(u.urls[0]!)) ?? urls[0]
      if (best) await operations.openUrls(best.urls); else await ui.message(t('Open URL'), t('There is no URL for the selected files.'))
    },
    share(item: RemoteItem, direction: 'download' | 'upload') {
      const { capabilities } = connection()
      const ref = targetRef(item), maxDays = capabilities.shareMaxDays?.[direction]
      return ui.share({
        item, direction, password: capabilities.sharePassword, ...(maxDays !== undefined && { maxDays }), search: capabilities.shareSearch,
        recipients: query => query === undefined ? call('files.shareRecipients', id, ref) : call('files.shareRecipients', id, ref, query),
        create: options => call('files.share', id, ref, { direction, ...options }),
        copy: url => { shell.call('clipboard.writeText', url).catch(e => void ui.error(e)) },
        open: url => { shell.call('shell.openExternal', url).catch(e => void ui.error(e)) },
      })
    },
    sendCommand() {
      const { host } = connection()
      const cwd = session.store.get().workdir!
      return ui.command({
        host, cwd: cwd.path, run: command => call('browser.command', id, command, cwd),
        onOutput: listener => engine.on('command.output', o => { if (o.browser === id) listener(o.line) }),
      })
    },
    async print() {
      const { workdir } = session.store.get()
      const title = `${connection().host.hostname}${workdir?.path ?? ''}`
      await shell.call('print.listing', listingHtml(title, session.rows(), prefs.get('browser.columns').split(',')))
    },
  }
  return operations
}
