import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Host, HostCollection } from '../../../src/core/contracts/index.ts'
import { createBookmarks, createHistory } from '../../../src/core/bookmarks/index.ts'
import { createAppPaths } from '../../../src/core/preferences/index.ts'
import { buildPlist, parsePlist } from '../../../src/core/plist/index.ts'
import type { PlistDict } from '../../../src/core/plist/index.ts'

let dir: string
let open: HostCollection[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'uduck-bookmarks-')) })
// Not synchronous: the watchers release the folder in the event loop.
afterEach(async () => { for (const c of open) c.close(); open = []; await rm(dir, { recursive: true, force: true, maxRetries: 10 }) })
const paths = () => createAppPaths({ support: dir })
const load = async (create: typeof createBookmarks = createBookmarks, options = {}) => { const c = create(paths(), options); open.push(c); await c.load(); return c }
const host = (nickname: string, more: Partial<Host> = {}): Host => ({ uuid: '', protocol: 'ftp', hostname: `${nickname}.example.net`, port: 21, nickname, ...more })
const names = (c: HostCollection) => c.list().map(h => h.nickname)
const folder = () => join(dir, 'Bookmarks')
const put = (name: string, dict: PlistDict) => writeFileSync(join(folder(), name), buildPlist({ Protocol: 'ftp', Port: '21', Hostname: 'h', ...dict }))

describe('bookmarks', () => {
  it('stores one file per bookmark and keeps the order', async () => {
    const a = await load()
    const changed = vi.fn()
    a.onChange(changed)
    const saved = []
    for (const name of ['c', 'a', 'b']) saved.push(await a.save(host(name)))
    expect(changed).toHaveBeenCalledTimes(3)
    expect(names(a)).toEqual(['c', 'a', 'b'])
    expect(readdirSync(folder()).sort()).toEqual([...saved.map(h => `${h.uuid}.duck`), 'order.json'].sort())
    await a.reorder([saved[2]!.uuid, 'unknown', saved[0]!.uuid])
    expect(names(a)).toEqual(['b', 'c', 'a'])
    expect(names(await load())).toEqual(['b', 'c', 'a'])
    await a.save({ ...saved[0]!, nickname: 'renamed' })
    expect(names(a)).toEqual(['b', 'renamed', 'a'])
    await a.remove([saved[2]!.uuid])
    expect(names(await load())).toEqual(['renamed', 'a'])
    expect(a.get(saved[2]!.uuid)).toBeUndefined()
    expect(a.get(saved[1]!.uuid)).toEqual({ ...host('a'), uuid: saved[1]!.uuid })
  })
  it('hands out copies', async () => {
    const c = await load()
    const saved = await c.save(host('a', { custom: { x: '1' } }))
    saved.custom!.x = '2'
    c.list()[0]!.nickname = 'changed'
    expect(c.list()).toEqual([{ ...host('a', { custom: { x: '1' } }), uuid: saved.uuid }])
  })
  it('skips broken files, reports them and leaves them alone', async () => {
    mkdirSync(folder())
    put('good.duck', { Nickname: 'good' })
    writeFileSync(join(folder(), 'broken.duck'), '<plist><dict>')
    writeFileSync(join(folder(), 'order.json'), '{')
    writeFileSync(join(folder(), 'readme.txt'), 'x')
    mkdirSync(join(folder(), 'folder.duck'))
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const c = await load(createBookmarks, { log })
    expect(names(c)).toEqual(['good'])
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(existsSync(join(folder(), 'broken.duck'))).toBe(true)
  })
  it('never overwrites a damaged file or one of another bookmark', async () => {
    mkdirSync(folder())
    const DAMAGED = '<plist><dict><key>Nickname</key><string>precious'
    writeFileSync(join(folder(), 'u1.duck'), DAMAGED)
    put('u2.duck', { UUID: 'u3', Nickname: 'three' })
    const damaged = vi.fn()
    const c = await load(createBookmarks, { onDamaged: damaged })
    await c.save(host('one', { uuid: 'u1' }))
    await c.save(host('two', { uuid: 'u2' }))
    const outside = join(dir, 'x.duck')
    writeFileSync(outside, buildPlist({ Protocol: 'ftp', Hostname: 'h', UUID: 'u4', Nickname: 'four' }))
    writeFileSync(join(folder(), 'u4.duck'), DAMAGED)
    await c.importFiles([outside])
    await c.save({ ...c.get('u1')!, nickname: 'one again' })
    expect([readFileSync(join(folder(), 'u1.duck'), 'utf8'), readFileSync(join(folder(), 'u4.duck'), 'utf8')]).toEqual([DAMAGED, DAMAGED])
    expect(names(await load()).sort()).toEqual(['four', 'one again', 'three', 'two'])
    await vi.waitFor(() => expect(damaged.mock.calls.flat().sort()).toEqual([join(folder(), 'u1.duck'), join(folder(), 'u4.duck')]), 8000)
  })
  it('reports an old damaged file at once', async () => {
    mkdirSync(folder())
    writeFileSync(join(folder(), 'old.duck'), 'x')
    utimesSync(join(folder(), 'old.duck'), new Date(0), new Date(0))
    const onDamaged = vi.fn()
    const c = await load(createBookmarks, { onDamaged })
    expect(onDamaged.mock.calls).toEqual([[join(folder(), 'old.duck')]])
    await c.save(host('a'))
    expect(onDamaged).toHaveBeenCalledTimes(1)
  })
  it('gives other programs time to finish a file', async () => {
    const onDamaged = vi.fn()
    const c = await load(createBookmarks, { onDamaged })
    const complete = buildPlist({ Protocol: 'ftp', Port: '21', Hostname: 'h', UUID: 'slow', Nickname: 'slow' })
    writeFileSync(join(folder(), 'slow.duck'), complete.slice(0, 100))
    await new Promise(r => setTimeout(r, 400))
    expect(names(c)).toEqual([])
    writeFileSync(join(folder(), 'slow.duck'), complete)
    await vi.waitFor(() => expect(names(c)).toEqual(['slow']), 5000)
    await new Promise(r => setTimeout(r, 1500))
    expect(onDamaged).not.toHaveBeenCalled()
  })
  it('does not overwrite a file that was damaged in the meantime', async () => {
    const c = await load()
    const { uuid } = await c.save(host('a'))
    writeFileSync(join(folder(), `${uuid}.duck`), 'half')
    await c.save(host('b', { uuid }))
    expect(readFileSync(join(folder(), `${uuid}.duck`), 'utf8')).toBe('half')
    expect(names(c)).toEqual(['b'])
  })
  it('leaves the identifier with the original when a file is copied', async () => {
    mkdirSync(folder())
    put('one.duck', { UUID: 'same', Nickname: 'one' })
    const c = await load()
    copyFileSync(join(folder(), 'one.duck'), join(folder(), 'one copy.duck'))
    copyFileSync(join(folder(), 'one.duck'), join(folder(), 'Copy of one.duck'))
    await c.save({ ...c.get('same')!, nickname: 'edited' })
    const nickname = (file: string) => (parsePlist(readFileSync(join(folder(), file))) as PlistDict).Nickname
    expect(['one.duck', 'one copy.duck', 'Copy of one.duck'].map(nickname)).toEqual(['edited', 'one', 'one'])
    const all = (await load()).list().map(h => [h.uuid, h.nickname])
    expect(all).toHaveLength(3)
    // The copy keeps its identity in every process, also when the original is gone.
    expect(c.list().map(h => [h.uuid, h.nickname])).toEqual(all)
  })
  it('works with the current state of the folder', async () => {
    const c = await load()
    const a = await c.save(host('a'))
    const file = join(folder(), `${a.uuid}.duck`)
    // Another program renames the file, adds a key, and puts another bookmark in its place. No event has arrived yet.
    writeFileSync(join(folder(), 'renamed.duck'), buildPlist({ ...parsePlist(readFileSync(file)) as PlistDict, Volume: 'v' }))
    unlinkSync(file)
    put(basename(file), { UUID: 'other', Nickname: 'other' })
    await c.save({ ...a, nickname: 'a2' })
    expect(parsePlist(readFileSync(join(folder(), 'renamed.duck')))).toMatchObject({ Nickname: 'a2', Volume: 'v' })
    await c.remove([a.uuid])
    expect(names(c)).toEqual(['other'])
    expect(readdirSync(folder()).sort()).toEqual([basename(file), 'order.json'].sort())
  })
  it('keeps the order when files cannot be read', async () => {
    const c = await load()
    for (const name of ['c', 'b', 'a']) await c.save(host(name, { uuid: name }))
    const [good, order] = [readFileSync(join(folder(), 'b.duck')), readFileSync(join(folder(), 'order.json'))]
    writeFileSync(join(folder(), 'b.duck'), 'damaged')
    writeFileSync(join(folder(), 'order.json'), order.subarray(0, 10))
    await c.save(host('d', { uuid: 'd' }))
    await vi.waitFor(() => expect(names(c)).toEqual(['c', 'a', 'd']), 5000)
    await c.remove(['d'])
    writeFileSync(join(folder(), 'b.duck'), good)
    expect(names(await load())).toEqual(['c', 'b', 'a'])
  })
  it.runIf(process.platform === 'win32')('keeps a bookmark whose file is in use', async () => {
    const c = await load()
    for (const name of ['a', 'b']) await c.save(host(name, { uuid: name }))
    const next = join(dir, 'next')
    writeFileSync(next, buildPlist({ Protocol: 'ftp', Port: '21', Hostname: 'h', UUID: 'a', Nickname: 'changed' }))
    // Another program writes the file and does not close it yet.
    const script = `$b = [IO.File]::ReadAllBytes('${next}'); $f = [IO.File]::Open('${join(folder(), 'a.duck')}', 'Create', 'Write', 'None'); $f.Write($b, 0, $b.Length); $f.Flush(); 'locked'; Start-Sleep 20`
    const child = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      await new Promise(done => child.stdout.once('data', done))
      await c.save(host('c', { uuid: 'c' }))
      expect(names(c)).toEqual(['a', 'b', 'c'])
      await expect(c.save(host('a', { uuid: 'a', comment: 'x' }))).rejects.toMatchObject({ code: 'local-io' })
    } finally { child.kill() }
    // Read again without any further event.
    await vi.waitFor(() => expect(names(c)).toEqual(['changed', 'b', 'c']), 8000)
  }, 30_000)
  it('reports write-protected files', async () => {
    const c = await load()
    const a = await c.save(host('a'))
    const file = join(folder(), `${a.uuid}.duck`)
    chmodSync(file, 0o444)
    await expect(c.save({ ...a, nickname: 'b' })).rejects.toMatchObject({ code: 'local-access-denied' })
    expect(names(c)).toEqual(['a'])
    chmodSync(file, 0o666)
  })
  it('watches a folder that was replaced', async () => {
    const c = await load()
    await c.save(host('a'))
    rmSync(folder(), { recursive: true, maxRetries: 5 })
    await new Promise(r => setTimeout(r, 300))
    await c.save(host('b'))
    await new Promise(r => setTimeout(r, 300))
    put('new.duck', { UUID: 'n', Nickname: 'new' })
    await vi.waitFor(() => expect(names(c)).toContain('new'), 5000)
  })
  it('gives files without or with a duplicate identifier a stable one of their own', async () => {
    mkdirSync(folder())
    put('none.duck', { Nickname: 'none' })
    put('one.duck', { Nickname: 'one', UUID: 'same' })
    copyFileSync(join(folder(), 'one.duck'), join(folder(), 'one copy.duck'))
    const first = (await load()).list()
    expect(new Set(first.map(h => h.uuid)).size).toBe(3)
    const c = await load()
    expect(c.list()).toEqual(first)
    const none = first.find(h => h.nickname === 'none')!
    await c.save({ ...none, nickname: 'saved' })
    expect(readdirSync(folder()).filter(n => n.endsWith('.duck'))).toHaveLength(3)
    expect(parsePlist(readFileSync(join(folder(), 'none.duck')))).toMatchObject({ Nickname: 'saved', UUID: none.uuid })
  })
  it('preserves unknown keys when a bookmark is edited', async () => {
    mkdirSync(folder())
    put('x.duck', { UUID: 'x', Nickname: 'x', Volume: '/Volumes/x' })
    const c = await load()
    await c.save({ ...c.get('x')!, nickname: 'y' })
    expect(parsePlist(readFileSync(join(folder(), 'x.duck')))).toMatchObject({ Nickname: 'y', Volume: '/Volumes/x' })
  })
  it('does not let an identifier escape from the folder', async () => {
    const c = await load()
    const saved = await c.save(host('evil', { uuid: '../../evil' }))
    expect(saved.uuid).toBe('../../evil')
    expect(readdirSync(folder())).toHaveLength(2)
    expect(names(await load())).toEqual(['evil'])
    await c.remove(['../../evil'])
    expect(c.list()).toEqual([])
  })
  it('notices changes by other programs', async () => {
    const c = await load()
    const changed = vi.fn()
    c.onChange(changed)
    put('new.duck', { UUID: 'n', Nickname: 'new' })
    await vi.waitFor(() => expect(names(c)).toEqual(['new']), 5000)
    put('new.duck', { UUID: 'n', Nickname: 'edited' })
    await vi.waitFor(() => expect(names(c)).toEqual(['edited']), 5000)
    unlinkSync(join(folder(), 'new.duck'))
    await vi.waitFor(() => expect(names(c)).toEqual([]), 5000)
    expect(changed).toHaveBeenCalledTimes(3)
    const other = await load()
    await other.save(host('other'))
    await vi.waitFor(() => expect(names(c)).toEqual(['other']), 5000)
  })
  it('does not report its own changes twice', async () => {
    const c = await load()
    const changed = vi.fn()
    c.onChange(changed)
    await c.save(host('a'))
    await new Promise(r => setTimeout(r, 500))
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('imports and exports files', async () => {
    const c = await load()
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'a.duck'), buildPlist({ Protocol: 'ftp', Hostname: 'a', Port: '21', Nickname: 'a/b: c?', UUID: 'fixed', Volume: 'v' }))
    writeFileSync(join(outside, 'broken.duck'), 'x')
    const [first] = await c.importFiles([join(outside, 'a.duck')])
    expect(first!.uuid).toBe('fixed')
    const [second] = await c.importFiles([join(outside, 'a.duck')])
    expect(second!.uuid).not.toBe('fixed')
    await expect(c.importFiles([join(outside, 'a.duck'), join(outside, 'broken.duck')])).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(c.list()).toHaveLength(2)
    const huge = join(outside, 'huge.duck')
    writeFileSync(huge, Buffer.alloc(17 * 1024 * 1024, 32))
    await expect(c.importFiles([huge])).rejects.toMatchObject({ code: 'invalid-argument', message: 'huge.duck is too large' })
    unlinkSync(huge)
    const written = await c.exportFiles([first!.uuid, second!.uuid], outside)
    expect(written.map(p => basename(p))).toEqual(['a-b- c-.duck', 'a-b- c- (2).duck'])
    // Windows reserves these names with every extension.
    const device = await c.save(host('aux.old'))
    expect((await c.exportFiles([device.uuid], outside)).map(p => basename(p))).toEqual(['Bookmark aux.old.duck'])
    expect(parsePlist(readFileSync(written[0]!))).toMatchObject({ Nickname: 'a/b: c?', UUID: 'fixed', Volume: 'v' })
    await expect(c.exportFiles(['gone'], outside)).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it('keeps what two processes save at the same time', async () => {
    const [a, b] = [await load(), await load()]
    await Promise.all(Array.from({ length: 10 }, (_, i) => [a.save(host(`a${i}`)), b.save(host(`b${i}`))]).flat())
    expect(names(await load())).toHaveLength(20)
  })
  it('survives concurrent changes', async () => {
    const c = await load()
    const saved = await Promise.all(Array.from({ length: 20 }, (_, i) => c.save(host(`n${i}`))))
    await Promise.all([c.remove(saved.slice(0, 5).map(h => h.uuid)), c.save({ ...saved[10]!, nickname: 'x' }), c.reorder(saved.map(h => h.uuid).reverse())])
    expect(names(c)).toEqual(names(await load()))
    expect(names(c)).toHaveLength(15)
    expect(names(c)[0]).toBe('n19')
  })
})

describe('history', () => {
  it('keeps the newest servers once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const h = await load(createHistory, { limit: 3 })
      let time = 1000
      const visit = (name: string, more: Partial<Host> = {}) => { vi.setSystemTime(time += 1000); return h.save(host(name, more)) }
      await visit('a')
      await visit('b')
      await visit('a', { hostname: 'A.example.net' })
      expect(names(h)).toEqual(['a', 'b'])
      expect(h.list()[0]!.lastAccessed).toBe(4000)
      await visit('b', { username: 'me' })
      await visit('c')
      expect(names(h)).toEqual(['c', 'b', 'a'])
      expect(readdirSync(join(dir, 'History'))).toHaveLength(3)
      expect(names(await load(createHistory, { limit: 3 }))).toEqual(['c', 'b', 'a'])
    } finally { vi.useRealTimers() }
  })
  it('can be cleared', async () => {
    const h = await load(createHistory)
    await h.save(host('a'))
    await h.remove(h.list().map(x => x.uuid))
    expect(h.list()).toEqual([])
  })
})
