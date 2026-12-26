import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditorApp, PreferenceStore, RemoteItem, SessionPool } from '../../../src/core/contracts/index.ts'
import { createEditorService } from '../../../src/core/editor/index.ts'
import type { EditOptions, EditorServiceOptions } from '../../../src/core/editor/index.ts'
import { isBrowser, isInterpreter } from '../../../src/core/editor/apps.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { createCustomVersioning } from '../../../src/core/versioning/index.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { memoryDescriptor, MemoryServer, MemorySession } from '../../support/memory.ts'

const root = resolve('.tmp/engine/editor-test')
const notepad: EditorApp = { id: 'notepad', name: 'Notepad', path: '/bin/notepad' }
const code: EditorApp = { id: 'code', name: 'Code', path: '/bin/code' }
const host = testHost(memoryDescriptor)
let temp: string
let server: MemoryServer
let closing: (() => Promise<void>)[] = []
beforeEach(async () => { await mkdir(root, { recursive: true }); temp = await mkdtemp(join(root, 'run-')); server = new MemoryServer() })
afterEach(async () => { for (const c of closing) await c(); closing = []; await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

function setup(prefs: Record<string, string> = {}, extra: Partial<EditorServiceOptions> = {}) {
  const reader = layeredOptions(prefs, DEFAULTS)
  const preferences = { ...reader, forHost: () => reader } as unknown as PreferenceStore
  const opened: { app: EditorApp; file: string }[] = []
  const service = createEditorService({
    temp, preferences, versioning: createCustomVersioning(() => reader), debounce: 50,
    apps: { find: async name => name.endsWith('.txt') || name.endsWith('.html') ? [notepad, code] : [], open: async (app, file) => { opened.push({ app, file }) } }, ...extra,
  })
  closing.push(() => service.closeAll())
  const pool: SessionPool = {
    host, descriptor: memoryDescriptor, size: 1, close: async () => {},
    use: async fn => { const s = new MemorySession(server, host, memoryDescriptor, createTestContext()); await s.connect(); try { return await fn(s) } finally { await s.close() } },
  }
  const item = async (path: string) => pool.use(s => s.features.stat({ path, type: 'file' }))
  return { service, opened, pool, item }
}
async function open(path: string, t: ReturnType<typeof setup>, options: EditOptions = {}) {
  const uploaded: RemoteItem[] = [], errors: BackendError[] = []
  const edit = await t.service.edit(t.pool, await t.item(path), { onUploaded: f => { uploaded.push(f) }, onError: e => { errors.push(e as BackendError) }, ...options })
  return { ...edit, uploaded, errors }
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 20 })
const settle = () => new Promise(r => setTimeout(r, 600))

describe('editing', () => {
  it('uploads every save and removes the working copy at the end', async () => {
    server.put('/d/a.txt', 'one', { mode: 0o640 })
    const t = setup()
    const e = await open('/d/a.txt', t)
    expect(t.opened).toEqual([{ app: notepad, file: e.localPath }])
    expect(await readFile(e.localPath, 'utf8')).toBe('one')
    await writeFile(e.localPath, 'two')
    await until(() => expect(server.text('/d/a.txt')).toBe('two'))
    await writeFile(e.localPath, 'three')
    await until(() => expect(e.uploaded).toHaveLength(2))
    expect(server.text('/d/a.txt')).toBe('three')
    expect(server.nodes.get('/d/a.txt')!.attributes.mode).toBe(0o640)
    expect([...server.nodes.keys()]).toEqual(['/', '/d', '/d/a.txt'])
    await e.close()
    expect(await readdir(temp)).toEqual([])
    expect(e.errors).toEqual([])
  })

  it('follows editors that replace the file by renaming', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup())
    for (const text of ['two', 'three']) {
      const next = join(dirname(e.localPath), '.a.txt.tmp')
      await writeFile(next, text)
      await rename(e.localPath, e.localPath + '~')
      await new Promise(r => setTimeout(r, 120))
      await rename(next, e.localPath)
      await rm(e.localPath + '~')
      await until(() => expect(server.text('/d/a.txt')).toBe(text))
    }
    expect(e.errors).toEqual([])
  })

  it('uploads only when the content changed, once per burst of writes', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup())
    await writeFile(e.localPath, 'one')
    await utimes(e.localPath, new Date(), new Date())
    await settle()
    expect(e.uploaded).toHaveLength(0)
    await writeFile(e.localPath, '')
    for (let i = 0; i < 10; i++) { await appendFile(e.localPath, `line ${i}\n`); await new Promise(r => setTimeout(r, 10)) }
    await until(() => expect(server.text('/d/a.txt')).toContain('line 9'))
    await settle()
    expect(e.uploaded).toHaveLength(1)
  })

  it('uploads a save that was not noticed yet when closing', async () => {
    server.put('/d/a.txt', 'one')
    const t = setup({}, { debounce: 5000 })
    const e = await open('/d/a.txt', t)
    await writeFile(e.localPath, 'last')
    await t.service.closeAll()
    expect(server.text('/d/a.txt')).toBe('last')
    expect(await readdir(temp)).toEqual([])
  })

  it('asks before replacing a file that changed on the server', async () => {
    server.put('/d/a.txt', 'one')
    let answer = false
    const asked: (number | undefined)[] = []
    const e = await open('/d/a.txt', setup(), { onConflict: async (_f, remote) => { asked.push(remote.attributes.size); return answer } })
    server.put('/d/a.txt', 'changed elsewhere')
    await writeFile(e.localPath, 'mine')
    await until(() => expect(asked).toEqual([17]))
    await settle()
    expect(server.text('/d/a.txt')).toBe('changed elsewhere')
    answer = true
    await writeFile(e.localPath, 'mine 2')
    await until(() => expect(server.text('/d/a.txt')).toBe('mine 2'))
    await writeFile(e.localPath, 'mine 3')
    await until(() => expect(server.text('/d/a.txt')).toBe('mine 3'))
    expect(asked).toHaveLength(2)
  })

  it('fails with a conflict when nobody can be asked and keeps the changes', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup())
    server.put('/d/a.txt', 'changed elsewhere')
    await writeFile(e.localPath, 'mine')
    await until(() => expect(e.errors.map(x => x.code)).toEqual(['conflict']))
    await e.close()
    expect(await readFile(e.localPath, 'utf8')).toBe('mine')
  })

  it('reports a failed upload and repeats it with the next save', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup())
    server.before = op => { if (op === 'write') throw new BackendError('quota-exceeded') }
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.errors.map(x => x.code)).toEqual(['quota-exceeded']))
    expect(server.text('/d/a.txt')).toBe('one')
    server.before = undefined
    await writeFile(e.localPath, 'three')
    await until(() => expect(server.text('/d/a.txt')).toBe('three'))
  })

  it('writes in place when the folder does not allow new files', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup())
    server.before = (op, path) => { if (op === 'write' && path !== '/d/a.txt') throw new BackendError('access-denied') }
    await writeFile(e.localPath, 'two')
    await until(() => expect(server.text('/d/a.txt')).toBe('two'))
    expect(e.errors).toEqual([])
  })

  it('stores previous versions', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true' }))
    await writeFile(e.localPath, 'two')
    await until(() => expect(e.uploaded).toHaveLength(1))
    const versions = [...server.nodes.keys()].filter(p => p.startsWith('/d/.duckversions/'))
    expect(versions.map(p => server.text(p))).toEqual(['one'])
    expect(server.text('/d/a.txt')).toBe('two')
  })

  it('creates the file again when it was deleted on the server', async () => {
    server.put('/d/a.txt', 'one')
    const e = await open('/d/a.txt', setup({ 'versioning.enable': 'true' }))
    server.nodes.delete('/d/a.txt')
    await writeFile(e.localPath, 'two')
    await until(() => expect(server.text('/d/a.txt')).toBe('two'))
  })

  it('opens the same working copy again and refreshes it from the server', async () => {
    server.put('/d/a.txt', 'one')
    const t = setup()
    const first = await open('/d/a.txt', t)
    server.put('/d/a.txt', 'changed elsewhere')
    const second = await open('/d/a.txt', t)
    expect(second.localPath).toBe(first.localPath)
    expect(await readFile(first.localPath, 'utf8')).toBe('changed elsewhere')
    await settle()
    expect([first.uploaded, second.uploaded, second.errors]).toEqual([[], [], []])
    await writeFile(second.localPath, 'two')
    await until(() => expect(server.text('/d/a.txt')).toBe('two'))
  })

  it('opens previous versions read-only', async () => {
    server.put('/d/.duckversions/a-20230906102017.762.txt', 'old')
    const t = setup()
    const version = await t.item('/d/.duckversions/a-20230906102017.762.txt')
    const e = await t.service.edit(t.pool, { ...version, attributes: { ...version.attributes, previousVersion: true } })
    expect((await stat(e.localPath)).mode & 0o222).toBe(0)
    await e.close()
    expect(await readdir(temp)).toEqual([])
  })

  it('cleans up when the download fails or is cancelled', async () => {
    server.put('/d/a.txt', 'one')
    const t = setup()
    const item = await t.item('/d/a.txt')
    server.before = op => { if (op === 'read') throw new BackendError('access-denied') }
    await expect(t.service.edit(t.pool, item)).rejects.toMatchObject({ code: 'access-denied', path: undefined })
    server.before = undefined
    await expect(t.service.edit(t.pool, item, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'canceled' })
    expect(await readdir(temp)).toEqual([])
    expect(t.opened).toEqual([])
  })
})

describe('leftovers of a crash', () => {
  it('removes unchanged working copies and keeps unsent changes', async () => {
    const { createHash } = await import('node:crypto')
    const leave = async (id: string, text: string, pid: number) => {
      const file = join(temp, id, 'a.txt')
      await mkdir(dirname(file)); await writeFile(file, text)
      await writeFile(join(temp, id + '.json'), JSON.stringify({ pid, file, hash: createHash('sha256').update('one').digest('hex') }))
      return file
    }
    const dead = 2 ** 30
    await leave('unchanged', 'one', dead)
    const changed = await leave('changed', 'unsent', dead)
    await leave('running', 'one', process.ppid)
    server.put('/d/a.txt', 'x')
    const recovered: string[] = []
    const e = await open('/d/a.txt', setup({}, { onRecovered: p => { recovered.push(p) } }))
    expect(recovered).toEqual([changed])
    await e.close()
    expect((await readdir(temp)).sort()).toEqual(['changed', 'changed.json', 'running', 'running.json'])
  })
})

describe('choosing the editor', () => {
  const wscript: EditorApp = { id: 'ws', name: 'Script Host', path: 'C:\\Windows\\System32\\WScript.exe' }
  const chrome: EditorApp = { id: 'chrome', name: 'Chrome', path: 'C:\\Chrome\\chrome.exe' }
  const word: EditorApp = { id: 'word', name: 'Word', path: 'C:\\Office\\WINWORD.EXE' }
  const find = async (name: string) => /\.js$/.test(name) ? [wscript] : /\.html$/.test(name) ? [chrome, code] : /\.docx$/.test(name) ? [word] : /\.txt$/.test(name) ? [notepad] : []
  const chosen = async (name: string, prefs: Record<string, string> = {}, editor?: string) => {
    server.put('/' + name, 'x')
    const files: EditorApp[] = []
    const t = setup(prefs, { apps: { find, open: async app => { files.push(app) } } })
    await t.service.edit(t.pool, await t.item('/' + name), editor ? { editor } : {})
    return files[0]!.id
  }
  it('never runs scripts and prefers editors to browsers', async () => {
    expect(await chosen('a.js')).toBe('notepad')
    expect(await chosen('a.html')).toBe('code')
    expect(await chosen('a.docx')).toBe('word')
    expect(await chosen('README')).toBe('notepad')
    expect(isInterpreter(wscript) && isInterpreter({ id: '', name: '', path: '/System/Applications/Utilities/Terminal.app' }) && !isInterpreter(code)).toBe(true)
    expect(isBrowser(chrome) && !isBrowser(word)).toBe(true)
  })
  it('uses the preferred editor for unknown types, or always when configured', async () => {
    const own = process.execPath
    expect(await chosen('a.unknown', { 'editor.id': own })).toBe(own)
    expect(await chosen('a.docx', { 'editor.id': 'notepad' })).toBe('word')
    expect(await chosen('a.docx', { 'editor.id': 'notepad', 'editor.alwaysUseDefault': 'true' })).toBe('notepad')
    expect(await chosen('a.docx', {}, 'notepad')).toBe('notepad')
    await expect(chosen('b.docx', {}, 'missing')).rejects.toMatchObject({ code: 'local-not-found' })
  })
  it('lists editors for a file, text editors for text of every kind', async () => {
    const { service } = setup({}, { apps: { find, open: async () => {} } })
    expect((await service.editors('a.html')).map(a => a.id)).toEqual(['code', 'notepad', 'chrome'])
    expect((await service.editors('a.docx')).map(a => a.id)).toEqual(['word'])
    expect((await service.editors('a.unknown')).map(a => a.id)).toEqual(['notepad'])
  })
})
