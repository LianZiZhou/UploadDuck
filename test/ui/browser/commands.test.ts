import { describe, expect, it, vi } from 'vitest'
import type { ArchiveFormat, UrlEntry } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { COMMANDS } from '../../../src/shared/commands.ts'
import { sampleHosts } from '../../../src/ui/dev/mock.ts'
import { serverType, ITEMS_TYPE } from '../../../src/ui/windows/browser/drop.ts'
import { NEW_WINDOW } from '../../../src/ui/windows/browser/controller.ts'
import type { Question } from '../../../src/ui/windows/browser/ui.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { dir, file, HOME, settle, testController } from './support.ts'

const [sftpHost, ftpHost] = sampleHosts as [typeof sampleHosts[0], typeof sampleHosts[0]] & typeof sampleHosts
const connected = async (options: Parameters<typeof testController>[0] = {}) => { const t = await testController(options); await t.controller.connect(sftpHost); t.calls.length = 0; return t }
const ref = (name: string, type = 'file') => ({ path: `${HOME}/${name}`, type })

describe('commands', () => {
  it('implements every command of the shared list', async () => {
    const { controller } = await testController()
    expect(new Set(controller.commands)).toEqual(new Set(COMMANDS.map(c => c.id)))
  })
  it('ignores commands that are not available', async () => {
    const t = await testController()
    await t.controller.run('file.delete')
    await t.controller.run('go.up')
    expect(t.calls).toEqual([])
  })
  it('reports failures and hides cancellations', async () => {
    const errors = [new BackendError('access-denied'), new BackendError('canceled')]
    const t = await connected({ engine: { 'files.expand': async () => { throw errors.shift() } } })
    t.session.store.set({ listings: new Map([[HOME, { items: [file(`${HOME}/a.zip`)], loading: false }]]) })
    t.select('a.zip')
    await t.controller.run('file.expandArchive')
    await t.controller.run('file.expandArchive')
    expect(t.ui.errors).toHaveLength(1)
  })
  it('leaves editing commands to a focused text field', async () => {
    const t = await testController({ textFocused: () => true })
    await t.controller.run('edit.copy')
    expect(t.edits).toEqual(['copy'])
    // The native menu has done this already.
    t.duck.shell.emit('command', { command: 'edit.copy' })
    await settle()
    expect(t.edits).toEqual(['copy'])
  })
  it('runs commands of the native menu', async () => {
    const t = await connected({ answers: { chooseHost: async () => sftpHost } })
    t.duck.shell.emit('command', { command: 'view.list' })
    expect(t.session.store.get().view).toBe('list')
    t.duck.shell.emit('command', { command: 'file.upload', args: ['C:\\x\\a.txt'] })
    await vi.waitFor(() => expect(t.called('transfers.add')).toHaveLength(1))
  })
  it('toggles views, columns and the log and remembers them', async () => {
    const t = await connected()
    await t.controller.run('view.logDrawer')
    await t.controller.run('view.columns', 'owner')
    await t.controller.run('view.toggleToolbar')
    await t.controller.run('bookmark.toggle')
    expect(t.controller.store.get()).toMatchObject({ logOpen: true, pane: 'bookmarks' })
    expect(t.called('prefs.set')).toEqual([['browser.logdrawer.open', 'true'], ['browser.columns', 'name,size,modified,owner,permissions'], ['browser.toolbar.visible', 'false']])
  })
})

describe('start', () => {
  const bare = { engine: { 'browser.state': async () => undefined } }
  it('adopts the connection of a reloaded page', async () => {
    const t = await testController()
    await t.controller.start()
    expect(t.session.store.get().status).toBe('connected')
    expect(t.called('browser.connect')).toEqual([])
  })
  it('restores the workspace in several windows', async () => {
    const t = await testController({ engine: { ...bare.engine, 'workspace.restore': async () => [sftpHost, ftpHost] } })
    await t.controller.start()
    expect(t.called('window.open')).toEqual([['browser', { host: ftpHost }]])
    expect(t.session.store.get().host?.uuid).toBe(sftpHost.uuid)
  })
  it('opens the default bookmark, but not in a new window', async () => {
    const prefs = { 'browser.open.bookmark.default': ftpHost.uuid }
    const t = await testController({ ...bare, prefs })
    await t.controller.start()
    expect(t.session.store.get().host?.uuid).toBe(ftpHost.uuid)
    const other = await testController({ ...bare, prefs, params: { tab: NEW_WINDOW } })
    await other.controller.start()
    expect(other.session.store.get().status).toBe('idle')
  })
  it('offers once to import bookmarks when there are none', async () => {
    const importBookmarks = vi.fn(async () => undefined)
    const empty = { ...bare.engine, 'bookmarks.list': async () => [] }
    const t = await testController({ engine: empty, answers: { importBookmarks } })
    await t.controller.start()
    await t.controller.start()
    expect(importBookmarks).toHaveBeenCalledOnce()
    // Not when other applications have none, and not when there are bookmarks.
    const nothing = await testController({ engine: { ...empty, 'bookmarks.importers': async () => [{ id: 'x', name: 'X', found: false }] }, answers: { importBookmarks } })
    await nothing.controller.start()
    const some = await testController({ ...bare, answers: { importBookmarks } })
    await some.controller.start()
    expect(importBookmarks).toHaveBeenCalledOnce()
  })
  it('connects to a host passed by the system', async () => {
    const t = await testController({ ...bare, params: { host: ftpHost } })
    await t.controller.start()
    expect(t.called('browser.connect')).toEqual([['mock', ftpHost]])
  })
  it('quick connects by nickname, address or name', async () => {
    const t = await testController(bare)
    await t.controller.start()
    await t.controller.quickConnect('public mirror')
    expect(t.session.store.get().host?.uuid).toBe(ftpHost.uuid)
    await t.controller.quickConnect('sftp://bob@files.example.com/data')
    expect(t.session.store.get().host).toMatchObject({ protocol: 'sftp', username: 'bob', defaultPath: '/data' })
  })
})

describe('file operations', () => {
  it('asks before deleting and leaves out nested files', async () => {
    const t = await connected()
    await t.session.toggle(dir(`${HOME}/images`), true)
    t.select('images', 'photo-01.jpg', 'robots.txt')
    await t.controller.run('file.delete')
    expect(t.ui.asked).toEqual(['Delete'])
    expect(t.called('files.delete')).toEqual([['mock', [ref('images', 'directory'), ref('robots.txt')], { trash: false }]])
  })
  it('does not delete when declined and stops asking on request', async () => {
    const replies = [{ ok: false, checked: true }, { ok: true, checked: true }]
    const confirm = vi.fn(async () => replies.shift()!)
    const t = await connected({ answers: { confirm } })
    for (const name of ['robots.txt', 'robots.txt', 'about.html']) { t.select(name); await t.controller.run('file.delete') }
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(t.called('files.delete')).toHaveLength(2)
    expect(t.prefs.get('browser.delete.confirm')).toBe('false')
  })
  it('always asks before deleting a volume, with its own text and Cancel as default', async () => {
    const confirm = vi.fn(async (_: Question) => ({ ok: true, checked: false }))
    const t = await connected({ prefs: { 'browser.delete.confirm': 'false' }, answers: { confirm }, engine: { 'files.delete': async () => {} } })
    await t.controller.operations.remove([makeItem('/bucket', 'volume')])
    expect(confirm.mock.calls[0]![0]).toMatchObject({ dangerous: true, detail: expect.stringContaining('bucket') })
    expect(confirm.mock.calls[0]![0].checkbox).toBeUndefined()
    expect(t.called('files.delete')).toEqual([['mock', [{ path: '/bucket', type: 'volume' }], { trash: false }]])
    confirm.mockResolvedValue({ ok: false, checked: false })
    await t.controller.operations.remove([makeItem('/bucket', 'volume')])
    expect(t.called('files.delete')).toHaveLength(1)
  })
  it('tells what becomes of deleted files', async () => {
    const messages: string[] = []
    const t = await connected({ answers: { confirm: async q => { messages.push(q.message); return { ok: false, checked: false } } } })
    const state = t.session.store.get().connection!
    const item = t.session.known(`${HOME}/robots.txt`)!
    const ask = async (capabilities: Partial<typeof state.capabilities>, i = item, permanently = false) => { t.session.store.set({ connection: { ...state, capabilities: { ...state.capabilities, ...capabilities } } }); await t.controller.operations.remove([i], permanently) }
    await ask({ trash: true })
    await ask({ trash: true, versions: false }, item, true)
    await ask({ versions: true, versioningConfig: true })
    await ask({ versions: true, versioningConfig: false })
    await ask({ trash: true }, { ...item, attributes: { previousVersion: true } })
    expect(messages.map(m => /trash|undone|enabled for the volume|server keeps|versions\? They cannot/.exec(m)?.[0])).toEqual(['trash', 'undone', 'enabled for the volume', 'server keeps', 'versions? They cannot'])
  })
  it('renames after a question and rejects bad names', async () => {
    const t = await connected()
    const item = t.session.known(`${HOME}/robots.txt`)!
    await t.controller.attempt(() => t.controller.operations.rename(item, 'a/b'))
    expect(t.ui.errors).toHaveLength(1)
    await t.controller.operations.rename(item, item.name)
    await t.controller.operations.rename(item, 'robots.bak')
    expect(t.called('files.rename')).toEqual([['mock', ref('robots.txt'), 'robots.bak']])
  })
  it('creates files and folders in the selected folder of the outline', async () => {
    const newFolder = vi.fn(async () => ({ name: 'new' }))
    const t = await connected({ answers: { newFolder, text: async () => 'x.txt' } })
    t.select('images')
    await t.controller.run('file.newFolder')
    await t.controller.run('file.newFile')
    expect(t.called('files.mkdir')).toEqual([['mock', ref('images', 'directory'), 'new', {}]])
    expect(t.called('files.touch')).toEqual([['mock', ref('images', 'directory'), 'x.txt']])
    expect(t.session.store.get().expanded.has(`${HOME}/images`)).toBe(true)
    await t.controller.run('view.list')
    await t.controller.run('file.newFolder')
    expect(t.called('files.mkdir')[1]![1]).toMatchObject({ path: HOME })
  })
  it('uploads files and folders', async () => {
    const t = await connected({ shell: { 'fs.stat': async p => ({ exists: true, directory: p.endsWith('folder'), size: 1, modified: 0 }) }, answers: { upload: async q => ({ paths: ['C:\\x\\folder', 'C:\\x\\a.txt'], directory: q.directories[0]! }) } })
    await t.controller.run('file.upload')
    expect(t.called('transfers.add')).toEqual([[{ kind: 'upload', host: sftpHost, roots: [{ remote: ref('folder', 'directory'), local: 'C:\\x\\folder' }, { remote: ref('a.txt'), local: 'C:\\x\\a.txt' }] }, 'mock']])
    expect(t.called('window.open')).toEqual([['transfers']])
  })
  it('downloads to the default folder, a chosen folder or a chosen name', async () => {
    const t = await connected({ shell: { 'dialog.open': async () => ['D:\\out'], 'dialog.save': async () => 'D:\\r.txt' }, prefs: { 'queue.window.open.transfer.start': 'false' } })
    t.select('robots.txt')
    for (const c of ['file.download', 'file.downloadTo', 'file.downloadAs']) await t.controller.run(c)
    expect(t.called('transfers.add').map(a => (a[0] as { roots: { local?: string }[] }).roots[0]!.local)).toEqual([undefined, 'D:\\out\\robots.txt', 'D:\\r.txt'])
    expect(t.called('window.open')).toEqual([])
  })
  it('downloads an address without a connection', async () => {
    const t = await testController({ answers: { download: async () => ({ url: 'ftp://ftp.example.org/pub/x.iso', folder: 'D:\\out' }) } })
    await t.controller.run('file.newDownload')
    expect(t.called('transfers.add')[0]![0]).toMatchObject({ kind: 'download', host: { hostname: 'ftp.example.org' }, roots: [{ remote: { path: '/pub/x.iso', type: 'file' }, local: 'D:\\out\\x.iso' }] })
  })
  it('double-click downloads, edits or opens an old version', async () => {
    const t = await connected({ engine: { 'files.preview': async () => 'C:\\tmp\\old.txt' } })
    const item = t.session.known(`${HOME}/robots.txt`)!
    await t.controller.open(item)
    expect(t.called('transfers.add')).toHaveLength(1)
    t.prefs.set('browser.doubleclick.edit', 'true')
    await t.controller.open(item)
    expect(t.called('editor.open')).toHaveLength(1)
    await t.controller.open({ ...item, versionId: 'v1', attributes: { previousVersion: true } })
    expect(t.called('shell.openPath')).toEqual([['C:\\tmp\\old.txt']])
  })
  it('creates archives in the chosen format', async () => {
    const archive = vi.fn(async (_b: string, _i: unknown, _f: ArchiveFormat) => {})
    const t = await connected({ engine: { 'files.archive': archive } })
    t.select('css')
    await t.controller.run('file.createArchive', 'zip')
    await t.controller.run('file.createArchive')
    expect(archive.mock.calls.map(c => c[2])).toEqual(['zip', 'tar'])
  })
  it('proposes the configured number of days when files are restored from an archive', async () => {
    const proposed: number[] = []
    const restore = vi.fn(async (_b: string, _i: unknown, _d: number) => {})
    const t = await connected({ engine: { 'files.restore': restore }, answers: { restoreDays: async (_, days) => { proposed.push(days); return days } } })
    const key = 's3.glacier.restore.expiration.days'
    const run = async () => { t.select('robots.txt'); await t.controller.run('file.restore') }
    await run()
    t.prefs.set(key, '10')
    await run()
    // A connection profile and the bookmark come before the preference.
    const { connection } = t.session.store.get()
    t.session.store.set({ connection: { ...connection!, descriptor: { ...connection!.descriptor, properties: { [key]: '5' } } } })
    await run()
    t.session.store.set({ connection: { ...t.session.store.get().connection!, host: { ...connection!.host, custom: { [key]: '3' } } } })
    await run()
    // Nothing that the server would refuse is proposed.
    t.session.store.set({ connection })
    for (const bad of ['0', '-1', '2.5', 'x', '']) { t.prefs.set(key, bad); await run() }
    expect(proposed).toEqual([2, 10, 5, 3, 2, 2, 2, 2, 2])
    expect(restore.mock.calls.map(c => c[2])).toEqual(proposed)
  })
  it('synchronises the selected or the current folder', async () => {
    const t = await connected({ answers: { synchronize: async () => 'D:\\web' } })
    await t.controller.run('file.synchronize')
    t.select('css')
    await t.controller.run('file.synchronize')
    expect(t.called('transfers.add').map(a => (a[0] as { roots: unknown[] }).roots)).toEqual([[{ remote: { path: HOME, type: 'directory' }, local: 'D:\\web' }], [{ remote: ref('css', 'directory'), local: 'D:\\web' }]])
  })
})

describe('copy and paste', () => {
  it('moves cut files once', async () => {
    const t = await connected()
    t.select('robots.txt')
    await t.controller.run('edit.cut')
    t.select('css')
    await t.controller.run('edit.paste')
    await t.controller.run('edit.paste')
    expect(t.called('files.move')).toEqual([['mock', [ref('robots.txt')], ref('css', 'directory')]])
  })
  it('copies into another folder and duplicates in the same one', async () => {
    const duplicate = vi.fn(async () => file('/x'))
    const t = await connected({ engine: { 'files.duplicate': duplicate } })
    t.select('robots.txt')
    await t.controller.run('edit.copy')
    await t.controller.run('edit.paste')
    expect(duplicate).toHaveBeenCalledOnce()
    t.select('css')
    await t.controller.run('edit.paste')
    expect(t.called('files.copy')).toEqual([['mock', [ref('robots.txt')], ref('css', 'directory')]])
  })
  it('uploads files copied in the file manager', async () => {
    const t = await connected({ shell: { 'clipboard.readFiles': async () => ['C:\\b.txt'] } })
    await t.controller.run('edit.paste')
    expect(t.called('transfers.add')[0]![0]).toMatchObject({ kind: 'upload', roots: [{ remote: ref('b.txt') }] })
  })
  it('copies between servers with a transfer', async () => {
    const t = await connected()
    const payload = { browserId: 'other', host: ftpHost, items: [dir('/pub/docs')] }
    expect([ITEMS_TYPE, serverType(ftpHost)]).not.toContain(serverType(sftpHost))
    await t.controller.operations.drop('transfer', payload, dir(HOME))
    expect(t.called('transfers.add')[0]![0]).toEqual({ kind: 'copy', host: ftpHost, targetHost: sftpHost, roots: [{ remote: { path: '/pub/docs', type: 'directory' }, target: ref('docs', 'directory') }] })
  })
})

describe('dragging to other applications', () => {
  it('tells whether the button was still pressed when the files were ready', async () => {
    const replies = [new BackendError('canceled'), undefined]
    const t = await connected({ engine: { 'files.preview': async () => 'C:\\tmp\\r.txt' }, shell: { 'drag.start': async () => { const e = replies.shift(); if (e) throw e } } })
    const items = [t.session.known(`${HOME}/robots.txt`)!]
    expect(await t.controller.operations.dragOut(items)).toBe(false)
    expect(await t.controller.operations.dragOut(items)).toBe(true)
    expect(t.ui.errors).toEqual([])
  })
})

describe('addresses', () => {
  const urls = async (_b: string, item: { path: string }): Promise<UrlEntry[]> => [{ kind: 'provider', url: `sftp://h${item.path}`, label: 'SFTP URL' }, { kind: 'web', url: `http://h${item.path}`, label: 'HTTP URL' }]
  it('copies one line per file and prefers web pages for opening', async () => {
    const t = await connected({ engine: { 'files.urls': urls as never } })
    t.select('robots.txt', 'about.html')
    await t.controller.run('edit.copyUrl', 'web')
    expect(t.called('clipboard.writeText')).toEqual([[`http://h${HOME}/about.html\nhttp://h${HOME}/robots.txt`]])
    await t.controller.run('file.openUrl')
    expect(t.called('shell.openExternal')).toEqual([[`http://h${HOME}/about.html`], [`http://h${HOME}/robots.txt`]])
  })
  it('asks before opening many pages', async () => {
    const confirm = vi.fn(async () => ({ ok: false, checked: false }))
    const t = await connected({ answers: { confirm } })
    await t.controller.operations.openUrls(Array(10).fill('http://x'))
    await t.controller.operations.openUrls(Array(11).fill('http://x'))
    expect(confirm).toHaveBeenCalledOnce()
    expect(t.called('shell.openExternal')).toHaveLength(10)
  })
})

describe('info window', () => {
  it('follows the selection only when wanted', async () => {
    const t = await connected()
    t.select('robots.txt')
    t.select('about.html')
    await vi.waitFor(() => expect(t.called('window.notify')).toEqual([['info', { browserId: 'mock', items: [ref('about.html')] }]]))
    t.prefs.set('browser.info.inspector', 'false')
    t.select('robots.txt')
    await settle(250)
    expect(t.called('window.notify')).toHaveLength(1)
    await t.controller.run('file.info')
    expect(t.called('window.open')).toEqual([['info', { browserId: 'mock', items: [ref('robots.txt')] }]])
  })
})

describe('bookmarks', () => {
  const open = async (options: Parameters<typeof testController>[0] = {}) => { const t = await testController(options); await t.controller.bookmarks.start(); t.calls.length = 0; return t }
  it('saves the open connection with the current folder', async () => {
    const t = await open()
    await t.controller.connect(sftpHost)
    await t.session.navigate(dir(`${HOME}/css`))
    await t.controller.run('bookmark.new')
    const [saved] = t.called('bookmarks.save')[0] as [typeof sftpHost]
    expect(saved).toMatchObject({ hostname: sftpHost.hostname, defaultPath: `${HOME}/css` })
    expect(t.called('window.open')).toEqual([['bookmark', { bookmarkUuid: saved.uuid }]])
  })
  it('deletes, duplicates and sorts', async () => {
    const t = await open()
    t.controller.bookmarks.select(new Set([ftpHost.uuid]))
    await t.controller.run('bookmark.duplicate')
    await vi.waitFor(() => expect(t.controller.bookmarks.store.get().bookmarks.map(b => b.nickname)).toContain('Public Mirror copy'))
    t.controller.bookmarks.select(new Set([ftpHost.uuid]))
    await t.controller.run('bookmark.delete')
    expect(t.called('bookmarks.remove')).toEqual([['bookmarks', [ftpHost.uuid]]])
    await t.controller.run('bookmark.sortHostname')
    const names = t.controller.bookmarks.store.get().bookmarks.map(b => b.hostname)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
  })
  it('imports dropped files at the drop position and uploads others', async () => {
    const added = { ...ftpHost, uuid: 'new' }
    let list = [...sampleHosts]
    const reorder = vi.fn(async (ids: string[]) => { list = ids.map(i => list.find(h => h.uuid === i)!) })
    const t = await open({ engine: { 'bookmarks.importFiles': async () => { list.push(added); return [added] }, 'bookmarks.list': async s => s === 'bookmarks' ? list : [], 'bookmarks.reorder': reorder } })
    await t.controller.bookmarks.drop(['C:\\a.duck', 'C:\\b.txt'], '', sftpHost)
    expect(reorder.mock.calls[0]![0].slice(0, 2)).toEqual(['new', sftpHost.uuid])
    expect(t.called('transfers.add')[0]![0]).toMatchObject({ kind: 'upload', host: sftpHost, roots: [{ remote: ref('b.txt') }] })
  })
  it('creates bookmarks from dropped addresses', async () => {
    const t = await open()
    await t.controller.bookmarks.drop([], 'ftp://files.example.org/pub')
    expect(t.called('bookmarks.save')[0]![0]).toMatchObject({ hostname: 'files.example.org', defaultPath: '/pub' })
  })
  it('imports from other applications and reports failures', async () => {
    const from = vi.fn(async (id: string) => { if (id === 'bad') throw new BackendError('local-not-found'); return { added: [ftpHost], skipped: [{ name: 'Old', reason: 'Unknown protocol' }] } })
    const t = await open({ engine: { 'bookmarks.importFrom': from }, answers: { importBookmarks: async () => ({ importers: ['filezilla', 'bad'], files: false }) } })
    await t.controller.run('bookmark.import')
    expect(from).toHaveBeenCalledTimes(2)
    expect(t.ui.errors).toHaveLength(1)
  })
})
