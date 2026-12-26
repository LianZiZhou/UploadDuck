/** Commands act on what the user saw when choosing them, even if the list has changed in the meantime. */
import { describe, expect, it, vi } from 'vitest'
import type { PathRef, RemoteItem } from '../../../src/core/contracts/index.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { sampleHosts } from '../../../src/ui/dev/mock.ts'
import type { MenuItem } from '../../../src/ui/kit/types.ts'
import { bookmarkMenu, fileMenu, menuBar } from '../../../src/ui/windows/browser/menus.ts'
import { buildRows } from '../../../src/ui/windows/browser/rows.ts'
import type { Question, TextQuestion } from '../../../src/ui/windows/browser/ui.ts'
import { dir, file, HOME, settle, testController } from './support.ts'

const [sftpHost, ftpHost] = sampleHosts as [typeof sampleHosts[0], typeof sampleHosts[0]] & typeof sampleHosts
const connected = async (options: Parameters<typeof testController>[0] = {}) => { const t = await testController(options); await t.controller.connect(sftpHost); t.calls.length = 0; return { ...t, source: { controller: t.controller, windows: () => [] } } }
const ref = (name: string, type = 'file') => ({ path: `${HOME}/${name}`, type })
const press = (items: MenuItem[], id: string) => { const item = items.find(i => i.id === id); if (!item?.onClick) throw new Error(`No entry ${id}`); item.onClick() }
const submenu = async (items: MenuItem[], id: string): Promise<MenuItem[]> => { const { submenu: s } = items.find(i => i.id === id)!; return typeof s === 'function' ? await s() : s! }

describe('a menu that was opened before the list changed', () => {
  it('deletes the file it was opened for', async () => {
    const t = await connected()
    t.select('robots.txt')
    const menu = fileMenu(t.source)
    t.select('index.html')
    press(menu, 'file.delete')
    await vi.waitFor(() => expect(t.called('files.delete')).toHaveLength(1))
    expect(t.called('files.delete')[0]![1]).toEqual([ref('robots.txt')])
  })
  it('also in the menu bar and in submenus', async () => {
    const archive = vi.fn(async () => {})
    const t = await connected({ engine: { 'files.archive': archive } })
    t.select('robots.txt')
    const { items } = menuBar(t.source).find(m => m.id === 'file')!
    const menu = typeof items === 'function' ? items() : items
    t.select('index.html')
    ;(await submenu(menu, 'file.createArchive'))[0]!.onClick!()
    const editors = await submenu(menu, 'file.editWith')
    editors[0]!.onClick!()
    ;(await submenu(menu, 'file.openUrl'))[1]!.onClick!()
    await vi.waitFor(() => expect(t.called('shell.openExternal')).toHaveLength(1))
    expect(archive.mock.calls).toEqual([['mock', [ref('robots.txt')], 'tar']])
    expect(t.called('editor.list')).toEqual([['robots.txt']])
    expect((t.called('editor.open')[0]![1] as RemoteItem).name).toBe('robots.txt')
    expect(t.called('files.urls').map(a => (a[1] as RemoteItem).name)).toEqual(['robots.txt', 'robots.txt'])
  })
  it('creates a folder and uploads where it was opened', async () => {
    const t = await connected({ answers: { newFolder: async () => ({ name: 'new' }), upload: async q => ({ paths: ['C:\\a.txt'], directory: q.directories[0]! }) } })
    t.select('images')
    const menu = fileMenu(t.source)
    t.select('css')
    press(menu, 'file.newFolder')
    press(menu, 'file.upload')
    await vi.waitFor(() => expect(t.called('transfers.add')).toHaveLength(1))
    expect(t.called('files.mkdir')[0]![1]).toEqual(ref('images', 'directory'))
    expect(t.called('transfers.add')[0]![0]).toMatchObject({ roots: [{ remote: { path: `${HOME}/images/a.txt` } }] })
  })
  it('renames the file it was opened for', async () => {
    const t = await connected()
    t.select('robots.txt')
    const menu = fileMenu(t.source)
    t.select('index.html')
    press(menu, 'file.rename')
    await vi.waitFor(() => expect(t.session.store.get().editing).toMatchObject({ key: `${HOME}/robots.txt` }))
  })
  it('does nothing after the connection has ended or another one was opened', async () => {
    const t = await connected()
    t.select('robots.txt')
    const menu = fileMenu(t.source)
    await t.controller.connect({ ...ftpHost, defaultPath: HOME })
    t.calls.length = 0
    press(menu, 'file.delete')
    await settle(20)
    expect(t.called('files.delete')).toEqual([])
    expect(t.ui.asked).toEqual([])
  })
  it('deletes the bookmark it was opened for', async () => {
    const t = await testController()
    await t.controller.bookmarks.start()
    t.controller.bookmarks.select(new Set([ftpHost.uuid]))
    const menu = bookmarkMenu({ controller: t.controller, windows: () => [] })
    t.controller.bookmarks.select(new Set([sftpHost.uuid]))
    press(menu, 'bookmark.delete')
    await vi.waitFor(() => expect(t.called('bookmarks.remove')).toEqual([['bookmarks', [ftpHost.uuid]]]))
  })
})

describe('selection', () => {
  const reload = { browser: 'mock', directories: [HOME], select: [`${HOME}/index.html`] }
  const names = (t: Awaited<ReturnType<typeof connected>>) => t.session.selected().map(i => i.name)
  it('is not replaced by a transfer that ends in the background', async () => {
    const t = await connected()
    t.select('robots.txt')
    t.duck.engine.emit('browser.reload', reload)
    await settle(20)
    expect(names(t)).toEqual(['robots.txt'])
  })
  it('shows new files when nothing is selected', async () => {
    const t = await connected()
    t.duck.engine.emit('browser.reload', reload)
    await vi.waitFor(() => expect(names(t)).toEqual(['index.html']))
  })
  it('moves to the result of an own command', async () => {
    const t = await connected({ engine: { 'files.touch': async () => { t.duck.engine.emit('browser.reload', reload); return file(`${HOME}/index.html`) } }, answers: { text: async () => 'index2.html' } })
    t.select('robots.txt')
    await t.controller.run('file.newFile')
    await vi.waitFor(() => expect(names(t)).toEqual(['index.html']))
  })
  it('renames the visible file when a filter hides other selected ones', async () => {
    const t = await connected()
    t.select('about.html', 'robots.txt')
    t.session.setFilter('*.txt')
    await t.controller.run('file.rename')
    expect(t.session.store.get().editing).toMatchObject({ key: `${HOME}/robots.txt` })
  })
  it('search results of equal names stay different files after a reload', async () => {
    const twins = ['A', 'B'].map(fileId => ({ ...file(`${HOME}/report.pdf`), fileId }))
    const t = await connected({ engine: { 'browser.list': async () => twins, 'browser.search': async () => twins } })
    await t.session.find('report')
    t.duck.engine.emit('browser.reload', { browser: 'mock', directories: [HOME] })
    await settle(20)
    expect(t.session.rows().map(r => r.item.fileId).sort()).toEqual(['A', 'B'])
  })
  it('stays with its file when equal names change their order', () => {
    const twin = (fileId: string, modified: number) => ({ ...file('/report.pdf', 1, { modified }), fileId })
    const rows = (items: RemoteItem[], ascending = true) => buildRows({ directory: '/', listings: new Map([['/', { items, loading: false }]]), sort: { column: 'modified', ascending }, outline: false, expanded: new Set(), showHidden: false })
    const [a, b] = [twin('A', 1), twin('B', 2)]
    const first = rows([a, b])
    const selected = first.find(r => r.item.fileId === 'A')!.key
    expect(rows([a, b], false).find(r => r.key === selected)!.item.fileId).toBe('A')
    // Its twin must not inherit the selection when the file is deleted.
    expect(rows([b]).some(r => r.key === selected)).toBe(false)
    expect(new Set(first.map(r => r.key)).size).toBe(2)
  })
})

describe('bookmark commands', () => {
  it('never act on entries that the filter hides', async () => {
    const t = await testController()
    await t.controller.bookmarks.start()
    t.controller.store.set({ pane: 'bookmarks', bookmarkFilter: 'mirror' })
    await t.controller.run('edit.selectAll')
    await t.controller.run('bookmark.delete')
    expect(t.called('bookmarks.remove')).toEqual([['bookmarks', [ftpHost.uuid]]])
    // Selected first and hidden afterwards.
    t.controller.store.set({ bookmarkFilter: '' })
    t.controller.bookmarks.select(new Set([sftpHost.uuid]))
    t.controller.store.set({ bookmarkFilter: 'cloud' })
    await t.controller.run('bookmark.delete')
    expect(t.called('bookmarks.remove')).toHaveLength(1)
  })
  it('quick connect finds the second bookmark of the same server by its name', async () => {
    const twin = { ...sftpHost, uuid: 'twin', nickname: 'Staging', identityFile: 'C:\\staging.pem' }
    const t = await testController({ engine: { 'bookmarks.list': async s => s === 'bookmarks' ? [sftpHost, twin] : [] } })
    await t.controller.bookmarks.start()
    await t.controller.quickConnect('staging')
    expect((t.called('browser.connect')[0]![1] as typeof sftpHost).uuid).toBe('twin')
  })
  it('quick connect logs in with the password of an address and keeps it nowhere', async () => {
    const parsed: string[] = []
    const t = await testController({ engine: { 'host.parse': async input => { parsed.push(input); return { ...ftpHost, uuid: 'new', username: 'bob', anonymous: false } } } })
    await t.controller.quickConnect('ftp://bob:s3cret@ftp.example.org/')
    expect(parsed).toEqual(['ftp://bob@ftp.example.org/'])
    expect(t.called('browser.connect')[0]![2]).toEqual({ username: 'bob', password: 's3cret', save: false })
    expect(JSON.stringify([t.session.store.get(), t.controller.store.get(), t.controller.bookmarks.store.get()])).not.toContain('s3cret')
  })
  it('exports bookmarks only: the engine does not know files of the history', async () => {
    const t = await testController()
    await t.controller.bookmarks.start()
    t.controller.bookmarks.select(new Set([ftpHost.uuid]))
    const exportEntry = () => bookmarkMenu({ controller: t.controller, windows: () => [] }).find(i => i.id === 'bookmark.export')!
    expect(exportEntry().disabled).toBe(false)
    t.controller.setPane('history')
    expect(exportEntry().disabled).toBe(true)
  })
})

describe('several addresses of one kind', () => {
  it('copies the chosen one', async () => {
    const urls = async () => [1, 7].map(d => ({ kind: 'signed' as const, url: `https://x/?days=${d}`, label: `Expires in ${d} days` }))
    const t = await connected({ engine: { 'files.urls': urls } })
    t.select('robots.txt')
    const { items } = menuBar(t.source).find(m => m.id === 'edit')!
    ;(await submenu(typeof items === 'function' ? items() : items, 'edit.copyUrl'))[1]!.onClick!()
    await vi.waitFor(() => expect(t.called('clipboard.writeText')).toEqual([['https://x/?days=7']]))
  })
})

describe('questions', () => {
  it('make Cancel the default when files are lost for good', async () => {
    const asked: Question[] = []
    const t = await connected({ answers: { confirm: async q => { asked.push(q); return { ok: false, checked: false } } } })
    t.select('robots.txt')
    await t.controller.run('file.delete')
    const { connection } = t.session.store.get()
    t.session.store.set({ connection: { ...connection!, capabilities: { ...connection!.capabilities, trash: true } } })
    await t.controller.run('file.delete')
    await t.controller.bookmarks.remove('bookmarks', [ftpHost])
    await t.controller.bookmarks.remove('history', [ftpHost])
    expect(asked.map(q => !!q.dangerous)).toEqual([true, false, true, false])
  })
  it('keep cut files on the clipboard when the move is declined', async () => {
    const answers = [false, true]
    const t = await connected({ answers: { confirm: async () => ({ ok: answers.shift()!, checked: false }) } })
    t.select('robots.txt')
    await t.controller.run('edit.cut')
    t.select('css')
    await t.controller.run('edit.paste')
    expect(t.called('files.move')).toEqual([])
    await t.controller.run('edit.paste')
    expect(t.called('files.move')).toHaveLength(1)
  })
  it('ask for the server when the toolbar has no address field', async () => {
    const text = vi.fn(async () => 'ftp.example.org')
    const t = await testController({ prefs: { 'browser.toolbar': 'go.refresh' }, answers: { text } })
    await t.controller.run('go.quickConnect')
    expect(t.called('browser.connect')).toHaveLength(1)
    t.prefs.set('browser.toolbar', 'quick.connect')
    await t.controller.run('go.quickConnect')
    expect(text).toHaveBeenCalledOnce()
    expect(t.controller.store.get().focus?.field).toBe('quickConnect')
  })
})

describe('renaming in place', () => {
  it('ends when the file disappears', async () => {
    let items = [file(`${HOME}/a`), file(`${HOME}/b`)]
    const t = await connected({ engine: { 'browser.list': async () => items } })
    t.select('a')
    await t.controller.run('file.rename')
    items = [file(`${HOME}/b`)]
    t.duck.engine.emit('browser.reload', { browser: 'mock', directories: [HOME] })
    await vi.waitFor(() => expect(t.names()).toEqual(['b']))
    await settle(10)
    expect(t.session.store.get().editing).toBeUndefined()
  })
})

describe('uploads to a bookmark', () => {
  it('need a volume where only volumes are at the root', async () => {
    const s3Host = sampleHosts[2]!
    const problems: (string | undefined)[] = []
    const text = vi.fn(async (q: TextQuestion) => { problems.push(q.validate!('/'), q.validate!('x'), q.validate!('/bucket')); return '/bucket' })
    const t = await testController({ answers: { text } })
    await t.controller.operations.uploadTo({ ...s3Host, defaultPath: '/' }, ['C:\\a.txt'])
    expect(problems.map(Boolean)).toEqual([true, true, false])
    expect(t.called('transfers.add')[0]![0]).toMatchObject({ roots: [{ remote: { path: '/bucket/a.txt' } }] })
    await t.controller.operations.uploadTo({ ...sftpHost, defaultPath: '/' }, ['C:\\a.txt'])
    expect(text).toHaveBeenCalledOnce()
  })
})

describe('vaults', () => {
  it('are locked and unlocked for the open folder without a selection', async () => {
    const lock = vi.fn(async () => {}), unlock = vi.fn(async () => {})
    const t = await connected({ engine: { 'files.lockVault': lock, 'files.unlockVault': unlock } })
    await t.controller.run('file.lockVault')
    await t.controller.run('file.unlockVault')
    expect([lock, unlock].map(f => f.mock.calls.length)).toEqual([0, 0])
    const { connection, workdir } = t.session.store.get()
    t.session.store.set({ connection: { ...connection!, vault: `${HOME}` } })
    await t.controller.run('file.lockVault')
    expect(lock.mock.calls).toEqual([['mock', { path: HOME, type: 'directory' }]])
    // The passphrase prompt was canceled: the encrypted contents are listed.
    t.session.store.set({ connection: connection!, listings: new Map([[workdir!.path, { items: [file(`${HOME}/vault.cryptomator`), dir(`${HOME}/d`)], loading: false }]]) })
    await t.controller.run('file.unlockVault')
    expect(unlock.mock.calls).toEqual([['mock', { path: HOME, type: 'directory' }]])
  })
})

describe('ids of the provider', () => {
  const ID = { path: `${HOME}/images`, type: 'directory', fileId: 'folder-2' }
  /** A folder and a shortcut to a folder; the provider allows equal names, so only the ids tell them apart. */
  const listing = async (_b: string, d: PathRef) => d.path !== HOME ? [] : [{ ...dir(`${HOME}/images`), fileId: 'folder-2' }, { ...makeItem(`${HOME}/link`, 'symlink'), linkTargetType: 'directory' as const, fileId: 'shortcut-1' }, { ...file(`${HOME}/a.txt`), fileId: 'a', parentId: 'home' }]
  it('are kept for the folder that receives something', async () => {
    const t = await connected({ engine: { 'browser.list': listing, 'files.move': async () => [] }, answers: { newFolder: async () => ({ name: 'new' }), text: async () => 'new.txt', confirm: async () => ({ ok: true, checked: false }) } })
    t.select('images')
    await t.controller.run('file.newFolder')
    t.select('images')
    await t.controller.run('file.newFile')
    expect([t.called('files.mkdir')[0]![1], t.called('files.touch')[0]![1]]).toEqual([ID, ID])
    await t.controller.operations.upload(['C:\\b.txt'], ID as PathRef)
    expect(t.called('transfers.add')[0]![0]).toMatchObject({ roots: [{ remote: { path: `${HOME}/images/b.txt`, parentId: 'folder-2' } }] })
    t.select('a.txt')
    await t.controller.run('edit.cut')
    t.select('images')
    await t.controller.run('edit.paste')
    expect(t.called('files.move')[0]!.slice(1)).toEqual([[{ path: `${HOME}/a.txt`, type: 'file', fileId: 'a', parentId: 'home' }], ID])
  })
  it('are kept for links to folders and for the folder that is open', async () => {
    const t = await connected({ engine: { 'browser.list': listing }, answers: { newFolder: async () => ({ name: 'new' }) } })
    await t.session.navigate(t.session.rows().find(r => r.item.name === 'link')!.item)
    expect(t.called('browser.list').at(-1)![1]).toEqual({ path: `${HOME}/link`, type: 'directory', fileId: 'shortcut-1' })
    t.session.select(new Set())
    await t.controller.run('file.newFolder')
    expect(t.called('files.mkdir')[0]![1]).toEqual({ path: `${HOME}/link`, type: 'directory', fileId: 'shortcut-1' })
  })
})

describe('links from other applications', () => {
  it('do not abort a login that is in progress', async () => {
    let finish: (() => void) | undefined
    const t = await testController({ engine: { 'browser.connect': (b, h) => new Promise((_, reject) => { finish = () => reject(new Error(String(b) + h.uuid)) }) } })
    void t.controller.connect(sftpHost)
    await vi.waitFor(() => expect(finish).toBeTruthy())
    t.duck.shell.emit('open-host', { host: ftpHost })
    await vi.waitFor(() => expect(t.called('window.open')).toEqual([['browser', { host: ftpHost }]]))
    expect(t.called('browser.connect')).toHaveLength(1)
    expect(t.called('browser.disconnect')).toEqual([])
    expect(t.session.store.get().status).toBe('connecting')
  })
  it('use a window that is not connected', async () => {
    const t = await testController()
    t.duck.shell.emit('open-host', { host: ftpHost })
    await vi.waitFor(() => expect(t.called('browser.connect')).toHaveLength(1))
    expect(t.called('window.open')).toEqual([])
  })
})

describe('filter', () => {
  it('follows the column with versions', async () => {
    const t = await connected({ engine: { 'browser.list': async () => [{ ...file(`${HOME}/a.txt`), versionId: 'abcdef' }, file(`${HOME}/b.txt`)] } })
    t.session.setFilter('cde')
    expect(t.names()).toEqual([])
    t.prefs.set('browser.columns', 'name,version')
    expect(t.names()).toEqual(['a.txt'])
    t.prefs.set('browser.columns', 'name')
    expect(t.names()).toEqual([])
  })
})

describe('Quick Look', () => {
  it('shows one selected file on a Mac', async () => {
    const quickLook = vi.fn(async () => {})
    const t = await connected({ engine: { 'files.preview': async () => '/tmp/robots.txt' }, shell: { 'shell.quickLook': quickLook } })
    t.select('robots.txt')
    await t.controller.quickLook()
    expect(quickLook.mock.calls).toEqual([['/tmp/robots.txt']])
    t.select('robots.txt', 'index.html')
    await t.controller.quickLook()
    t.select('images')
    await t.controller.quickLook()
    expect(quickLook).toHaveBeenCalledOnce()
  })
})

describe('folders', () => {
  it('keeps the folder of a menu that belongs to the empty area', async () => {
    const t = await connected({ answers: { newFolder: async () => ({ name: 'new' }) } })
    const menu = fileMenu(t.source)
    await t.session.navigate(dir(`${HOME}/css`))
    press(menu, 'file.newFolder')
    await vi.waitFor(() => expect(t.called('files.mkdir')).toHaveLength(1))
    expect(t.called('files.mkdir')[0]![1]).toMatchObject({ path: HOME })
  })
})
