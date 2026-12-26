import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { watch } from 'node:fs'
import { uptime } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditorApp, PreferenceStore, RemoteItem, SessionFeatures, SessionPool } from '../../../src/core/contracts/index.ts'
import { createEditorService } from '../../../src/core/editor/index.ts'
import type { EditOptions, EditorServiceOptions } from '../../../src/core/editor/index.ts'
import { privateFolder } from '../../../src/core/editor/private-folder.ts'
import { replaceFile } from '../../../src/core/editor/replace.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createSessionPool } from '../../../src/core/session/pool.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { createCustomVersioning } from '../../../src/core/versioning/index.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { memoryDescriptor, MemoryServer, MemorySession } from '../../support/memory.ts'

/** Edited files must reach the right place completely, or stay on this computer. */
const root = resolve('.tmp/review-engine/editor')
const app: EditorApp = { id: 'notepad', name: 'Notepad', path: '/bin/notepad' }
const host = testHost(memoryDescriptor)
const dead = 2 ** 30
let temp: string, server: MemoryServer, adapt: (f: SessionFeatures) => SessionFeatures
let closing: (() => Promise<unknown>)[] = []
beforeEach(async () => { await mkdir(root, { recursive: true }); temp = await mkdtemp(join(root, 'run-')); server = new MemoryServer(); adapt = f => f })
afterEach(async () => { for (const c of closing.reverse()) await c(); closing = []; await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

class Session extends MemorySession { override get features(): SessionFeatures { return adapt(super.features) } }
function setup(prefs: Record<string, string> = {}, extra: Partial<EditorServiceOptions> = {}) {
  const reader = layeredOptions(prefs, { ...DEFAULTS, 'connection.retry.delay': '0' })
  const preferences = { ...reader, forHost: () => reader } as unknown as PreferenceStore
  const opened: string[] = []
  const service = createEditorService({ temp, preferences, versioning: createCustomVersioning(() => reader), debounce: 50, apps: { find: async () => [app], open: async (_, file) => { opened.push(file) } }, ...extra })
  // The real pool, which repeats what has failed with the connection.
  const context = createTestContext()
  const pool: SessionPool = createSessionPool({ host, descriptor: memoryDescriptor, size: 1, preferences: reader, log: context.log, factory: async () => new Session(server, host, memoryDescriptor, context) })
  closing.push(() => pool.close(), () => service.closeAll())
  return { service, opened, pool, item: (path: string) => pool.use(s => s.features.stat({ path, type: 'file' })) }
}
async function open(path: string, t = setup(), options: EditOptions = {}) {
  const uploaded: RemoteItem[] = [], errors: BackendError[] = []
  const edit = await t.service.edit(t.pool, await t.item(path), { onUploaded: f => { uploaded.push(f) }, onError: e => { errors.push(e as BackendError) }, ...options })
  return { ...edit, uploaded, errors }
}
const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 20 })
const settle = () => new Promise(r => setTimeout(r, 600))

describe('opening', () => {
  it('again never uploads a download that broke off', async () => {
    server.put('/d/a.txt', 'first')
    const t = setup({ 'connection.retry': '0' })
    const e = await open('/d/a.txt', t)
    server.put('/d/a.txt', 'a much longer second version')
    adapt = f => ({ ...f, read: async (r, o) => { const { Readable } = await import('node:stream'); void r; void o; return Readable.from((async function* () { yield Buffer.from('a much'); throw new BackendError('connection-lost') })(), { objectMode: false }) } })
    await expect(open('/d/a.txt', t)).rejects.toMatchObject({ code: 'connection-lost' })
    adapt = f => f
    await settle()
    expect(server.text('/d/a.txt')).toBe('a much longer second version')
    expect(await readFile(e.localPath, 'utf8')).toBe('first')
    expect(e.uploaded).toEqual([])
  })

  it('twice at the same time waits for the download', async () => {
    server.put('/d/a.txt', 'content')
    const t = setup()
    const seen: string[] = []
    server.before = async op => { if (op === 'read') await new Promise(r => setTimeout(r, 100)) }
    const service = createEditorService({ temp, preferences: { ...layeredOptions({}, DEFAULTS), forHost: () => layeredOptions({}, DEFAULTS) } as unknown as PreferenceStore, versioning: createCustomVersioning(() => layeredOptions({}, DEFAULTS)), debounce: 50, apps: { find: async () => [app], open: async (_, file) => { seen.push(await readFile(file, 'utf8')) } } })
    closing.push(() => service.closeAll())
    const item = await t.item('/d/a.txt')
    const [a, b] = await Promise.all([service.edit(t.pool, item), service.edit(t.pool, item)])
    expect(a!.localPath).toBe(b!.localPath)
    expect(seen).toEqual(['content', 'content'])
  })

  it('leaves nothing readable for others behind', async () => {
    server.put('/d/a.txt', 'secret')
    const e = await open('/d/a.txt')
    if (process.platform !== 'win32') {
      expect((await stat(temp)).mode & 0o077).toBe(0)
      expect((await stat(e.localPath)).mode & 0o077).toBe(0)
    }
    await e.close()
    expect(await readdir(temp)).toEqual([])
  })
})

describe('uploading', () => {
  it('follows a file that gets a new id with every version', async () => {
    server.put('/d/a.txt', 'one')
    let id = 1
    const checked = <T extends { fileId?: string }>(r: T): T => { if (r.fileId !== undefined && r.fileId !== String(id)) throw new BackendError('not-found', 'Unknown id'); return r }
    adapt = f => ({ ...f, stat: async (r, o) => ({ ...await f.stat(checked(r), o), fileId: String(id) }), write: async (r, s, o) => { const w = await f.write!(checked(r), s, o); id++; return { ...w, ref: { ...w.ref, fileId: String(id) } } }, delete: undefined, move: undefined }) as SessionFeatures
    const e = await open('/d/a.txt')
    for (const text of ['two', 'three']) {
      await writeFile(e.localPath, text)
      await until(() => expect(server.text('/d/a.txt')).toBe(text))
    }
    await settle()
    expect(e.errors).toEqual([])
    expect(e.uploaded).toHaveLength(2)
  })

  it('goes to the new place after the file was renamed or its folder was moved', async () => {
    server.put('/d/a.txt', 'one')
    const t = setup()
    const e = await open('/d/a.txt', t)
    const move = async (from: string, to: string, type: 'file' | 'directory') => {
      const source = await t.pool.use(s => s.features.stat({ path: from, type }))
      const target = await t.pool.use(s => s.features.move!.run({ path: from, type }, { path: to, type }))
      t.service.moved(() => true, source, target)
    }
    await move('/d/a.txt', '/d/b.txt', 'file')
    await move('/d', '/e', 'directory')
    await writeFile(e.localPath, 'two')
    await until(() => expect(server.text('/e/b.txt')).toBe('two'))
    expect([...server.nodes.keys()]).toEqual(['/', '/e', '/e/b.txt'])
    await until(() => expect(e.uploaded.map(f => f.path)).toEqual(['/e/b.txt']))
  })

  it('leaves no temporary file on the server when the connection breaks', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt')
    let broken = false
    adapt = f => ({ ...f, move: { ...f.move!, run: async (...a) => { if (!broken) { broken = true; throw new BackendError('connection-lost') } return f.move!.run(...a) } }, delete: { ...f.delete!, run: async (...a) => { if (broken && server.text('/d/a.txt') === 'one' && a[0][0]!.path !== '/d/a.txt') throw new BackendError('connection-lost'); return f.delete!.run(...a) } } })
    await writeFile(e.localPath, 'two')
    await until(() => expect(server.text('/d/a.txt')).toBe('two'))
    await settle()
    expect([...server.nodes.keys()]).toEqual(['/', '/d', '/d/a.txt'])
  })

  it('puts the old file back when versions are kept and the upload fails', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true', 'editor.upload.temporary': 'false' }))
    adapt = f => ({ ...f, write: async () => { throw new BackendError('quota-exceeded') } })
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.errors.map(x => x.code)).toEqual(['quota-exceeded']))
    expect(server.text('/d/a.txt')).toBe('one')
  })

  /** The connection breaks after the server has got a request; it carries out deletions only when the next attempt is done. */
  it.each([['directly', 'false', 'write'], ['through a temporary file', 'true', 'move']])('survives a deletion that the server carries out late: %s', async (_how, temporary, last) => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true', 'editor.upload.temporary': temporary }))
    let lost = 0, late: (() => Promise<unknown>) | undefined
    const step = <A extends unknown[], R>(name: string, puts: (...a: A) => boolean, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
      const result = await fn(...a)
      if (name !== last || !puts(...a)) return result
      if (++lost === 1) throw new BackendError('connection-lost')
      await late?.()
      late = undefined
      return result
    }
    adapt = f => ({
      ...f, write: step('write', target => target.path === '/d/a.txt', f.write!), move: { ...f.move!, run: step('move', (_from, to) => to.path === '/d/a.txt', f.move!.run) },
      delete: { ...f.delete!, run: async (items, o) => { if (lost === 1 && !late) { late = () => f.delete!.run(items, o).catch(() => undefined); throw new BackendError('connection-lost') } return f.delete!.run(items, o) } },
    })
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.uploaded.length + e.errors.length).toBe(1))
    expect([server.text('/d/a.txt'), e.uploaded.length, e.errors.length]).toEqual(['two', 1, 0])
    // The version from before is kept, and nothing else is left behind.
    const rest = [...server.nodes].filter(([p, n]) => n.type === 'file' && p !== '/d/a.txt')
    expect(rest.map(([p, n]) => [p.startsWith('/d/.duckversions/'), n.data.toString()])).toEqual([[true, 'one']])
  })
  it.each(['true', 'false'])('puts everything back when no attempt succeeds, temporary file: %s', async temporary => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true', 'editor.upload.temporary': temporary }))
    adapt = f => ({ ...f, write: async (target, content, o) => { if (target.path === '/d/a.txt') throw new BackendError('connection-lost'); return f.write!(target, content, o) }, move: { ...f.move!, run: async (from, to, o) => { if (to.path === '/d/a.txt' && !from.path.includes('.duckversions')) throw new BackendError('connection-lost'); return f.move!.run(from, to, o) } } })
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.errors.map(x => x.code)).toEqual(['connection-lost']))
    expect([...server.nodes].filter(([, n]) => n.type === 'file').map(([p, n]) => [p, n.data.toString()])).toEqual([['/d/a.txt', 'one']])
    adapt = f => f
    expect(await readFile(e.localPath, 'utf8')).toBe('two')
  })

  it('does not put an older version in place of the file when that could not be saved as one', async () => {
    server.put('/d/.duckversions/a-20230906102017.762.txt', 'years ago'); server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true', 'editor.upload.temporary': 'false' }))
    adapt = f => ({ ...f, write: async () => { throw new BackendError('quota-exceeded') }, move: { ...f.move!, run: async (from, to, o) => { if (from.path === '/d/a.txt') throw new BackendError('access-denied'); return f.move!.run(from, to, o) } } })
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.errors.map(x => x.code)).toEqual(['quota-exceeded']))
    await settle()
    expect([server.text('/d/a.txt'), server.text('/d/.duckversions/a-20230906102017.762.txt')]).toEqual(['one', 'years ago'])
  })
  it('finds the old file when the answer to its saving as a version was lost', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true', 'editor.upload.temporary': 'false', 'connection.retry': '0' }))
    let lost = false
    adapt = f => ({ ...f, move: { ...f.move!, run: async (from, to, o) => { const r = await f.move!.run(from, to, o); if (from.path === '/d/a.txt' && !lost) { lost = true; throw new BackendError('connection-lost') } return r } } })
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.errors.map(x => x.code)).toEqual(['connection-lost']))
    expect(server.text('/d/a.txt')).toBe('one')
  })

  it('never keeps the editor from saving while it reads the file', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt'), next = join(dirname(e.localPath), 'next.tmp')
    const large = (n: number) => Buffer.alloc(40_000_000, n)
    const saves = { 'in place': (text: string) => writeFile(e.localPath, text), 'by renaming': async (text: string) => { await writeFile(next, text); await rename(next, e.localPath) } }
    for (const [how, save] of Object.entries(saves)) {
      for (let i = 1; i <= 3; i++) {
        await writeFile(e.localPath, large(i))
        // The copy for the upload has begun.
        for (let n = 0; n < 5000 && !(await readdir(temp)).some(f => f.endsWith('.snapshot')); n++) await new Promise(r => setImmediate(r))
        await expect(save(`${how} ${i}`), `${how} ${i}`).resolves.toBeUndefined()
      }
      await until(() => expect(server.text('/d/a.txt')).toBe(`${how} 3`))
    }
    expect(e.errors).toEqual([])
  }, 30_000)

  it('is quiet when nothing changes', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt')
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.uploaded).toHaveLength(1))
    await settle()
    const seen = new Set<string>(), watcher = watch(temp, (_, name) => { if (name) seen.add(name) })
    await new Promise(r => setTimeout(r, 1500))
    watcher.close()
    // Reading the file must not look like a change of it, which would be read again, and so on.
    expect([...seen].filter(n => n.includes('.'))).toEqual([])
  })

  it('uploads saves that follow each other quickly, and the last one wins', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt')
    adapt = f => ({ ...f, write: async (r, s, o) => { await new Promise(x => setTimeout(x, 80)); return f.write!(r, s, o) } })
    for (let i = 0; i < 12; i++) {
      const next = join(dirname(e.localPath), '.tmp')
      await writeFile(next, `save ${i}`)
      // Reading takes about 2 ms, during which Windows does not replace the file. Editors have to expect that from virus scanners as well.
      await vi.waitFor(() => rename(next, e.localPath), { timeout: 200, interval: 5 })
      await new Promise(r => setTimeout(r, 40 + i * 10))
    }
    await until(() => expect(server.text('/d/a.txt')).toBe('save 11'))
    await settle()
    expect([server.text('/d/a.txt'), e.errors]).toEqual(['save 11', []])
  })
})

it('survives an upload that ends before its file was opened', async () => {
  server.put('/d/a.txt', 'one')
  const t = setup(), options = layeredOptions({ 'editor.upload.temporary': 'false' }, DEFAULTS)
  adapt = f => ({ ...f, write: async () => { throw new BackendError('access-denied') } })
  const current = await t.item('/d/a.txt')
  // The working copy is gone, which the stream finds out when nobody reads from it anymore.
  const uncaught: unknown[] = [], listeners = process.listeners('uncaughtException')
  process.removeAllListeners('uncaughtException').on('uncaughtException', e => { uncaught.push(e) })
  try {
    const replacing = t.pool.use(s => replaceFile(s, { path: '/d/a.txt', type: 'file' }, current, { path: join(temp, 'missing'), size: 3 }, { options, versioning: createCustomVersioning(() => options), temporaryId: 'x', progress: {} }))
    await expect(replacing).rejects.toMatchObject({ code: 'access-denied' })
    await new Promise(r => setTimeout(r, 100))
  } finally { process.removeAllListeners('uncaughtException'); for (const l of listeners) process.on('uncaughtException', l) }
  expect(uncaught).toEqual([])
})

describe('closing', () => {
  it('waits for an editor that is just replacing the file', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({}, { debounce: 5000 }))
    const next = join(dirname(e.localPath), 'new.tmp')
    await writeFile(next, 'two')
    await rm(e.localPath)
    const closed = e.close()
    await new Promise(r => setTimeout(r, 200))
    await rename(next, e.localPath)
    await closed
    expect(server.text('/d/a.txt')).toBe('two')
  })
})

describe('after a crash', () => {
  const leave = async (id: string, text: string, record: string | undefined) => {
    const file = join(temp, id, 'a.txt')
    await mkdir(dirname(file)); await writeFile(file, text)
    if (record !== undefined) await writeFile(join(temp, id + '.json'), record)
    return file
  }
  const start = async () => { const found: string[] = []; server.put('/x.txt', 'x'); const e = await open('/x.txt', setup({}, { onRecovered: p => { found.push(p) } })); await e.close(); return found }

  it('keeps changes even when the record about them is damaged', async () => {
    const file = await leave('damaged', 'unsent', '{"pid": 1, "fi')
    expect(await start()).toEqual([file])
    expect(await readFile(file, 'utf8')).toBe('unsent')
  })

  it('tells about unsent changes before they are removed, however old they are', async () => {
    const day = 86_400_000, old = new Date(Date.now() - 40 * day)
    const file = await leave('late', 'unsent', JSON.stringify({ pid: dead, file: join(temp, 'late', 'a.txt'), hash: 'x' })), bare = await leave('bare', 'unsent', undefined)
    for (const f of [file, bare]) await utimes(f, old, old)
    expect((await start()).sort()).toEqual([bare, file])
    // They are kept for a month after that.
    expect((await start()).sort()).toEqual([bare, file])
    for (const id of ['late', 'bare']) { const path = join(temp, id + '.json'); await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')) as object, reported: Date.now() - 31 * day })) }
    expect(await start()).toEqual([])
    expect(await readdir(temp)).toEqual([])
  })

  it('does not take another program for the owner after the computer was started again', async () => {
    // The number of the old process belongs to somebody else now.
    const file = await leave('reused', 'unsent', JSON.stringify({ pid: process.ppid, file: join(temp, 'reused', 'a.txt'), hash: 'x' }))
    const before = new Date(Date.now() - uptime() * 1000 - 3_600_000)
    await utimes(join(temp, 'reused.json'), before, before)
    expect(await start()).toEqual([file])
  })

  it('removes downloads that were never finished and forgotten snapshots', async () => {
    const { createHash } = await import('node:crypto')
    const hash = createHash('sha256').update('one').digest('hex')
    await leave('partial', 'par', JSON.stringify({ pid: dead, file: join(temp, 'partial', 'a.txt'), hash: '' }))
    const old = await leave('old', 'one', JSON.stringify({ pid: dead, file: join(temp, 'old', 'a.txt'), hash }))
    await copyFile(old, join(temp, 'old.snapshot'))
    expect(await start()).toEqual([])
    expect(await readdir(temp)).toEqual([])
  })

  it('never deletes anything outside of its folder', async () => {
    const precious = join(root, 'precious.txt')
    await writeFile(precious, 'data')
    await writeFile(join(temp, 'evil.json'), JSON.stringify({ pid: dead, file: precious, hash: 'x' }))
    expect(await start()).toEqual([])
    expect(await readFile(precious, 'utf8')).toBe('data')
    await rm(precious)
  })
})

describe.skipIf(process.platform === 'win32')('the folder for temporary files', () => {
  it('is made private', async () => {
    const path = join(temp, 'x')
    await mkdir(path); await chmod(path, 0o777)
    await privateFolder(path)
    expect((await stat(path)).mode & 0o777).toBe(0o700)
  })
  it('is refused when it belongs to somebody else', async () => {
    await symlink('/', join(temp, 'link'))
    if (process.getuid?.() !== 0) await expect(privateFolder(join(temp, 'link'))).rejects.toMatchObject({ code: 'local-access-denied' })
  })
})
