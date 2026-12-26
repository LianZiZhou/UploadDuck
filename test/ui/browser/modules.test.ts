import { describe, expect, it, vi } from 'vitest'
import { sampleCapabilities, sampleHosts, sampleProtocols } from '../../../src/ui/dev/mock.ts'
import { MENUS, COMMANDS, command } from '../../../src/shared/commands.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import type { UrlEntry } from '../../../src/core/contracts/index.ts'
import { commandForKey, parseAccelerator, shortcutText } from '../../../src/ui/windows/browser/accelerators.ts'
import type { KeyInput } from '../../../src/ui/windows/browser/accelerators.ts'
import { bookmarkSize, completions, filterHosts, groupByLabel, hostAddress, reorder } from '../../../src/ui/windows/browser/bookmark-list.ts'
import { bookmarkOf, droppedUrls } from '../../../src/ui/windows/browser/bookmarks.ts'
import { createClipboard } from '../../../src/ui/windows/browser/clipboard.ts'
import { COLUMNS, parseColumns, serializeWidths, sortItems, toggleColumn } from '../../../src/ui/windows/browser/columns.ts'
import { isEnabled, isVisible } from '../../../src/ui/windows/browser/command-state.ts'
import type { CommandContext } from '../../../src/ui/windows/browser/command-state.ts'
import { dropDirectory, dropKind, ITEMS_TYPE, readPayload, serverType, writePayload } from '../../../src/ui/windows/browser/drop.ts'
import { backEntries, canGo, emptyHistory, forwardEntries, step, visit } from '../../../src/ui/windows/browser/history.ts'
import { displayName, iconOf } from '../../../src/ui/windows/browser/items.ts'
import { createLogBuffer } from '../../../src/ui/windows/browser/log-buffer.ts'
import { duplicateName, localBasename, localJoin, localName, nameProblem } from '../../../src/ui/windows/browser/names.ts'
import { commonUrls, nameList, targetRef } from '../../../src/ui/windows/browser/operations.ts'
import { listingHtml } from '../../../src/ui/windows/browser/print.ts'
import { buildRows, buildSearchRows, topmost } from '../../../src/ui/windows/browser/rows.ts'
import { resolvePath } from '../../../src/ui/windows/browser/session.ts'
import { available, insert, move, parseToolbar } from '../../../src/ui/windows/browser/toolbar-config.ts'
import { createWindowList } from '../../../src/ui/windows/browser/windows.ts'
import { makeItem } from '../../../src/core/util/paths.ts'
import { dir, file, settle } from './support.ts'

const [sftpHost, ftpHost, s3Host] = sampleHosts as [typeof sampleHosts[0], typeof sampleHosts[0], typeof sampleHosts[0]] & typeof sampleHosts
const [ftp, sftp, , s3] = sampleProtocols as [typeof sampleProtocols[0], typeof sampleProtocols[0], typeof sampleProtocols[0], typeof sampleProtocols[0]] & typeof sampleProtocols
const paths = (rows: { item: { path: string } }[]) => rows.map(r => r.item.path)

describe('columns', () => {
  it('keeps the name, drops unknown ids and restores widths', () => {
    expect(parseColumns('size,bogus,size', 'size:123,name:9')).toEqual([{ id: 'name', width: 280 }, { id: 'size', width: 123 }])
    expect(parseColumns(DEFAULTS['browser.columns']!).map(c => c.id)).toEqual(['name', 'size', 'modified', 'permissions'])
  })
  it('keeps widths of hidden columns', () => {
    expect(serializeWidths([{ id: 'name', width: 200.4 }], 'size:90,name:300')).toBe('size:90,name:200')
  })
  it('inserts a column at its usual place', () => {
    expect(toggleColumn(['name', 'size', 'permissions'], 'owner')).toEqual(['name', 'size', 'owner', 'permissions'])
    expect(toggleColumn(['name', 'size'], 'size')).toEqual(['name'])
    expect(toggleColumn(['name'], 'name')).toEqual(['name'])
  })
  it('sorts names naturally and ignores case', () => {
    const items = ['/file10', '/File2', '/a'].map(p => file(p))
    expect(sortItems(items, { column: 'name', ascending: true }).map(i => i.name)).toEqual(['a', 'File2', 'file10'])
    expect(sortItems(items, { column: 'name', ascending: false }).map(i => i.name)).toEqual(['file10', 'File2', 'a'])
  })
  it('sorts by size, with unknown values first and ties by name', () => {
    const items = [file('/b', 5), file('/c', 1), file('/a', 5), dir('/d', { size: 99 }), makeItem('/u', 'file')]
    expect(sortItems(items, { column: 'size', ascending: true }).map(i => i.name)).toEqual(['u', 'd', 'c', 'a', 'b'])
  })
  it('puts folders first when sorted by kind', () => {
    expect(sortItems([file('/a.txt'), dir('/z')], { column: 'kind', ascending: true }).map(i => i.name)).toEqual(['z', 'a.txt'])
  })
  it('gives every column text for a bare item', () => {
    for (const c of COLUMNS) expect(c.text(makeItem('/x', 'file'))).toMatch(/\S/)
  })
})

describe('rows', () => {
  const listings = new Map([
    ['/', { items: [file('/b.txt'), dir('/a'), file('/.hidden')], loading: false }],
    ['/a', { items: [file('/a/one.html'), dir('/a/sub')], loading: false }],
  ])
  const base = { directory: '/', listings, sort: { column: 'name', ascending: true }, outline: true, expanded: new Set<string>(), showHidden: false }
  it('flattens expanded folders in the outline only', () => {
    const expanded = new Set(['/a'])
    expect(buildRows({ ...base, expanded }).map(r => [r.item.path, r.level])).toEqual([['/a', 0], ['/a/one.html', 1], ['/a/sub', 1], ['/b.txt', 0]])
    expect(paths(buildRows({ ...base, expanded, outline: false }))).toEqual(['/a', '/b.txt'])
  })
  it('shows hidden files on request', () => { expect(paths(buildRows({ ...base, showHidden: true }))).toContain('/.hidden') })
  it('filters with wildcards and keeps folders with matching contents', () => {
    const expanded = new Set(['/a'])
    expect(paths(buildRows({ ...base, expanded, filter: '*.HTML' }))).toEqual(['/a', '/a/one.html'])
    expect(paths(buildRows({ ...base, filter: '*.html' }))).toEqual([])
    expect(paths(buildRows({ ...base, filter: 'B.T' }))).toEqual(['/b.txt'])
  })
  it('gives versions and equal names their own keys', () => {
    const items = [file('/x', 1), { ...file('/x', 1, { previousVersion: true }), versionId: 'v1' }, { ...file('/y'), fileId: '1' }, { ...file('/y'), fileId: '2' }]
    const rows = buildRows({ ...base, listings: new Map([['/', { items, loading: false }]]), showHidden: true })
    expect(rows).toHaveLength(4)
    expect(new Set(rows.map(r => r.key)).size).toBe(4)
    expect(rows[0]!.key).toBe('/x')
  })
  it('builds the folders above search results', () => {
    const options = { directory: '/', sort: base.sort, showHidden: false, results: [file('/a/deep/hit.txt'), file('/top.txt')], collapsed: new Set<string>(), known: () => undefined }
    expect(buildSearchRows({ ...options, outline: true }).map(r => [r.item.path, r.level])).toEqual([['/a', 0], ['/a/deep', 1], ['/a/deep/hit.txt', 2], ['/top.txt', 0]])
    expect(buildSearchRows({ ...options, outline: false }).map(r => r.label)).toEqual(['a/deep/hit.txt', 'top.txt'])
    expect(paths(buildSearchRows({ ...options, outline: true, collapsed: new Set(['/a']) }))).toEqual(['/a', '/top.txt'])
  })
  it('drops items inside selected folders', () => { expect(topmost([dir('/a'), file('/a/b/c'), file('/ab')]).map(i => i.path)).toEqual(['/a', '/ab']) })
  it('finds versions: a part of the id while the column shows it, otherwise the whole id', () => {
    const current = { ...file('/a/index.html', 1), versionId: '4_z27c88_d20260601_m093000' }
    const old = { ...file('/a/index.html', 1, { previousVersion: true }), versionId: '4_z27c88_d20250101_m120000' }
    const find = (filter: string, versions: boolean) => buildRows({ directory: '/a', listings: new Map([['/a', { items: [current, old, file('/a/20260601.log')], loading: false }]]), sort: { column: 'name', ascending: true }, outline: false, expanded: new Set(), showHidden: true, filter, versions }).map(r => r.item.versionId ?? r.item.name)
    expect(find('20260601', true)).toEqual(['20260601.log', current.versionId])
    // Nobody could see why the other file is in the list.
    expect(find('20260601', false)).toEqual(['20260601.log'])
    expect(find(' 4_Z27C88_d20250101_m120000 ', false)).toEqual([old.versionId])
    expect(find('*m12*', true)).toEqual([old.versionId])
    expect(find('html', false)).toHaveLength(2)
  })
  it('survives a server that lists a folder inside itself', () => {
    const listings = new Map([['/a', { items: [dir('/a'), dir('/a/b'), file('/a/x')], loading: false }], ['/a/b', { items: [dir('/a'), file('/a/b/y')], loading: false }]])
    const rows = buildRows({ directory: '/a', listings, sort: { column: 'name', ascending: true }, outline: true, expanded: new Set(['/a', '/a/b']), showHidden: false })
    expect(rows.map(r => r.item.path)).toContain('/a/b/y')
    expect(rows.length).toBeLessThan(10)
  })
  it('handles 100 000 files quickly', () => {
    const items = Array.from({ length: 100_000 }, (_, i) => file(`/file-${(i * 7919) % 100_000}`))
    const start = performance.now()
    const options = { ...base, listings: new Map([['/', { items, loading: false }]]) }
    expect(buildRows(options)).toHaveLength(100_000)
    const cached = performance.now()
    buildRows({ ...options, filter: '999' })
    expect(cached - start).toBeLessThan(5000)
    expect(performance.now() - cached).toBeLessThan(500)
  }, 20_000)
})

describe('history', () => {
  it('goes back and forward and drops the forward part on a new visit', () => {
    let h = [dir('/a'), dir('/b'), dir('/b'), dir('/c')].reduce(visit, emptyHistory)
    expect(h.entries.map(e => e.path)).toEqual(['/a', '/b', '/c'])
    expect(backEntries(h).map(e => e.path)).toEqual(['/b', '/a'])
    h = step(h, -2)!.history
    expect(forwardEntries(h).map(e => e.path)).toEqual(['/b', '/c'])
    expect(canGo(h, -1)).toBe(false)
    expect(step(h, -1)).toBeUndefined()
    expect(visit(h, dir('/d')).entries.map(e => e.path)).toEqual(['/a', '/d'])
  })
})

describe('names', () => {
  it('rejects names no server accepts', () => {
    for (const bad of ['', '  ', 'a/b', '.', '..']) expect(nameProblem(bad)).toBeTruthy()
    for (const good of ['a', '.htaccess', 'a..b', '\u4e91']) expect(nameProblem(good)).toBeUndefined()
  })
  it('formats the name of a duplicate', () => {
    const modified = new Date(2026, 0, 2, 3, 4, 5).getTime()
    expect(duplicateName(file('/a/report.final.txt', 1, { modified }), '{0} ({1}){2}')).toBe('report.final (2026-01-02 03.04.05).txt')
    expect(duplicateName(dir('/a/v1.2', { modified }), '{0} ({1}){2}')).toBe('v1.2 (2026-01-02 03.04.05)')
    expect(duplicateName(file('/x.txt'), 'copy{2}', n => n === 'copy.txt')).toBe('copy 2.txt')
  })
  it('handles local paths of all platforms', () => {
    expect(localBasename('C:\\Users\\a\\x.txt', 'win32')).toBe('x.txt')
    expect(localBasename('C:/Users/a/x.txt', 'win32')).toBe('x.txt')
    expect(localBasename('/home/a/dir/', 'linux')).toBe('dir')
    // The backslash is an ordinary character there. Cut off, the file would replace another one.
    expect(localBasename('/home/a/x\\index.html', 'linux')).toBe('x\\index.html')
    expect(localJoin('C:\\', 'a:b?.txt', 'win32')).toBe('C:\\a_b_.txt')
    expect(localJoin('/tmp', 'a:b', 'linux')).toBe('/tmp/a:b')
    expect(localName('CON.txt', 'win32')).toBe('_CON.txt')
    expect(localName('name. ', 'win32')).toBe('name__')
  })
  it('resolves typed paths', () => {
    expect(resolvePath('../x/', '/a/b')).toBe('/a/x')
    expect(resolvePath('~/web', '/a', '/home/me')).toBe('/home/me/web')
    expect(resolvePath('/abs//y', '/a')).toBe('/abs/y')
  })
})

describe('accelerators', () => {
  const press = (key: string, mods: Partial<KeyInput> = {}): KeyInput => ({ key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods })
  const on = (e: KeyInput, options = {}) => commandForKey(e, { editing: false, mac: false, ...options })
  it('finds commands', () => {
    expect(on(press('n', { ctrlKey: true }))).toBe('file.newBrowser')
    expect(on(press('N', { ctrlKey: true, shiftKey: true }))).toBe('file.newFolder')
    expect(on(press('F2'))).toBe('file.rename')
    expect(on(press('Enter', { altKey: true }))).toBe('file.info')
    expect(on(press('ArrowUp', { ctrlKey: true }))).toBe('go.up')
    expect(on(press(',', { ctrlKey: true }))).toBe('edit.preferences')
    expect(on(press('q'))).toBeUndefined()
  })
  it('disconnects with Ctrl+Y outside of text fields', () => {
    expect(on(press('y', { ctrlKey: true }))).toBe('go.disconnect')
    expect(on(press('z', { ctrlKey: true }))).toBeUndefined()
  })
  it('leaves editing keys to text fields', () => {
    for (const e of [press('c', { ctrlKey: true }), press('Delete'), press('ArrowLeft', { ctrlKey: true }), press('y', { ctrlKey: true }), press('z', { ctrlKey: true })]) expect(on(e, { editing: true })).toBeUndefined()
    expect(on(press('r', { ctrlKey: true }), { editing: true })).toBe('go.refresh')
  })
  it('uses the physical key on other alphabets', () => { expect(on(press('\u043a', { ctrlKey: true, code: 'KeyR' }))).toBe('go.refresh') })
  it('knows the Mac keys', () => {
    expect(commandForKey(press('i', { metaKey: true }), { editing: false, mac: true })).toBe('file.info')
    expect(shortcutText(command('file.info'), true)).toBe('Cmd+I')
    expect(shortcutText(command('file.info'), false)).toBe('Alt+Enter')
  })
  it('has no two commands on one key except undo/redo', () => {
    for (const mac of [false, true]) {
      const keys = COMMANDS.filter(c => !['edit.undo', 'edit.redo'].includes(c.id)).flatMap(c => { const k = mac ? c.macKey ?? c.key : c.key; return k ? [JSON.stringify(parseAccelerator(k, mac))] : [] })
      expect(new Set(keys).size).toBe(keys.length)
    }
  })
})

describe('command state', () => {
  const ctx = (c: Partial<CommandContext> = {}): CommandContext => ({
    connectionId: 1, vaults: true, pane: 'files', connected: true, busy: false, workdir: dir('/home'), target: dir('/home'), descriptor: sftp, capabilities: sampleCapabilities, selection: [], bookmarks: [], bookmarkOpen: false,
    canBack: false, canForward: false, view: 'outline', showHidden: false, logOpen: false, toolbarVisible: true, editing: false, helpUrl: '', issuesUrl: '', ...c,
  })
  it('evaluates every menu command without a connection', () => {
    const idle = ctx({ connected: false, workdir: undefined, target: undefined, descriptor: undefined, capabilities: undefined, pane: 'bookmarks' })
    const on = MENUS.flatMap(m => m.items).filter(id => id !== '-' && isEnabled(id, idle))
    expect(on).toContain('file.openConnection')
    expect(on).toContain('bookmark.new')
    expect(on.filter(id => id.startsWith('file.')).sort()).toEqual(['file.close', 'file.newBrowser', 'file.newDownload', 'file.openConnection'])
    expect(on.some(id => id.startsWith('go.') && id !== 'go.quickConnect')).toBe(false)
  })
  it('follows the selection', () => {
    const [f, d] = [file('/home/a.txt'), dir('/home/d')]
    expect(isEnabled('file.edit', ctx({ selection: [f] }))).toBe(true)
    expect(isEnabled('file.edit', ctx({ selection: [f, d] }))).toBe(false)
    expect(isEnabled('file.rename', ctx({ selection: [f, f] }))).toBe(false)
    // Info shows the current folder when nothing is selected.
    expect(isEnabled('file.info', ctx())).toBe(true)
    expect(isEnabled('file.info', ctx({ connected: false }))).toBe(false)
    expect(isEnabled('file.info', ctx({ pane: 'bookmarks' }))).toBe(false)
    expect(isEnabled('go.inside', ctx({ selection: [d] }))).toBe(true)
    expect(isEnabled('go.inside', ctx({ selection: [f] }))).toBe(false)
    expect(isEnabled('file.expandArchive', ctx({ selection: [file('/home/x.tar.gz')] }))).toBe(true)
    expect(isEnabled('file.expandArchive', ctx({ selection: [f] }))).toBe(false)
  })
  it('follows the capabilities', () => {
    const readOnly = { ...sampleCapabilities, write: false, move: false, delete: false, mkdir: false }
    const c = ctx({ capabilities: readOnly, selection: [file('/home/a')] })
    for (const id of ['file.upload', 'file.rename', 'file.delete', 'file.newFolder', 'edit.cut', 'edit.paste']) expect(isEnabled(id, c), id).toBe(false)
    expect(isEnabled('edit.copy', c)).toBe(true)
  })
  it('does not offer files where only volumes exist', () => {
    const c = ctx({ descriptor: s3, workdir: dir('/'), target: dir('/') })
    expect(isEnabled('file.upload', c)).toBe(false)
    expect(isEnabled('file.newFolder', c)).toBe(true)
    expect(isEnabled('file.upload', { ...c, target: makeItem('/bucket', 'volume') })).toBe(true)
  })
  it('reverts old versions only', () => {
    expect(isEnabled('file.revert', ctx({ selection: [file('/a')] }))).toBe(false)
    expect(isEnabled('file.revert', ctx({ selection: [file('/a', 1, { previousVersion: true })] }))).toBe(true)
  })
  it('unlocks and locks vaults', () => {
    const vault = (state: string) => ({ selection: [dir('/home/v', { custom: { vault: state } })] })
    const both = (c: Partial<CommandContext>) => ['file.unlockVault', 'file.lockVault'].map(id => isEnabled(id, ctx(c)))
    expect(both(vault('locked'))).toEqual([true, false])
    expect(both(vault('unlocked'))).toEqual([false, true])
    expect(both({ selection: [dir('/home/v')] })).toEqual([false, false])
    expect(both({})).toEqual([false, false])
    // Without a selection the vault around the current folder.
    expect(both({ vault: dir('/home') })).toEqual([false, true])
    expect(both({ vault: dir('/home'), pane: 'bookmarks' })).toEqual([false, false])
    expect(both({ lockedVault: dir('/home') })).toEqual([true, false])
    expect(isEnabled('file.newVault', ctx())).toBe(true)
    expect(isEnabled('file.newVault', ctx({ vaults: false }))).toBe(false)
  })
  it('offers a text encoding only where it has an effect', () => {
    expect(isEnabled('view.encoding', ctx())).toBe(true)
    expect(isEnabled('view.encoding', ctx({ descriptor: s3 }))).toBe(false)
  })
  it('leaves editing commands on while a text field has the focus', () => { expect(isEnabled('edit.undo', ctx({ connected: false, editing: true }))).toBe(true) })
  it('hides links that do not exist', () => {
    expect(isVisible('help.report', ctx(), 'win32')).toBe(false)
    expect(isVisible('help.help', ctx({ helpUrl: 'https://example.net' }), 'win32')).toBe(true)
  })
})

describe('toolbar', () => {
  it('reads the default and drops unknown or repeated entries', () => {
    expect(parseToolbar(DEFAULTS['browser.toolbar']!)).toHaveLength(9)
    expect(parseToolbar('go.up,bogus,go.up,separator,separator')).toEqual(['go.up', 'separator', 'separator'])
  })
  it('inserts, moves and lists what is left', () => {
    expect(insert(['go.up'], 'go.refresh', 0)).toEqual(['go.refresh', 'go.up'])
    expect(insert(['go.up'], 'go.up', 0)).toEqual(['go.up'])
    expect(move(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
    expect(move(['a', 'b'], 0, 2)).toEqual(['a', 'b'])
    expect(available(['go.up'])).not.toContain('go.up')
    expect(available(['separator'])).toContain('separator')
  })
})

describe('drag and drop', () => {
  const board = () => { const data = new Map<string, string>(); return { get types() { return [...data.keys()] }, setData: (k: string, v: string) => { data.set(k, v) }, getData: (k: string) => data.get(k) ?? '' } }
  const target = (directory = dir('/home/d')) => ({ host: sftpHost, directory, descriptor: sftp, capabilities: sampleCapabilities })
  const types = [ITEMS_TYPE, serverType(sftpHost)]
  const payload = { browserId: 'a', host: sftpHost, items: [file('/home/x')] }
  it('round trips the payload and accepts only lower-case type names', () => {
    const b = board()
    writePayload(b, payload)
    expect(readPayload(b)).toEqual(payload)
    // Browsers convert type names to lower case.
    for (const type of b.types) expect(type).toBe(type.toLowerCase())
    expect(readPayload(board())).toBeUndefined()
  })
  it('uploads local files where the server can store them', () => {
    expect(dropKind({ types: ['Files'], copy: false }, target())).toBe('upload')
    expect(dropKind({ types: ['Files'], copy: false }, { ...target(dir('/')), descriptor: s3 })).toBeUndefined()
    expect(dropKind({ types: ['text/plain'], copy: false }, target())).toBeUndefined()
  })
  it('moves, copies and duplicates on one server', () => {
    expect(dropKind({ types, payload, copy: false }, target())).toBe('move')
    expect(dropKind({ types, payload, copy: true }, target())).toBe('copy')
    expect(dropKind({ types, payload, copy: true }, target(dir('/home')))).toBe('duplicate')
    expect(dropKind({ types, payload, copy: false }, target(dir('/home')))).toBeUndefined()
    expect(dropKind({ types, payload, copy: true }, { ...target(), capabilities: { ...sampleCapabilities, copy: false } })).toBe('transfer')
  })
  it('never drops a folder into itself', () => {
    const folder = { ...payload, items: [dir('/home/d')] }
    expect(dropKind({ types, payload: folder, copy: false }, target())).toBeUndefined()
    expect(dropKind({ types, payload: folder, copy: true }, target(dir('/home/d/e')))).toBeUndefined()
  })
  it('transfers between servers', () => { expect(dropKind({ types: [ITEMS_TYPE, serverType(ftpHost)], copy: false }, target())).toBe('transfer') })
  it('finds the folder below the pointer', () => {
    // The session knows the ids of the folders it has seen.
    const folder = (path: string) => ({ ...dir(path), fileId: 'id ' + path })
    expect(dropDirectory(undefined, dir('/w'), folder).path).toBe('/w')
    expect(dropDirectory(dir('/w/a'), dir('/w'), folder).path).toBe('/w/a')
    expect(dropDirectory(file('/w/a/f'), dir('/w'), folder)).toMatchObject({ path: '/w/a', fileId: 'id /w/a' })
    expect(dropDirectory(makeItem('/w/l', 'symlink', {}, { linkTargetType: 'directory' }), dir('/w'), folder)).toEqual({ path: '/w/l', type: 'directory' })
  })
  it('shares the clipboard between the windows of this run', async () => {
    const name = `clipboard-${process.pid}`
    const open = () => createClipboard(new BroadcastChannel(name))
    const [a, b] = [open(), open()]
    const seen = vi.fn()
    b.subscribe(seen)
    a.write({ ...payload, cut: true })
    expect(a.read()).toEqual({ ...payload, cut: true })
    await vi.waitFor(() => expect(b.read()).toEqual({ ...payload, cut: true }))
    expect(seen).toHaveBeenCalledOnce()
    expect(b.read()).toBe(b.read())
    // A window that is opened later knows it too, but its own copy is newer than the answers of the others.
    const c = open()
    await vi.waitFor(() => expect(c.read()?.cut).toBe(true))
    const d = open()
    d.write({ ...payload, browserId: 'd' })
    await settle(50)
    expect([a, b, c, d].map(x => x.read()?.browserId)).toEqual(['d', 'd', 'd', 'd'])
    b.write(undefined)
    await vi.waitFor(() => expect(a.read()).toBeUndefined())
    // More than fits into the local storage of a page.
    const many = Array.from({ length: 100_000 }, (_, i) => file(`/home/webmaster/public_html/downloads/file-${i}.txt`))
    a.write({ ...payload, items: many })
    await vi.waitFor(() => expect(c.read()?.items).toHaveLength(100_000), 5000)
    for (const x of [a, b, c, d]) x.close()
  })
})

describe('bookmarks', () => {
  it('filters by nickname, server and label', () => {
    expect(filterHosts(sampleHosts, 'mirror')).toEqual([ftpHost])
    expect(filterHosts(sampleHosts, 'WORK')).toEqual([s3Host])
    expect(filterHosts(sampleHosts, '*.example.net')).toEqual([sftpHost])
    expect(filterHosts(sampleHosts, ' ')).toHaveLength(sampleHosts.length)
  })
  it('writes addresses', () => {
    expect(hostAddress(sftpHost, sampleProtocols)).toBe('sftp://webmaster@www.example.net/home/webmaster/public_html')
    expect(hostAddress({ ...ftpHost, port: 2121 }, [ftp])).toBe('ftp://ftp.example.org:2121')
  })
  it('reorders one or several entries', () => {
    const order = ['a', 'b', 'c', 'd']
    expect(reorder(order, ['d'], 'a')).toEqual(['d', 'a', 'b', 'c'])
    expect(reorder(order, ['a', 'c'], undefined)).toEqual(['b', 'd', 'a', 'c'])
    expect(reorder(order, ['b', 'c'], 'c')).toEqual(order)
  })
  it('completes quick connect input, prefixes first', () => {
    const values = completions(sampleHosts, 'ftp', sampleProtocols).map(c => c.host)
    expect(values[0]).toBe(ftpHost)
    expect(values).toContain(sftpHost)
    expect(completions(sampleHosts, 'nothing like this', sampleProtocols)).toEqual([])
  })
  it('groups by label', () => { expect(groupByLabel(sampleHosts)).toMatchObject({ labels: [{ label: 'Work', hosts: [s3Host] }] }) })
  it('falls back to medium icons', () => { expect(bookmarkSize('?')).toBe(32) })
  it('copies a connection without its history', () => {
    const copy = bookmarkOf({ ...sftpHost, workdir: '/x', lastAccessed: 1 }, '/web')
    expect(copy).toMatchObject({ hostname: sftpHost.hostname, defaultPath: '/web' })
    expect(copy.uuid).not.toBe(sftpHost.uuid)
    expect(copy).not.toHaveProperty('workdir')
  })
  it('accepts dropped addresses', () => { expect(droppedUrls('# comment\r\nftp://a/b\nplain text\nsftp://u@h')).toEqual(['ftp://a/b', 'sftp://u@h']) })
})

describe('files', () => {
  it('marks folders by access', () => {
    expect(iconOf(dir('/a', { mode: 0o755 })).badge).toBeUndefined()
    expect(iconOf(dir('/a', { mode: 0o000 })).badge).toBe('no-access')
    expect(iconOf(dir('/a', { mode: 0o555 })).badge).toBe('readonly')
    expect(iconOf(dir('/a', { mode: 0o333 })).badge).toBe('dropbox')
    expect(iconOf(dir('/a', { readable: false })).badge).toBe('dropbox')
    expect(iconOf(dir('/a')).badge).toBeUndefined()
    expect(iconOf(dir('/a', { custom: { vault: 'locked' } })).badge).toBe('vault')
    expect(iconOf(file('/a', 1, { previousVersion: true })).badge).toBe('version')
  })
  it('never addresses the version of a current file', () => {
    expect(targetRef({ ...file('/a'), versionId: '1' })).toEqual({ path: '/a', type: 'file' })
    expect(targetRef({ ...file('/a', 1, { previousVersion: true }), versionId: '1' }).versionId).toBe('1')
  })
  it('finds URL kinds common to all files', () => {
    const url = (kind: UrlEntry['kind'], n: number): UrlEntry => ({ kind, url: `${kind}${n}`, label: kind })
    expect(commonUrls([[url('web', 1), url('signed', 1)], [url('web', 2)]])).toEqual([{ kind: 'web', label: 'web', urls: ['web1', 'web2'] }])
    expect(commonUrls([])).toEqual([])
  })
  it('shows characters that would disguise a name', () => {
    // Without the replacement this one reads `photoexe.jpg`.
    const spoofed = 'photo\u202egpj.exe'
    expect(displayName(file('/' + spoofed))).toBe('photo\ufffdgpj.exe')
    expect(displayName({ ...file('/x'), attributes: { displayName: 'a\r\nb\u200b\u2066c\u0085' } })).toBe('a\ufffd\ufffdb\ufffd\ufffdc\ufffd')
    expect(nameList([{ name: 'a\n\u2022 other.txt' }]).split('\n')).toHaveLength(1)
    expect(listingHtml('t', [{ key: 'k', item: file('/' + spoofed), level: 0, expandable: false, expanded: false, loading: false }], ['name'])).not.toContain('\u202e')
    // Letters of all scripts, joined emoji and accents stay.
    for (const name of ['\u4e91.txt', '\u05e9\u05dc\u05d5\u05dd.pdf', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}.png', 'e\u0301.txt', '  two  spaces ']) expect(displayName(file('/' + name))).toBe(name)
  })
  it('shortens long lists', () => { expect(nameList(Array.from({ length: 12 }, (_, i) => ({ name: `n${i}` }))).split('\n')).toHaveLength(11) })
  it('escapes the printed listing', () => {
    const html = listingHtml('<h>', [{ key: 'k', item: file('/a<b>&.txt', 2048), level: 1, expandable: false, expanded: false, loading: false }], ['name', 'size'])
    expect(html).toContain('a&lt;b&gt;&amp;.txt')
    expect(html).toContain('2.0 KB')
    expect(html).not.toContain('<h>')
  })
})

describe('log', () => {
  it('batches lines and keeps the newest', async () => {
    const log = createLogBuffer(3, 5)
    const seen = vi.fn()
    log.subscribe(seen)
    for (let i = 0; i < 9; i++) log.add('request', `line ${i}`)
    await settle(30)
    expect(seen).toHaveBeenCalledOnce()
    expect(log.lines().map(l => l.text)).toEqual(['line 6', 'line 7', 'line 8'])
    log.clear()
    expect(log.lines()).toEqual([])
  })
})

describe('window list', () => {
  it('finds, activates and forgets other windows', async () => {
    const name = `test-${process.pid}`
    const focus = vi.fn()
    const a = createWindowList('a', focus, new BroadcastChannel(name))
    a.setTitle('First')
    const b = createWindowList('b', () => {}, new BroadcastChannel(name))
    await vi.waitFor(() => expect(b.store.get().windows).toContainEqual({ id: 'a', title: 'First' }))
    b.setTitle('Second')
    await vi.waitFor(() => expect(a.store.get().windows).toContainEqual({ id: 'b', title: 'Second' }))
    b.activate('a')
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce())
    b.close()
    await vi.waitFor(() => expect(a.store.get().windows.map(w => w.id)).toEqual(['a']))
    a.close()
  })
})
