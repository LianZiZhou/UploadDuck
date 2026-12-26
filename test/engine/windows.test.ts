import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BookmarkImporter } from '../../src/core/contracts/index.ts'
import { writeDuckFile } from '../../src/core/bookmarks/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { Workspace } from '../../src/engine/workspace.ts'
import { DEFAULTS } from '../../src/shared/defaults.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness } from './support.ts'

let h: Harness
afterEach(() => h.dispose())

describe('events and prompts', () => {
  beforeEach(async () => { h = await startEngine() })

  it('sends events of a browser only to the windows concerned with it', async () => {
    h.server().put('/a.txt')
    const a = await h.connect(), b = await h.connect({ hostname: 'two' }), info = h.window('info', 'info')
    await info.call('info.read', a.id, [file('/a.txt')], 'general')
    await a.call('files.delete', a.id, [file('/a.txt')])
    expect(info.of('browser.reload')).toHaveLength(1)
    expect(b.events.filter(e => 'browser' in (e.payload as object) && (e.payload as { browser: string }).browser === a.id)).toEqual([])
  })

  it('takes the first answer', async () => {
    h.server().password = 'secret'
    const w = h.window('w'), twin = h.window('w')
    const connecting = w.call('browser.connect', 'w', testHost())
    await until(() => expect(twin.prompts).toHaveLength(1))
    const { id } = twin.prompts[0]!
    await twin.call('prompt.respond', id, { username: 'alice', password: 'secret' })
    await w.call('prompt.respond', id, null)
    await connecting
    expect(w.of('prompt.closed')).toEqual([{ id }])
  })

  it('shows a question of a browser in no other window', async () => {
    h.server().password = 'secret'
    const main = h.window('main', 'main'), other = await h.connect({ hostname: 'two' }), w = h.window()
    w.answer(() => ({ username: 'alice', password: 'secret' }))
    await w.call('browser.connect', w.id, testHost())
    expect([main.prompts, other.prompts, w.prompts.length]).toEqual([[], [], 1])
  })
})

describe('bookmarks, preferences and discovery', () => {
  it('sorts, reorders, exports and removes bookmarks', async () => {
    h = await startEngine()
    const w = h.window()
    for (const [nickname, hostname] of [['Zoo', 'a.net'], ['ape 10', 'c.net'], ['Ape 2', 'b.net']]) await w.call('bookmarks.save', testHost({ nickname: nickname!, hostname: hostname! }))
    const names = async () => (await w.call('bookmarks.list', 'bookmarks')).map(b => b.nickname)
    await w.call('bookmarks.sort', 'nickname')
    expect(await names()).toEqual(['Ape 2', 'ape 10', 'Zoo'])
    await w.call('bookmarks.sort', 'hostname')
    expect(await names()).toEqual(['Zoo', 'Ape 2', 'ape 10'])
    expect(w.of('bookmarks.changed').length).toBeGreaterThan(3)
    const all = await w.call('bookmarks.list', 'bookmarks')
    const [path] = await w.call('bookmarks.exportFiles', [all[0]!.uuid], '')
    expect(path).toMatch(/Zoo\.duck$/)
    expect(await w.call('host.parse', pathToFileURL(path!).href)).toMatchObject({ nickname: 'Zoo', hostname: 'a.net' })
    expect(await names()).toHaveLength(3)
    await w.call('bookmarks.remove', 'bookmarks', [all[0]!.uuid])
    expect(await names()).toEqual(['Ape 2', 'ape 10'])
    await expect(w.call('bookmarks.remove', 'bonjour', [])).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('sets and removes passwords', async () => {
    h = await startEngine()
    const w = h.window()
    const { uuid } = await w.call('bookmarks.save', testHost())
    await w.call('bookmarks.setPassword', uuid, 'p')
    expect(h.credentials.passwords.get('one alice')?.password).toBe('p')
    expect(await w.call('bookmarks.hasPassword', uuid)).toBe(true)
    await w.call('bookmarks.setPassword', uuid, undefined)
    expect(h.credentials.passwords.size).toBe(0)
    expect(await w.call('bookmarks.hasPassword', uuid)).toBe(false)
    expect(await w.call('bookmarks.hasPassword', 'unknown')).toBe(false)
  })

  it('removes the password with the last bookmark for a login', async () => {
    h = await startEngine()
    const w = h.window()
    const a = await w.call('bookmarks.save', testHost()), b = await w.call('bookmarks.save', testHost({ defaultPath: '/x' })), other = await w.call('bookmarks.save', testHost({ hostname: 'two' }))
    for (const x of [a, other]) await w.call('bookmarks.setPassword', x.uuid, 'p')
    await w.call('bookmarks.remove', 'bookmarks', [a.uuid])
    expect([...h.credentials.passwords.keys()]).toEqual(['one alice', 'two alice'])
    await w.call('bookmarks.remove', 'bookmarks', [b.uuid])
    expect([...h.credentials.passwords.keys()]).toEqual(['two alice'])
  })

  it('imports from other applications without overwriting anything', async () => {
    const host = testHost({ nickname: 'Site' })
    const importer: BookmarkImporter = { id: 'x', name: 'X', locate: async () => '/x', profiles: async () => ['/broken', '/good'], read: async (_, onSkipped) => { onSkipped?.({ name: 'Old', reason: 'Unknown protocol' }); return [{ host, password: 'p' }] } }
    h = await startEngine({ importers: [importer, { id: 'y', name: 'Y', locate: async () => undefined, read: async () => [] }] })
    const w = h.window()
    expect(await w.call('bookmarks.importers')).toEqual([{ id: 'x', name: 'X', path: '/x', found: true }, { id: 'y', name: 'Y', found: false }])
    const result = await w.call('bookmarks.importFrom', 'x')
    expect(result.added.map(b => b.nickname)).toEqual(['Site'])
    expect(result.skipped).toEqual([{ name: 'Old', reason: 'Unknown protocol' }])
    expect(h.installed).toEqual(['/good'])
    expect(h.credentials.passwords.get('one alice')?.password).toBe('p')
    await w.call('bookmarks.save', { ...host, nickname: 'Edited' })
    expect((await w.call('bookmarks.importFrom', 'x')).added).toEqual([])
    expect(h.bookmarks.list().map(b => b.nickname)).toEqual(['Edited'])
  })

  it('publishes preferences', async () => {
    h = await startEngine()
    const a = h.window(), b = h.window()
    await a.call('prefs.set', 'browser.showHidden', 'true')
    expect(await b.call('prefs.all')).toMatchObject({ ...DEFAULTS, 'connection.retry.delay': '0', 'ssh.knownhosts': expect.any(String), 'browser.showHidden': 'true' })
    expect(b.of('prefs.changed')).toContainEqual({ key: 'browser.showHidden', value: 'true' })
  })

  it('announces servers in the network, but not too many', async () => {
    h = await startEngine({ prefs: { 'rendezvous.notification.limit': '2' } })
    const w = h.window()
    for (const nickname of ['A', 'B', 'C']) h.discovery.found(testHost({ nickname }))
    expect((await w.call('bookmarks.list', 'bonjour')).map(b => b.nickname)).toEqual(['A', 'B', 'C'])
    expect(w.of('bookmarks.changed')).toEqual(Array(3).fill({ source: 'bonjour' }))
    expect(h.notifications).toEqual([{ title: 'Bonjour', body: 'A' }, { title: 'Bonjour', body: 'B' }])
  })

  it('parses, creates and checks hosts', async () => {
    h = await startEngine({ prefs: { 'connection.login.name': 'me' } })
    const w = h.window()
    expect(await w.call('host.parse', 'memory://bob@example.net/x')).toMatchObject({ protocol: 'memory', hostname: 'example.net', username: 'bob', defaultPath: '/x' })
    expect(await w.call('host.create', 'memory')).toMatchObject({ protocol: 'memory', port: 1, username: 'me' })
    expect(await w.call('host.url', testHost(), '/a b')).toBe('memory://alice@one/a%20b')
    expect(await w.call('host.reachable', testHost({ hostname: '' }))).toEqual({ reachable: false, reason: 'The server name is missing' })
    const { createServer } = await import('node:net')
    const server = createServer(c => c.destroy()).listen(0, '127.0.0.1')
    await new Promise(r => server.once('listening', r))
    const { port } = server.address() as { port: number }
    expect(await w.call('host.reachable', testHost({ hostname: '127.0.0.1', port }))).toEqual({ reachable: true })
    await new Promise(r => server.close(r))
    expect(await w.call('host.reachable', testHost({ hostname: '127.0.0.1', port }))).toMatchObject({ reachable: false })
  })
})

describe('the workspace', () => {
  it('restores the windows of the last run once', async () => {
    h = await startEngine()
    h.server().dir('/a/b')
    const w = await h.connect({ nickname: 'First' }), second = await h.connect({ nickname: 'Second', hostname: 'two' }), third = await h.connect({ hostname: 'three' })
    await w.call('browser.setWorkdir', w.id, folder('/a/b'))
    await third.call('browser.disconnect', third.id)
    second.close()
    await h.stop()
    const { support } = h
    h = await startEngine({ support })
    const again = h.window()
    expect((await again.call('workspace.restore')).map(x => [x.nickname, x.workdir])).toEqual([['First', '/a/b'], ['Second', '/']])
    expect(await again.call('workspace.restore')).toEqual([])
  })

  it('is empty when switched off', async () => {
    h = await startEngine({ prefs: { 'browser.serialize': 'false' } })
    await h.connect()
    await h.stop()
    expect((await readdir(h.paths.sessions).catch(() => [])).filter(n => n.endsWith('.duck'))).toEqual([])
  })

  it('keeps files that it could not read, and restores them when they are readable again', async () => {
    h = await startEngine()
    await h.connect({ nickname: 'Open' })
    await h.stop()
    const { sessions } = h.paths, { support } = h
    const files = async () => (await readdir(sessions)).filter(n => n.endsWith('.duck')).sort()
    await writeFile(join(sessions, 'damaged.duck'), 'garbage')
    // Reading a folder fails like reading a file that a virus scanner has locked: it says nothing about the content.
    await mkdir(join(sessions, 'locked.duck'))

    h = await startEngine({ support })
    expect((await h.window().call('workspace.restore')).map(x => x.nickname)).toEqual(['Open'])
    await h.connect({ nickname: 'Second' })
    await h.stop()
    expect(await files()).toEqual([expect.stringMatching(/^001-/), 'damaged.duck', 'locked.duck'])

    await rm(join(sessions, 'locked.duck'), { recursive: true })
    await writeDuckFile(join(sessions, 'locked.duck'), testHost({ nickname: 'Locked' }))
    h = await startEngine({ support })
    expect((await h.window().call('workspace.restore')).map(x => x.nickname)).toEqual(['Second', 'Locked'])
    await h.window().call('workspace.save', [])
    expect(await files()).toEqual(['damaged.duck'])
  })

  it('keeps the last saved windows when saving fails', async () => {
    h = await startEngine()
    const workspace = new Workspace(h.paths.sessions, () => true, { debug() {}, info() {}, warn() {}, error() {} })
    await workspace.save([testHost({ nickname: 'Saved' })])
    const before = await readdir(h.paths.sessions)
    const broken = new Proxy(testHost(), { get() { throw new Error('disk full') }, ownKeys() { throw new Error('disk full') } })
    await expect(workspace.save([testHost({ nickname: 'New' }), broken])).rejects.toThrow('disk full')
    expect(await readdir(h.paths.sessions)).toEqual(before)
  })
})

describe('external editors', () => {
  it('uploads saves and tells the windows', async () => {
    h = await startEngine()
    const s = h.server()
    s.put('/d/a.txt', 'one')
    const w = await h.connect()
    const [item] = await w.call('browser.list', w.id, folder('/d'))
    expect(await w.call('editor.list', 'a.txt')).toEqual([{ id: 'notepad', name: 'Notepad', path: '/bin/notepad' }])
    await w.call('editor.open', w.id, item!)
    await writeFile(h.opened[0]!.file, 'two')
    await until(() => expect(s.text('/d/a.txt')).toBe('two'))
    await until(() => expect(w.of('browser.reload').at(-1)).toEqual({ browser: w.id, directories: ['/d'] }))
    await until(() => expect(w.of('activity.changed').some(a => a.title === 'Uploading a.txt')).toBe(true))
  })

  it('uploads after the window was closed and while the application ends', async () => {
    h = await startEngine()
    const s = h.server()
    s.put('/d/a.txt', 'one')
    s.password = 'secret'
    const w = await h.connect({}, undefined, { username: 'alice', password: 'secret' })
    const [item] = await w.call('browser.list', w.id, folder('/d'))
    await w.call('editor.open', w.id, item!)
    w.close()
    await new Promise(r => setTimeout(r, 200))
    await writeFile(h.opened[0]!.file, 'two')
    await until(() => expect(s.text('/d/a.txt')).toBe('two'))
    await writeFile(h.opened[0]!.file, 'three')
    await h.stop()
    expect(s.text('/d/a.txt')).toBe('three')
    expect(s.sessions).toBe(0)
    expect(await readdir(join(h.paths.temp, 'edit'))).toEqual([])
  })

  it('asks when the file changed on the server and reports failures', async () => {
    h = await startEngine()
    const s = h.server()
    s.put('/d/a.txt', 'one')
    const w = await h.connect()
    const [item] = await w.call('browser.list', w.id, folder('/d'))
    await w.call('editor.open', w.id, item!)
    s.put('/d/a.txt', 'elsewhere')
    w.answer(() => ({ ok: true }))
    await writeFile(h.opened[0]!.file, 'mine')
    await until(() => expect(s.text('/d/a.txt')).toBe('mine'))
    expect(w.prompts).toMatchObject([{ kind: 'confirm', title: 'File has changed', browserId: w.id }])
    s.before = op => { if (op === 'write') throw new BackendError('quota-exceeded') }
    await writeFile(h.opened[0]!.file, 'mine too')
    await until(() => expect(w.of('browser.error').map(e => e.error.code)).toEqual(['quota-exceeded']))
    expect(h.notifications.at(-1)).toMatchObject({ title: 'Upload failed' })
    s.before = undefined
  })
})
