import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, SessionFeatures } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { dirname, isDescendant } from '../../src/core/util/paths.ts'
import { readAll } from '../../src/core/util/streams.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

/** Nothing may get lost, whatever a server does and whenever the connection breaks. */
let h: Harness, s: TestServer, w: Window
beforeEach(async () => { h = await startEngine(); s = h.server() })
afterEach(() => h.dispose())
const yes = () => ({ ok: true })

/** Replaces a folder by deleting it first, as several protocols do. */
function replacing(f: SessionFeatures): SessionFeatures {
  const clear = async (target: PathRef, overwrite?: boolean) => { if (overwrite && s.nodes.has(target.path)) for (const p of [...s.nodes.keys()]) if (p === target.path || isDescendant(p, target.path)) s.nodes.delete(p) }
  return { ...f, move: { ...f.move!, run: async (a, b, o) => { await clear(b, o?.overwrite); return f.move!.run(a, b, o) } }, copy: { ...f.copy!, run: async (a, b, o) => { await clear(b, o?.overwrite); return f.copy!.run(a, b, o) } } }
}
const stepwise = (f: SessionFeatures): SessionFeatures => ({ ...f, move: { ...f.move!, recursive: false }, copy: { ...f.copy!, recursive: false } })
const copying = ({ move: _, ...f }: SessionFeatures): SessionFeatures => f
const streaming = ({ move: _, copy: _c, ...f }: SessionFeatures): SessionFeatures => f
const ways = { 'in one call': replacing, 'file by file': stepwise, 'by copying': copying, 'through this computer': streaming }

describe.each(Object.entries(ways))('moving %s', (_name, adapt) => {
  beforeEach(() => { s.adapt = adapt })

  it.each(['files.move', 'files.copy'] as const)('refuses to replace a folder by something inside of it: %s', async method => {
    s.put('/c/a/a/one.txt', 'one'); s.put('/c/a/a/two.txt', 'two'); s.put('/c/a/one.txt', 'other')
    w = await h.connect()
    w.answer(yes)
    await expect(w.call(method, w.id, [folder('/c/a/a')], folder('/c'))).rejects.toMatchObject({ code: 'conflict' })
    expect(w.prompts).toEqual([])
    expect(['/c/a/a/one.txt', '/c/a/a/two.txt', '/c/a/one.txt'].map(p => s.text(p))).toEqual(['one', 'two', 'other'])
  })

  it('does not let items of the same name replace each other', async () => {
    s.put('/a/x.txt', 'first'); s.put('/b/x.txt', 'second'); s.dir('/c')
    w = await h.connect()
    await expect(w.call('files.move', w.id, [file('/a/x.txt'), file('/b/x.txt')], folder('/c'))).rejects.toMatchObject({ code: 'conflict' })
    expect([s.text('/a/x.txt'), s.text('/b/x.txt')]).toEqual(['first', 'second'])
  })

  it('takes selected items along with their selected folder', async () => {
    s.put('/a/x.txt', 'x'); s.dir('/c')
    w = await h.connect()
    await w.call('files.move', w.id, [folder('/a'), file('/a/x.txt')], folder('/c'))
    expect(s.paths()).toEqual(['/c', '/c/a', '/c/a/x.txt'])
  })
})

describe('files that appear while a folder is moved', () => {
  it.each([['file by file', stepwise], ['by copying', copying], ['through this computer', streaming]])('are kept: %s', async (_name, adapt) => {
    s.put('/a/x.txt', 'x'); s.put('/a/sub/y.txt', 'y'); s.dir('/c')
    // Copies folders one by one, so that there is a time in between.
    s.adapt = f => { const g = adapt(f); return g.copy ? { ...g, copy: { ...g.copy, recursive: false } } : g }
    w = await h.connect()
    let added = false
    s.before = (op, path) => {
      if (added || !['move', 'copy', 'read'].includes(op) || !path.startsWith('/a/')) return
      added = true
      s.put('/a/new.txt', 'just uploaded'); s.put('/a/sub/new.txt', 'just uploaded')
    }
    await w.call('files.move', w.id, [folder('/a')], folder('/c')).catch(() => undefined)
    const found = (name: string) => [`/a/${name}`, `/c/a/${name}`].map(p => s.text(p)).find(t => t !== undefined)
    expect(added).toBe(true)
    expect(['x.txt', 'sub/y.txt', 'new.txt', 'sub/new.txt'].map(found)).toEqual(['x', 'y', 'just uploaded', 'just uploaded'])
  })
})

describe('servers that ignore case without saying so', () => {
  /** FTP, SFTP or WebDAV on Windows or macOS. */
  const folding = (f: SessionFeatures): SessionFeatures => {
    const real = <T extends PathRef>(p: T): T => ({ ...p, path: [...s.nodes.keys()].find(x => x.toLowerCase() === p.path.toLowerCase()) ?? p.path })
    const run = async (a: PathRef, b: PathRef, o?: { overwrite?: boolean }) => {
      const from = real(a), existing = real(b)
      if (s.nodes.has(existing.path)) { if (!o?.overwrite && existing.path !== from.path) throw new BackendError('conflict'); if (o?.overwrite) for (const p of [...s.nodes.keys()]) if (p === existing.path || isDescendant(p, existing.path)) s.nodes.delete(p) }
      return f.move!.run(from, b)
    }
    return { ...f, stat: (p, o) => f.stat(real(p), o), list: (d, o) => f.list(real(d), o), delete: { ...f.delete!, run: (i, o) => f.delete!.run(i.map(real), o) }, move: { ...f.move!, run } }
  }
  it.each(['file', 'directory'] as const)('do not lose a %s whose name changes in case only', async type => {
    s.put('/d/readme/x.txt', 'x'); s.put('/d/a.txt', 'a')
    s.adapt = folding
    w = await h.connect()
    w.answer(yes)
    const [from, to] = type === 'file' ? ['/d/a.txt', 'A.txt'] : ['/d/readme', 'README']
    await w.call('files.rename', w.id, { path: from!, type }, to!)
    expect(w.prompts).toEqual([])
    expect(s.text(type === 'file' ? '/d/A.txt' : '/d/README/x.txt')).toBe(type === 'file' ? 'a' : 'x')
  })
  it('still asks when both names exist', async () => {
    s.put('/d/a.txt', 'new'); s.put('/d/A.txt', 'old')
    w = await h.connect()
    w.answer(() => ({ ok: false }))
    await expect(w.call('files.rename', w.id, file('/d/a.txt'), 'A.txt')).rejects.toMatchObject({ code: 'canceled' })
    expect(s.text('/d/A.txt')).toBe('old')
  })
})

describe('copies that come out short', () => {
  it.each([['parallel', true], ['one at a time', false]])('do not replace the original: %s', async (_name, concurrent) => {
    s.put('/a/x.txt', 'complete content'); s.dir('/c')
    s.concurrent = concurrent
    // The server stores less than it was sent and does not notice.
    s.adapt = ({ move: _, copy: _c, ...f }) => ({ ...f, write: async (target, source, o) => { const r = await f.write!(target, source, o); s.nodes.get(target.path)!.data = s.nodes.get(target.path)!.data.subarray(0, 5); return r } })
    w = await h.connect()
    await expect(w.call('files.move', w.id, [folder('/a')], folder('/c'))).rejects.toMatchObject({ code: 'interoperability' })
    expect(s.text('/a/x.txt')).toBe('complete content')
  })
  it('are removed when they break off, unless there was a file before', async () => {
    const { Readable } = await import('node:stream')
    s.put('/x.txt', 'complete content'); s.put('/c/old/x.txt', 'old')
    s.adapt = ({ move: _, copy: _c, ...f }) => ({
      ...f, read: async () => Readable.from((async function* () { yield Buffer.from('comp'); throw new BackendError('access-denied') })(), { objectMode: false }),
      // Stores what has arrived, like FTP does.
      write: async (t, source, o) => { s.put(t.path, ''); for await (const c of source) s.nodes.get(t.path)!.data = Buffer.concat([s.nodes.get(t.path)!.data, c as Buffer]); void o; return { ref: t, attributes: {} } },
    })
    w = await h.connect()
    await expect(w.call('files.copy', w.id, [file('/x.txt')], folder('/c'))).rejects.toMatchObject({ code: 'access-denied' })
    expect(s.nodes.has('/c/x.txt')).toBe(false)
    w.answer(yes)
    await expect(w.call('files.copy', w.id, [file('/x.txt')], folder('/c/old'))).rejects.toMatchObject({ code: 'access-denied' })
    expect(s.nodes.has('/c/old/x.txt')).toBe(true)
  })
  it('are not confirmed by a server that does not tell their size', async () => {
    s.put('/a/x.txt', 'content'); s.dir('/c')
    s.adapt = ({ move: _, copy: _c, ...f }) => ({ ...f, stat: async (r, o) => { const i = await f.stat(r, o); const { size: _s, ...attributes } = i.attributes; return { ...i, attributes } } })
    w = await h.connect()
    await expect(w.call('files.move', w.id, [folder('/a')], folder('/c'))).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining('original') })
    expect([s.text('/a/x.txt'), s.text('/c/a/x.txt')]).toEqual(['content', 'content'])
  })
  describe('and break off with the connection', () => {
    /** Stores a part of the file. `then` decides how the attempt ends. */
    const partly = (then: (path: string, attempt: number, signal?: AbortSignal) => Promise<'go on' | undefined>, more: (f: SessionFeatures) => Partial<SessionFeatures> = () => ({})) => {
      const attempts = new Map<string, number>()
      s.adapt = ({ move: _, copy: _c, ...f }) => ({ ...f, ...more(f), write: async (t, source, o) => {
        const n = (attempts.get(t.path) ?? 0) + 1, data = await readAll(source)
        attempts.set(t.path, n)
        s.put(t.path, data.subarray(0, 4))
        if (await then(t.path, n, o.signal) !== 'go on') throw new BackendError('connection-lost')
        s.put(t.path, data)
        return { ref: t, attributes: {} }
      } })
    }
    const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

    it('are not lost when the server carries out a deletion late', async () => {
      s.put('/a/x.txt', 'complete content'); s.dir('/c')
      let late: Promise<unknown> = Promise.resolve()
      partly(async (_path, n) => { if (n > 1) { await pause(5); return 'go on' } return undefined }, f => ({ delete: { ...f.delete!, run: async (items, o) => {
        if (!items[0]!.path.startsWith('/c/')) return f.delete!.run(items, o)
        late = pause(40).then(() => f.delete!.run(items)).catch(() => undefined)
        throw new BackendError('connection-lost')
      } } }))
      // The deletion of the original waits, so that the late one comes first.
      s.before = async (op, path) => { if (op === 'delete' && path.startsWith('/a')) await pause(80) }
      w = await h.connect()
      await w.call('files.move', w.id, [folder('/a')], folder('/c'))
      await late
      expect([s.text('/c/a/x.txt'), s.text('/a/x.txt')]).toEqual(['complete content', undefined])
    })
    it('are removed when the user cancels before the next attempt', async () => {
      await h.preferences.set('connection.retry.delay', '2')
      s.put('/a/x.txt', 'complete content'); s.dir('/c')
      partly(async () => undefined)
      w = await h.connect()
      const moving = w.call('files.move', w.id, [folder('/a')], folder('/c'))
      await until(() => expect(s.text('/c/a/x.txt')).toBe('comp'))
      await pause(50)
      await w.call('browser.stop', w.id)
      await expect(moving).rejects.toMatchObject({ code: 'canceled' })
      expect([s.nodes.has('/c/a/x.txt'), s.text('/a/x.txt')]).toEqual([false, 'complete content'])
    })
    it('are removed when another file fails before the next attempt, and before that is reported', async () => {
      await h.preferences.set('connection.retry.delay', '1')
      s.put('/a/x.txt', 'complete content'); s.put('/a/y.txt', 'complete content'); s.dir('/c')
      partly(async path => { if (path.endsWith('y.txt')) { await pause(60); throw new BackendError('access-denied') } return undefined })
      s.before = async (op, path) => { if (op === 'delete' && path.startsWith('/c')) await pause(50) }
      w = await h.connect()
      await expect(w.call('files.copy', w.id, [folder('/a')], folder('/c'))).rejects.toMatchObject({ code: 'access-denied' })
      expect(s.paths('/c/a/')).toEqual([])
    })
    it('are removed when the vault that the file comes from is locked', async () => {
      w = await h.connect()
      w.answer(yes)
      await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct' })
      s.put('/x.txt', 'readable content'); s.dir('/c')
      await w.call('files.move', w.id, [file('/x.txt')], folder('/v'))
      let stored = false
      partly(async (path, _n, signal) => { if (!path.startsWith('/c/')) return 'go on'; stored = true; await new Promise(r => signal!.addEventListener('abort', r, { once: true })); throw new BackendError('canceled') })
      const moving = w.call('files.move', w.id, [file('/v/x.txt')], folder('/c'))
      moving.catch(() => undefined)
      await until(() => expect(stored).toBe(true))
      await w.call('files.lockVault', w.id, folder('/v'))
      await expect(moving).rejects.toMatchObject({ code: 'vault-failure' })
      expect([...s.nodes.values()].some(n => n.data.includes('read'))).toBe(false)
    })
  })
  it('are noticed when the source ends early', async () => {
    s.put('/x.txt', 'complete content'); s.dir('/c')
    s.concurrent = false
    s.adapt = ({ move: _, copy: _c, ...f }) => ({ ...f, read: (r, o) => f.read(r, { ...o, length: 4 }) })
    w = await h.connect()
    await expect(w.call('files.copy', w.id, [file('/x.txt')], folder('/c'))).rejects.toBeInstanceOf(BackendError)
  })
})

describe('an answer that is lost', () => {
  /** Does the work and breaks the connection before the answer arrives. */
  const once = (operations: string[]) => {
    let left = 1
    const lose = <A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => { const r = await fn(...a); if (operations.includes(name) && left-- > 0) throw new BackendError('connection-lost'); return r }
    s.adapt = f => ({
      ...f, mkdir: lose('mkdir', f.mkdir!), symlink: lose('symlink', f.symlink!), move: { ...f.move!, run: lose('move', f.move!.run) }, copy: { ...f.copy!, run: lose('copy', f.copy!.run) },
      delete: { ...f.delete!, run: lose('delete', f.delete!.run) }, touch: lose('touch', async (t: PathRef) => { if (s.nodes.has(t.path)) throw new BackendError('conflict'); s.put(t.path); return f.stat(t) }),
    })
  }
  beforeEach(async () => { s.put('/d/a.txt', 'a'); s.put('/d/b.txt', 'b'); s.dir('/c'); w = await h.connect() })

  it('to a move is not reported as a missing file', async () => {
    once(['move'])
    expect(await w.call('files.move', w.id, [file('/d/a.txt'), file('/d/b.txt')], folder('/c'))).toHaveLength(2)
    expect(s.paths()).toEqual(['/c', '/c/a.txt', '/c/b.txt', '/d'])
  })
  it('to a copy is not reported as a conflict', async () => {
    once(['copy'])
    await w.call('files.copy', w.id, [file('/d/a.txt')], folder('/c'))
    expect([s.text('/c/a.txt'), s.text('/d/a.txt')]).toEqual(['a', 'a'])
  })
  it('to a deletion does not hide that another file of the same name is still there', async () => {
    const left = new Set(['1', '2'])
    let lost = false
    s.adapt = f => ({ ...f, delete: { recursive: true, run: async (items, o) => {
      for (const i of items) {
        if (!left.delete(i.fileId!)) throw new BackendError('not-found')
        o?.onDeleted?.(i)
        if (!lost) { lost = true; throw new BackendError('connection-lost') }
      }
    } } })
    await w.call('files.delete', w.id, [file('/d/a.txt', { fileId: '1' }), file('/d/a.txt', { fileId: '2' })])
    expect([...left]).toEqual([])
  })
  it('to a deletion is not reported as a missing file, and the rest is deleted', async () => {
    once(['delete'])
    await w.call('files.delete', w.id, [file('/d/a.txt'), file('/d/b.txt')])
    expect(s.paths()).toEqual(['/c', '/d'])
  })
  it('to the creation of a folder, file or link is not reported as a conflict', async () => {
    once(['mkdir'])
    expect(await w.call('files.mkdir', w.id, folder('/d'), 'new')).toMatchObject({ path: '/d/new' })
    once(['touch'])
    expect(await w.call('files.touch', w.id, folder('/d'), 'new.txt')).toMatchObject({ path: '/d/new.txt' })
    once(['symlink'])
    expect(await w.call('files.symlink', w.id, file('/d/a.txt'), 'link')).toMatchObject({ path: '/d/link', type: 'symlink' })
  })
  it('to the restoration of a version is not reported as a missing version', async () => {
    await h.preferences.set('versioning.enable', 'true')
    s.put('/d/.duckversions/a-20230906102017.762.txt', 'old')
    // The second move puts the version in its place.
    let moves = 0
    s.adapt = f => ({ ...f, move: { ...f.move!, run: async (...a) => { const r = await f.move!.run(...a); if (++moves === 2) throw new BackendError('connection-lost'); return r } } })
    await w.call('files.revert', w.id, file('/d/.duckversions/a-20230906102017.762.txt'))
    expect(s.text('/d/a.txt')).toBe('old')
    expect(s.paths('/d/.duckversions/').map(p => s.text(p))).toEqual(['a'])
  })
  it('does not hide that a file never existed', async () => {
    await expect(w.call('files.delete', w.id, [file('/d/missing')])).rejects.toMatchObject({ code: 'not-found' })
    await expect(w.call('files.move', w.id, [file('/d/missing')], folder('/c'))).rejects.toMatchObject({ code: 'not-found' })
  })
})

describe('deleting', () => {
  const strict = (f: SessionFeatures): SessionFeatures => ({ ...f, delete: { recursive: false, run: async (items, o) => { for (const i of items) { if (s.paths(i.path + '/').length) throw new BackendError('conflict', 'not empty'); await f.delete!.run([i], o) } } } })

  it('never follows a link that has taken the place of a folder', async () => {
    s.put('/d/f/x.txt', 'x'); s.put('/precious/data.txt', 'data')
    s.adapt = f => ({ ...strict(f), list: (d, o) => f.list(s.nodes.get(d.path)?.type === 'symlink' ? { ...d, path: s.nodes.get(d.path)!.target! } : d, o) })
    w = await h.connect()
    await w.call('browser.list', w.id, folder('/d'))
    s.nodes.delete('/d/f/x.txt'); s.nodes.delete('/d/f')
    s.nodes.set('/d/f', { type: 'symlink', data: Buffer.alloc(0), attributes: {}, target: '/precious' })
    await w.call('files.delete', w.id, [folder('/d/f')])
    expect(s.text('/precious/data.txt')).toBe('data')
    expect(s.nodes.has('/d/f')).toBe(false)
  })

  it('hides the current version even when its listing is not known anymore', async () => {
    const deleted: PathRef[] = []
    s.put('/b/a.txt', 'x')
    s.adapt = f => ({ ...f, stat: async (p, o) => ({ ...await f.stat(p, o), versionId: p.versionId ?? 'v2' }), delete: { recursive: true, run: async items => { deleted.push(...items) } } })
    w = await h.connect()
    await w.call('files.delete', w.id, [file('/b/a.txt', { versionId: 'v2' }), file('/b/a.txt', { versionId: 'v1' })], { trash: false })
    expect(deleted).toEqual([{ path: '/b/a.txt', type: 'file' }, { path: '/b/a.txt', type: 'file', versionId: 'v1' }])
  })
})

it('stops everything when one step fails, before it reports the failure', async () => {
  for (let d = 0; d < 8; d++) for (let i = 0; i < 10; i++) s.put(`/a/${d}/${i}.txt`, 'x')
  s.dir('/c')
  s.adapt = stepwise
  w = await h.connect()
  let running = 0, most = 0, steps = 0
  s.before = async (op, path) => {
    if (op !== 'move') return
    most = Math.max(most, ++running)
    await new Promise(r => setTimeout(r, 10))
    running--; steps++
    if (path === '/a/0/3.txt') throw new BackendError('access-denied')
  }
  await expect(w.call('files.move', w.id, [folder('/a')], folder('/c'))).rejects.toMatchObject({ code: 'access-denied' })
  const atFailure = steps
  expect(running).toBe(0)
  await new Promise(r => setTimeout(r, 100))
  expect(steps).toBe(atFailure)
  expect(most).toBeLessThanOrEqual(5)
  expect(s.paths().filter(p => p.endsWith('.txt'))).toHaveLength(80)
  expect(s.paths().some(p => dirname(p) === '/c/a')).toBe(true)
})

describe('several files with the same name', () => {
  /** Names are not unique on Google Drive, and differ by case only in a vault on a server that ignores case. */
  it.each([['file by file', stepwise], ['by copying', copying], ['through this computer', streaming]])('are all moved: %s', async (_name, adapt) => {
    s.put('/a/same.txt', 'first'); s.put('/a/Same.txt', 'second'); s.put('/c/a/same.txt', 'replaced')
    s.descriptor = { ...s.descriptor, caseSensitive: false }
    s.adapt = adapt
    w = await h.connect()
    w.answer(yes)
    await w.call('files.move', w.id, [folder('/a')], folder('/c'))
    expect(s.paths('/c/a/').map(p => s.text(p)).filter(t => t !== 'replaced').sort()).toEqual(['first', 'second'])
    expect(s.nodes.has('/a')).toBe(false)
  })
  it('tell in which of them something is created', async () => {
    const seen: PathRef[] = []
    let id = 0
    s.put('/a/sub/x.txt', 'x'); s.dir('/c')
    s.adapt = f => { const g = streaming(f); return { ...g, mkdir: async (d, o) => { seen.push(d); return { ...await f.mkdir!(d, o), fileId: `new${++id}` } }, write: async (t, c, o) => { seen.push(t); return f.write!(t, c, o) } } }
    w = await h.connect()
    await w.call('files.copy', w.id, [folder('/a')], { ...folder('/c'), fileId: 'c1' })
    await w.call('files.rename', w.id, file('/a/sub/x.txt', { parentId: 'sub1' }), 'y.txt')
    expect(seen.map(r => [r.path, r.parentId])).toEqual([['/c/a', 'c1'], ['/c/a/sub', 'new1'], ['/c/a/sub/x.txt', 'new2'], ['/a/sub/y.txt', 'sub1']])
  })
  it('are listed by their id when they are folders', async () => {
    s.put('/one/a.txt'); s.put('/two/b.txt')
    s.adapt = f => ({ ...f, list: (d, o) => f.list(d.path === '/same' ? folder(d.fileId === '1' ? '/one' : '/two') : d, o) })
    w = await h.connect()
    const names = async (fileId: string) => (await w.call('browser.list', w.id, { ...folder('/same'), fileId })).map(i => i.name)
    expect(await Promise.all([names('1'), names('2')])).toEqual([['a.txt'], ['b.txt']])
    expect([await names('1'), await names('2')]).toEqual([['a.txt'], ['b.txt']])
  })
})

describe('windows at the same server', () => {
  const passphrase = { passphrase: 'correct' }
  const clear = () => [...s.nodes.values()].some(n => n.data.includes('clear text'))
  const upload = async (window: Window, path: string) => {
    const { writeFile } = await import('node:fs/promises'), { join } = await import('node:path')
    const local = join(h.support, 'local.txt')
    await writeFile(local, 'clear text')
    const { id } = await window.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: file(path), local }] }, window.id)
    return until(() => { const t = window.of('transfer.changed').findLast(x => x.id === id); expect(['complete', 'failed', 'stopped']).toContain(t?.state); return t! })
  }

  it('use the vaults of the window that asks', async () => {
    const other = await h.connect()
    w = await h.connect()
    await w.call('files.mkvault', w.id, folder('/'), 'v', passphrase)
    expect((await upload(w, '/v/a.txt')).state).toBe('complete')
    expect(clear()).toBe(false)
    expect((await w.call('browser.list', w.id, folder('/v'))).map(i => i.name)).toEqual(['a.txt'])
    void other
  })

  it('forget the keys of a vault that another window has deleted or moved', async () => {
    w = await h.connect()
    const other = await h.connect()
    await w.call('files.mkvault', w.id, folder('/'), 'v', passphrase)
    other.answer(() => ({ value: 'correct', save: false }))
    await other.call('browser.list', other.id, folder('/v'))
    await w.call('files.delete', w.id, [folder('/v')])
    await w.call('files.mkdir', w.id, folder('/'), 'v')
    // With the old keys nobody could ever read this file.
    await other.call('files.touch', other.id, folder('/v'), 'plain.txt')
    expect(s.nodes.has('/v/plain.txt')).toBe(true)
  })

  it('never store an upload in the clear after its vault was moved', async () => {
    w = await h.connect()
    await w.call('files.mkvault', w.id, folder('/'), 'v', passphrase)
    s.before = async (op, path) => { if (op === 'write' && path.startsWith('/v/')) await new Promise(r => setTimeout(r, 50)) }
    const { writeFile, mkdir } = await import('node:fs/promises'), { join } = await import('node:path')
    const local = join(h.support, 'many')
    await mkdir(local)
    for (let i = 0; i < 30; i++) await writeFile(join(local, `${i}.txt`), 'clear text')
    h.window('t', 'transfers').answer(() => 'cancel')
    const { id } = await w.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: folder('/v/many'), local }] }, w.id)
    await until(() => expect(w.of('transfer.changed').findLast(t => t.id === id)?.files.done).toBeGreaterThan(0))
    await w.call('files.rename', w.id, folder('/v'), 'v2')
    s.dir('/v/many')
    await until(() => expect(w.of('transfer.changed').findLast(t => t.id === id)?.state).toBe('failed'))
    expect(clear()).toBe(false)
  })
})

describe('files of a vault in an editor', () => {
  const clear = () => [...s.nodes.values()].some(n => n.data.includes('clear text'))
  beforeEach(async () => {
    w = await h.connect()
    await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct' })
    await w.call('files.touch', w.id, folder('/v'), 'a.txt')
    await w.call('editor.open', w.id, await w.call('browser.resolve', w.id, '/v/a.txt'))
  })
  it('are uploaded and removed from this computer before the vault is locked', async () => {
    const { writeFile, stat } = await import('node:fs/promises')
    await writeFile(h.opened[0]!.file, 'clear text')
    await w.call('files.lockVault', w.id, folder('/v'))
    await expect(stat(h.opened[0]!.file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(clear()).toBe(false)
    w.answer(() => ({ value: 'correct', save: false }))
    await w.call('files.unlockVault', w.id, folder('/v'))
    expect((await w.call('browser.resolve', w.id, '/v/a.txt')).attributes.size).toBe(10)
  })
  it('are never stored in the clear when the vault is gone', async () => {
    const { writeFile } = await import('node:fs/promises')
    await w.call('files.delete', w.id, [folder('/v')])
    s.dir('/v')
    await writeFile(h.opened[0]!.file, 'clear text')
    await until(() => expect(w.of('browser.error').map(e => e.error.code)).toEqual(['vault-failure']))
    expect(clear()).toBe(false)
  })
  it('are uploaded to the decrypted folder after the user has decided for one', async () => {
    const { writeFile } = await import('node:fs/promises')
    await w.call('files.mkdir', w.id, folder('/v'), 'sub')
    s.dir('/out'); s.put('/p/x.txt', 'x')
    await w.call('files.mkvault', w.id, folder('/p'), 'inner', { passphrase: 'correct' })
    await w.call('files.touch', w.id, folder('/p/inner'), 'b.txt')
    await w.call('editor.open', w.id, await w.call('browser.resolve', w.id, '/p/inner/b.txt'))
    s.adapt = stepwise
    w.answer(() => ({ ok: false, other: true }))
    await w.call('files.move', w.id, [folder('/p')], folder('/out'))
    await writeFile(h.opened.at(-1)!.file, 'saved')
    await until(() => expect(s.text('/out/p/inner/b.txt')).toBe('saved'))
    expect(w.of('browser.error')).toEqual([])
  })
  it('leave no preview behind when the vault is locked', async () => {
    const { stat } = await import('node:fs/promises')
    const path = await w.call('files.preview', w.id, file('/v/a.txt'))
    await w.call('files.lockVault', w.id, folder('/v'))
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('previews every file of a folder, even when their names are the same on this computer', async () => {
  const { readdir } = await import('node:fs/promises')
  s.put('/d/a:b.txt', '1'); s.put('/d/a?b.txt', '2'); s.put('/d/A?B.txt', '3')
  w = await h.connect()
  expect(await readdir(await w.call('files.preview', w.id, folder('/d')))).toHaveLength(3)
})

it('searches on when a folder cannot be read', async () => {
  s.put('/a/x.txt'); s.put('/secret/x.txt'); s.put('/z/deep/x.txt')
  s.before = (op, path) => { if (op === 'list' && path === '/secret') throw new BackendError('access-denied') }
  w = await h.connect()
  expect((await w.call('browser.search', w.id, folder('/'), 'x.txt')).map(i => i.path).sort()).toEqual(['/a/x.txt', '/z/deep/x.txt'])
  await expect(w.call('browser.search', w.id, folder('/secret'), 'x.txt')).rejects.toMatchObject({ code: 'access-denied' })
})

it('connects a window once when it is asked twice at the same time', async () => {
  w = h.window()
  s.before = async op => { if (op === 'connect') await new Promise(r => setTimeout(r, 50)) }
  h.server('two').put('/second')
  const [first, second] = await Promise.allSettled([w.call('browser.connect', w.id, testHost()), w.call('browser.connect', w.id, testHost({ hostname: 'two' }))])
  expect([first!.status, second!.status]).toEqual(['rejected', 'fulfilled'])
  expect((await w.call('browser.list', w.id, folder('/'))).map(i => i.name)).toEqual(['second'])
  await until(() => expect([s.sessions, h.server('two').sessions]).toEqual([0, 1]))
})

it('keeps no connection open for an editor after the window was closed, but uploads later saves', async () => {
  const { writeFile } = await import('node:fs/promises')
  s.put('/a.txt', 'one')
  w = await h.connect()
  await w.call('editor.open', w.id, await w.call('browser.resolve', w.id, '/a.txt'))
  await w.call('browser.disconnect', w.id)
  await until(() => expect(s.sessions).toBe(0))
  await writeFile(h.opened[0]!.file, 'two')
  await until(() => expect(s.text('/a.txt')).toBe('two'))
  await until(() => expect(s.sessions).toBe(0))
})

it('withdraws the login question of a transfer that is stopped', async () => {
  s.put('/a.txt', 'one'); s.password = 'secret'
  const { transferMode: _, ...host } = testHost({ transferMode: 'multiple' })
  w = await h.connect({}, undefined, { username: 'alice', password: 'secret' })
  s.password = 'changed'
  const { id } = await w.call('transfers.add', { kind: 'download', host, exists: 'overwrite', roots: [{ remote: file('/a.txt') }] })
  await until(() => expect(w.prompts.map(p => p.kind)).toEqual(['login']))
  await w.call('transfers.stop', [id])
  await until(() => expect(w.of('prompt.closed').map(p => p.id)).toEqual([w.prompts[0]!.id]))
})

it('keeps internal marks of transfers out of the bookmark', async () => {
  s.password = 'secret'
  const bookmark = await h.bookmarks.save(testHost({ custom: { own: '1' } }))
  h.credentials.passwords.set('one alice', { password: 'secret' })
  const t = h.window('t', 'transfers')
  t.answer(() => ({ value: 'correct', save: false }), () => null)
  const { id } = await t.call('transfers.add', { kind: 'download', host: { ...bookmark, custom: { own: '1', 'cryptomator.vaults': '["/v"]' } }, roots: [{ remote: file('/v/a.txt') }] })
  await until(() => expect(['complete', 'failed', 'stopped']).toContain(t.of('transfer.changed').findLast(x => x.id === id)?.state))
  expect(h.bookmarks.get(bookmark.uuid)!.custom).toEqual({ own: '1' })
})
