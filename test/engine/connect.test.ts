import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BackendError } from '../../src/core/errors.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness } from './support.ts'

let h: Harness
beforeEach(async () => { h = await startEngine() })
afterEach(() => h.dispose())

describe('opening a connection', () => {
  it('reports the state, opens the home folder and remembers the server', async () => {
    h.server().put('/readme.txt', 'x')
    const bookmark = await h.bookmarks.save(testHost({ nickname: 'Server' }))
    const w = h.window()
    const state = await w.call('browser.connect', w.id, bookmark)
    expect(state).toMatchObject({ id: w.id, home: folder('/'), workdir: folder('/'), secure: true, host: { hostname: 'one' }, descriptor: { id: 'memory' } })
    expect(state.capabilities).toMatchObject({ write: true, move: true, copy: true, trash: false, versions: false, serverSearch: false, permissions: true, owner: false, archive: [] })
    expect(w.of('browser.state')).toEqual([state])
    expect(await w.call('browser.state', w.id)).toEqual(state)
    expect((await w.call('browser.list', w.id, state.workdir)).map(i => i.name)).toEqual(['readme.txt'])
    expect((await w.call('bookmarks.list', 'history')).map(b => b.nickname)).toEqual(['Server'])
    expect(h.bookmarks.get(bookmark.uuid)!.lastAccessed).toBeGreaterThan(Date.now() - 5000)
    expect(h.notifications).toEqual([{ title: 'Connection opened', body: 'Server' }])
    await until(() => expect(w.of('browser.message').at(-1)).toEqual({ browser: w.id, message: '', busy: false }))
    expect(w.of('browser.message')[0]).toEqual({ browser: w.id, message: 'Opening Memory connection to one', busy: true })
    expect(w.of('log')).toEqual([{ browser: w.id, kind: 'request', line: 'HELLO one' }])
  })

  it.each([
    ['/www/site', '/www/site', undefined, undefined],
    ['~/www', '/www', undefined, undefined],
    ['/www/index.html', '/www', '/www/index.html', undefined],
    ['/missing', '/', undefined, 'not-found'],
  ])('resolves the path %s', async (defaultPath, workdir, select, problem) => {
    h.server().put('/www/index.html', 'x'); h.server().dir('/www/site')
    const w = await h.connect({ defaultPath })
    expect((await w.call('browser.state', w.id))!.workdir).toEqual(folder(workdir))
    expect(w.of('browser.reload').map(r => r.select)).toEqual(select ? [[select]] : [])
    expect(w.of('browser.error').map(e => e.error.code)).toEqual(problem ? [problem] : [])
  })

  it('prefers the folder of a restored window to that of the bookmark', async () => {
    h.server().dir('/a'); h.server().dir('/b')
    expect((await (await h.connect({ defaultPath: '/a', workdir: '/b' }, 'w1')).call('browser.state', 'w1'))!.workdir.path).toBe('/b')
    expect((await (await h.connect({ defaultPath: '/a', workdir: '/gone' }, 'w2')).call('browser.state', 'w2'))!.workdir.path).toBe('/a')
  })

  it('accepts a folder that may be listed but not inspected', async () => {
    h.server().put('/private/a.txt'); h.server().before = op => { if (op === 'stat') throw new BackendError('access-denied') }
    const w = await h.connect({ defaultPath: '/private' })
    expect((await w.call('browser.list', w.id, folder('/private'))).map(i => i.name)).toEqual(['a.txt'])
  })

  it('rejects when the server cannot be reached', async () => {
    h.server().before = op => { if (op === 'connect') throw new BackendError('access-denied', 'Go away') }
    const w = h.window()
    await expect(w.call('browser.connect', w.id, testHost())).rejects.toMatchObject({ code: 'access-denied', message: 'Go away' })
    expect(await w.call('browser.state', w.id)).toBeUndefined()
    await expect(w.call('browser.list', w.id, folder('/'))).rejects.toMatchObject({ code: 'connection-lost' })
    expect(w.of('browser.closed')).toEqual([])
    expect(h.notifications.map(n => n.title)).toEqual(['Connection failed'])
    expect(h.history.list()).toEqual([])
  })

  it('can be cancelled, also by closing the window', async () => {
    h.server().before = async op => { if (op === 'connect') await new Promise(r => setTimeout(r, 300)) }
    const w = h.window()
    const connecting = expect(w.call('browser.connect', w.id, testHost())).rejects.toMatchObject({ code: 'canceled' })
    await new Promise(r => setTimeout(r, 30))
    await w.call('browser.stop', w.id)
    await connecting
    const other = h.window()
    void other.call('browser.connect', other.id, testHost()).catch(() => undefined)
    await new Promise(r => setTimeout(r, 30))
    other.close()
    await until(() => expect(h.server().sessions).toBe(0))
    expect(h.notifications).toEqual([])
  })

  it('tells whether this connection is encrypted', async () => {
    h.server().encrypted = false
    const w = await h.connect()
    expect((await w.call('browser.state', w.id))!.secure).toBe(false)
  })

  it('replaces the connection of the window', async () => {
    const w = await h.connect()
    h.server('two').put('/second')
    await w.call('browser.connect', w.id, testHost({ hostname: 'two' }))
    expect((await w.call('browser.list', w.id, folder('/'))).map(i => i.name)).toEqual(['second'])
    expect([h.server().sessions, h.server('two').sessions]).toEqual([0, 1])
  })
})

describe('passwords', () => {
  const login = (password: string, save = false) => () => ({ username: 'alice', password, save })
  beforeEach(() => { h.server().password = 'secret' })

  it('uses those of the connection dialog first and leaves the store untouched without save', async () => {
    h.credentials.passwords.set('one alice', { password: 'old' })
    const w = await h.connect({}, undefined, { username: 'alice', password: 'secret', save: false })
    expect(h.server().logins.map(l => l.password)).toEqual(['secret'])
    expect(w.prompts).toEqual([])
    expect(h.credentials.passwords.get('one alice')).toEqual({ password: 'old' })
  })

  it('asks after a wrong password and saves the accepted one on request', async () => {
    const w = h.window()
    w.answer(login('also wrong'), login('secret', true))
    await w.call('browser.connect', w.id, testHost(), { username: 'alice', password: 'wrong', save: true })
    expect(h.server().logins.map(l => l.password)).toEqual(['wrong', 'also wrong', 'secret'])
    expect(w.prompts).toMatchObject([{ kind: 'login', browserId: w.id, prompt: { reason: 'Wrong password' } }, { kind: 'login' }])
    expect(h.credentials.passwords.get('one alice')?.password).toBe('secret')
  })

  it('does not ask again for further connections, nor after a reconnect', async () => {
    h.server().put('/a.txt', 'content')
    h.server().concurrent = false
    const w = await h.connect({ transferMode: 'multiple' }, undefined, { username: 'alice', password: 'secret', save: false })
    const t = await w.call('transfers.add', { kind: 'download', host: testHost({ transferMode: 'multiple' }), roots: [{ remote: file('/a.txt') }], exists: 'overwrite' })
    await until(() => expect(w.of('transfer.changed').findLast(s => s.id === t.id)?.state).toBe('complete'))
    h.server().created[0]!.drop()
    expect(await w.call('browser.list', w.id, folder('/'), { refresh: true })).toHaveLength(1)
    expect(h.server().logins.length).toBeGreaterThanOrEqual(3)
    expect(new Set(h.server().logins.map(l => l.password))).toEqual(new Set(['secret']))
    expect(w.prompts).toEqual([])
    expect(h.credentials.passwords.size).toBe(0)
  })

  it('never shows them in history, bookmarks, workspace, activities, events or logs', async () => {
    const { readdir, readFile } = await import('node:fs/promises')
    const w = await h.connect({}, undefined, { username: 'alice', password: 'secret', save: false })
    await w.call('browser.list', w.id, folder('/'))
    await h.stop()
    const names = (await readdir(h.support, { recursive: true, withFileTypes: true })).filter(e => e.isFile())
    expect(names.length).toBeGreaterThan(2)
    for (const n of names) expect(await readFile(`${n.parentPath}/${n.name}`, 'utf8')).not.toContain('secret')
    expect(JSON.stringify([w.events, h.lines, h.history.list()])).not.toContain('secret')
  })

  it('keeps the user name that was entered for a bookmark without one', async () => {
    const { username: _, ...anonymous } = testHost()
    const bookmark = await h.bookmarks.save(anonymous)
    const w = h.window()
    w.answer(login('secret'))
    await w.call('browser.connect', w.id, bookmark)
    await until(() => expect(h.bookmarks.get(bookmark.uuid)?.username).toBe('alice'))
  })

  it('keeps what a login has found out in the bookmark', async () => {
    h.server().password = undefined
    h.server().adapt = (f, s) => ({ ...f, home: async () => { s.host.custom = { ...s.host.custom, role: 'admin' }; return folder('/') } })
    const bookmark = await h.bookmarks.save(testHost({ custom: { own: '1' } }))
    const w = h.window()
    await w.call('browser.connect', w.id, bookmark)
    expect(h.bookmarks.get(bookmark.uuid)!.custom).toEqual({ own: '1', role: 'admin' })
    await h.connect()
    expect(h.bookmarks.list()).toHaveLength(1)
  })

  it('ends the connection when the user refuses to log in again', async () => {
    const w = await h.connect({}, undefined, { username: 'alice', password: 'secret' })
    h.server().password = 'changed'
    h.server().created[0]!.drop()
    w.answer(() => null)
    await expect(w.call('browser.list', w.id, folder('/'), { refresh: true })).rejects.toMatchObject({ code: 'login-canceled' })
    await until(() => expect(w.of('browser.closed')).toMatchObject([{ browser: w.id, error: { code: 'login-canceled' } }]))
    expect(await w.call('browser.state', w.id)).toBeUndefined()
  })

  it('withdraws the question when the user stops the connection', async () => {
    const w = h.window()
    const connecting = expect(w.call('browser.connect', w.id, testHost())).rejects.toMatchObject({ code: 'canceled' })
    await until(() => expect(w.prompts).toHaveLength(1))
    await w.call('browser.stop', w.id)
    await connecting
    expect(w.of('prompt.closed')).toEqual([{ id: w.prompts[0]!.id }])
  })

  it('withdraws the question when the window closes', async () => {
    const w = h.window(), main = h.window('main', 'main')
    void w.call('browser.connect', w.id, testHost()).catch(() => undefined)
    await until(() => expect(w.prompts).toHaveLength(1))
    expect(await main.call('prompt.pending', w.id)).toHaveLength(1)
    w.close()
    await until(async () => expect(await main.call('prompt.pending', w.id)).toEqual([]))
    await until(async () => expect(await main.call('activities.list')).toEqual([]))
  })
})

describe('a lost connection', () => {
  it('is opened again by the next operation', async () => {
    h.server().put('/a.txt')
    const w = await h.connect()
    h.server().created[0]!.drop()
    expect(await w.call('browser.list', w.id, folder('/'))).toHaveLength(1)
    expect(h.server().created).toHaveLength(2)
    expect(w.of('browser.closed')).toEqual([])
  })

  it('leaves the window alone while the server is down', async () => {
    const w = await h.connect()
    h.server().created[0]!.drop()
    h.server().before = op => { if (op === 'connect') throw new BackendError('connection-refused') }
    await expect(w.call('browser.list', w.id, folder('/'))).rejects.toMatchObject({ code: 'connection-refused' })
    expect(w.of('browser.closed')).toEqual([])
    h.server().before = undefined
    expect(await w.call('browser.list', w.id, folder('/'))).toEqual([])
  })
})

describe('closing', () => {
  it('disconnects and cancels what is running', async () => {
    h.server().put('/a.txt')
    const w = await h.connect()
    h.server().before = async op => { if (op === 'list') await new Promise(r => setTimeout(r, 200)) }
    const listing = expect(w.call('browser.list', w.id, folder('/'))).rejects.toMatchObject({ code: 'canceled' })
    await new Promise(r => setTimeout(r, 20))
    await w.call('browser.disconnect', w.id)
    await listing
    expect(w.of('browser.closed')).toEqual([{ browser: w.id }])
    expect(h.server().sessions).toBe(0)
  })

  it('survives a page that reloads', async () => {
    const w = await h.connect()
    w.close()
    await new Promise(r => setTimeout(r, 30))
    const again = h.window(w.id)
    await new Promise(r => setTimeout(r, 200))
    expect((await again.call('browser.state', w.id))?.id).toBe(w.id)
    again.close()
    await until(() => expect(h.server().sessions).toBe(0))
  })

  it('keeps the connection when the new page connects before the old one is gone', async () => {
    const w = await h.connect()
    const again = h.window(w.id)
    w.close()
    await new Promise(r => setTimeout(r, 200))
    expect((await again.call('browser.state', w.id))?.id).toBe(w.id)
  })
})

describe('browsing', () => {
  it('caches listings until something changes', async () => {
    const s = h.server()
    s.put('/d/a.txt')
    const w = await h.connect()
    let listings = 0
    s.before = op => { if (op === 'list') listings++ }
    await Promise.all([w.call('browser.list', w.id, folder('/d')), w.call('browser.list', w.id, folder('/d'))])
    await w.call('browser.list', w.id, folder('/d'))
    expect(listings).toBe(1)
    await w.call('browser.list', w.id, folder('/d'), { refresh: true })
    expect(listings).toBe(2)
    await w.call('files.touch', w.id, folder('/d'), 'b.txt')
    expect((await w.call('browser.list', w.id, folder('/d'))).map(i => i.name)).toEqual(['a.txt', 'b.txt'])
  })

  it('streams folders that take long', async () => {
    const s = h.server()
    for (let i = 0; i < 350; i++) s.put(`/big/${i}`)
    s.adapt = f => ({ ...f, async *list(d, o) { for await (const chunk of f.list(d, o)) { yield chunk; await new Promise(r => setTimeout(r, 100)) } } })
    const w = await h.connect()
    const all = await w.call('browser.list', w.id, folder('/big'))
    expect(all).toHaveLength(350)
    const chunks = w.of('list.chunk')
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.every(c => c.directory === '/big' && c.browser === w.id)).toBe(true)
    const names = chunks.flatMap(c => c.items.map(i => i.name))
    expect(new Set(names).size).toBe(names.length)
    s.adapt = f => f
    const before = chunks.length
    await w.call('browser.list', w.id, folder('/big'), { refresh: true })
    expect(w.of('list.chunk')).toHaveLength(before)
  })

  it('resolves typed paths', async () => {
    h.server().put('/www/a.txt')
    const w = await h.connect({ defaultPath: '/www' })
    for (const path of ['/www/a.txt', 'a.txt', '~/www/a.txt', '/www/x/../a.txt']) expect((await w.call('browser.resolve', w.id, path)).path).toBe('/www/a.txt')
    await expect(w.call('browser.resolve', w.id, '/nothing')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('searches below a folder with wildcards', async () => {
    const s = h.server()
    s.put('/a/One.txt'); s.put('/a/b/one.html'); s.put('/a/b/two.txt'); s.put('/c/one.txt'); s.dir('/a/one-folder')
    const w = await h.connect()
    const names = async (q: string) => (await w.call('browser.search', w.id, folder('/a'), q)).map(i => i.path).sort()
    expect(await names('one')).toEqual(['/a/One.txt', '/a/b/one.html', '/a/one-folder'])
    expect(await names('*.txt')).toEqual(['/a/One.txt', '/a/b/two.txt'])
    expect(await names('t?o.*')).toEqual(['/a/b/two.txt'])
    expect(w.of('search.chunk').filter(c => c.query === 'one').flatMap(c => c.items)).toHaveLength(3)
  })

  it('uses the index of the server', async () => {
    const queries: string[] = []
    h.server().put('/found.txt')
    h.server().adapt = f => ({ ...f, async *search(_d, q) { queries.push(q); yield [await f.stat({ path: '/found.txt', type: 'file' })] } })
    const w = await h.connect()
    expect((await w.call('browser.search', w.id, folder('/'), 'found')).map(i => i.name)).toEqual(['found.txt'])
    expect(queries).toEqual(['found'])
  })

  it('changes the encoding with a new connection', async () => {
    const w = await h.connect()
    await w.call('browser.setEncoding', w.id, 'ISO-8859-1')
    await w.call('browser.list', w.id, folder('/'))
    expect(h.server().hosts.map(x => x.encoding)).toEqual([undefined, 'ISO-8859-1'])
    expect(w.of('browser.state').at(-1)!.host.encoding).toBe('ISO-8859-1')
  })

  it('sends commands and reads the quota', async () => {
    h.server().adapt = f => ({ ...f, command: async (c, out, o) => { out(`${c} in ${o?.cwd?.path}`) }, quota: async () => ({ used: 1, available: 2 }) })
    const w = await h.connect()
    await w.call('browser.command', w.id, 'ls', folder('/tmp'))
    expect(w.of('command.output')).toEqual([{ browser: w.id, line: 'ls in /tmp' }])
    expect(await w.call('browser.quota', w.id)).toEqual({ used: 1, available: 2 })
  })

  it('never repeats a command', async () => {
    let sent = 0
    h.server().adapt = f => ({ ...f, command: async () => { sent++; throw new BackendError('connection-lost') } })
    const w = await h.connect()
    await expect(w.call('browser.command', w.id, 'reboot', folder('/'))).rejects.toMatchObject({ code: 'connection-lost' })
    expect(sent).toBe(1)
  })

  it('shows and cancels activities', async () => {
    h.server().put('/slow/a.txt')
    const w = await h.connect(), other = h.window('activity', 'activity')
    h.server().before = async op => { if (op === 'list') await new Promise(r => setTimeout(r, 300)) }
    const listing = expect(w.call('browser.list', w.id, folder('/slow'))).rejects.toMatchObject({ code: 'canceled' })
    const [activity] = await until(async () => { const a = await other.call('activities.list'); expect(a[0]?.state).toBe('running'); return a })
    expect(activity).toMatchObject({ browserId: w.id, title: 'Listing directory slow' })
    await other.call('activities.cancel', activity!.id)
    await listing
    await until(() => expect(other.of('activity.removed').map(a => a.id)).toContain(activity!.id))
  })

  it('offers only reading for read-only bookmarks', async () => {
    h.server().put('/a.txt', 'x')
    const w = await h.connect({ readOnly: true })
    expect((await w.call('browser.state', w.id))!.capabilities).toMatchObject({ write: false, delete: false, move: false, copy: false, touch: false })
    await expect(w.call('files.delete', w.id, [file('/a.txt')])).rejects.toMatchObject({ code: 'unsupported' })
    expect(h.server().text('/a.txt')).toBe('x')
  })
})
