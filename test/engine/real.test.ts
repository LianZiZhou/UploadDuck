import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAppPaths } from '../../src/core/preferences/index.ts'
import { createEngine } from '../../src/engine/engine.ts'
import type { Engine } from '../../src/engine/engine.ts'
import { createServices } from '../../src/engine/services.ts'
import type { EngineEvents, EngineMethods, PromptRequest } from '../../src/shared/api.ts'
import { createRpcClient, portPair } from '../../src/shared/rpc.ts'
import { hasPython, startServer } from '../protocols/ftp/pyftpd.ts'
import { startServer as startSftpServer } from '../protocols/sftp/server.ts'
import { FakeCredentials, until } from './support.ts'

/** The services of the desktop application with the local disk as server. Nothing outside of the test folder is touched. */
let root: string, disk: string, engine: Engine
let opened: string[]
const toRemote = (path: string) => (process.platform === 'win32' ? '/' : '') + path.replaceAll('\\', '/')
beforeEach(async () => {
  await mkdir(resolve('.tmp/engine'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/engine/real-'))
  disk = join(root, 'disk')
  await mkdir(join(disk, 'docs'), { recursive: true })
  await writeFile(join(disk, 'docs', 'a.txt'), 'content')
  const sub = (name: string) => join(root, 'support', name)
  const paths = createAppPaths({ support: join(root, 'support'), bookmarks: sub('Bookmarks'), history: sub('History'), profiles: sub('Profiles'), sessions: sub('Sessions'), transfers: sub('Transfers'), logs: sub('Logs'), temp: sub('Temp'), downloads: sub('Downloads') })
  const platform = { openExternal: async () => {}, notify() {}, resolveSystemProxy: async () => 'DIRECT', setProgress() {} }
  const services = await createServices(paths, platform)
  const prefs = { 'rendezvous.enable': 'false', 'ssh.knownhosts': join(root, 'known_hosts'), 'ssh.config.file': join(root, 'missing'), 'ssh.authentication.agent.enable': 'false' }
  for (const [k, v] of Object.entries(prefs)) await services.preferences.set(k, v)
  opened = []
  engine = await createEngine({ ...services, credentials: new FakeCredentials(), apps: { find: async () => [{ id: 'e', name: 'Editor', path: '/e' }], open: async (_a, file) => { opened.push(file) } } })
})
afterEach(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

/** A browser window that answers questions by kind. */
function open(answers: Partial<Record<PromptRequest['kind'], unknown>> = {}) {
  const [local, remote] = portPair()
  engine.connectWindow(remote, 'w', 'browser')
  const client = createRpcClient<EngineMethods, EngineEvents>(local)
  const asked: PromptRequest['kind'][] = []
  client.on('prompt', p => { asked.push(p.kind); void client.call('prompt.respond', p.id, answers[p.kind] as never) })
  return { ...client, asked }
}

it('works on a real file system through the wire protocol', async () => {
  const { call, on } = open()
  const reloads: string[][] = []
  on('browser.reload', r => { reloads.push(r.directories) })
  expect((await call('protocols.list')).map(p => p.id)).toEqual(expect.arrayContaining(['ftp', 'sftp', 's3', 'file']))
  const base = toRemote(disk)
  const state = await call('browser.connect', 'w', { ...await call('host.create', 'file'), defaultPath: base })
  // Everything below depends on being in the right place.
  expect(state.workdir.path).toBe(base)
  const docs = { path: `${base}/docs`, type: 'directory' as const }
  const a = { path: `${docs.path}/a.txt`, type: 'file' as const }
  expect((await call('browser.list', 'w', docs)).map(i => [i.name, i.attributes.size])).toEqual([['a.txt', 7]])
  await call('files.mkdir', 'w', state.workdir, 'new')
  await call('files.copy', 'w', [docs], { path: `${base}/new`, type: 'directory' })
  await call('files.rename', 'w', a, 'b.txt')
  expect(await readFile(join(disk, 'new', 'docs', 'a.txt'), 'utf8')).toBe('content')
  expect(await readdir(join(disk, 'docs'))).toEqual(['b.txt'])
  expect((await call('browser.search', 'w', state.workdir, '*.txt')).map(i => i.name).sort()).toEqual(['a.txt', 'b.txt'])
  expect(await call('files.size', 'w', [state.workdir])).toEqual({ size: 14, files: 2 })

  await call('files.mkvault', 'w', state.workdir, 'vault', { passphrase: 'correct horse' })
  await call('files.move', 'w', [{ path: `${base}/new`, type: 'directory' }], { path: `${base}/vault`, type: 'directory' })
  expect((await call('browser.list', 'w', { path: `${base}/vault/new/docs`, type: 'directory' })).map(i => i.name)).toEqual(['a.txt'])
  const names = await readdir(join(disk, 'vault'), { recursive: true })
  expect(names.some(n => /a\.txt|docs|new/.test(n))).toBe(false)
  expect(await readFile(await call('files.preview', 'w', { path: `${base}/vault/new/docs/a.txt`, type: 'file' }), 'utf8')).toBe('content')

  await call('files.delete', 'w', [docs, { path: `${base}/vault`, type: 'directory' }], { trash: false })
  expect(await readdir(disk)).toEqual([])
  expect(reloads.length).toBeGreaterThan(5)
  expect((await call('bookmarks.list', 'history')).map(h => h.protocol)).toEqual(['file'])
})

describe.skipIf(!hasPython)('real servers', () => {
  const text = (...path: string[]) => readFile(join(...path), 'utf8')
  const folder = (path: string) => ({ path, type: 'directory' as const })
  const file = (path: string) => ({ path, type: 'file' as const })

  /** What every file server has to manage, including steps the protocol has no command for. */
  async function workout(w: ReturnType<typeof open>, base: string, files: string): Promise<void> {
    const { call } = w
    const at = (path: string) => (base === '/' ? '' : base) + path
    expect((await call('browser.list', 'w', folder(base))).map(i => i.name)).toEqual(['docs'])
    await Promise.all([call('files.mkdir', 'w', folder(base), 'new'), call('files.touch', 'w', folder(base), 'empty'), call('browser.list', 'w', folder(at('/docs')))])
    await call('files.copy', 'w', [folder(at('/docs'))], folder(at('/new')))
    expect(await text(files, 'new', 'docs', 'deep', 'b.txt')).toBe('deep')
    await call('files.move', 'w', [folder(at('/docs'))], folder(at('/new/docs')))
    expect(await readdir(join(files, 'new', 'docs', 'docs'))).toEqual(['a.txt', 'deep'])
    expect(await call('files.size', 'w', [folder(at('/new'))])).toEqual({ size: 22, files: 4 })

    const item = await call('browser.resolve', 'w', at('/new/docs/a.txt'))
    await call('editor.open', 'w', item)
    await writeFile(opened[0]!, 'edited')
    await until(async () => expect(await text(files, 'new', 'docs', 'a.txt')).toBe('edited'))
    expect(await readdir(join(files, 'new', 'docs'))).toEqual(['a.txt', 'deep', 'docs'])

    await call('files.mkvault', 'w', folder(base), 'vault', { passphrase: 'p' })
    await call('files.move', 'w', [folder(at('/new'))], folder(at('/vault')))
    expect((await call('browser.list', 'w', folder(at('/vault/new/docs')))).map(i => i.name).sort()).toEqual(['a.txt', 'deep', 'docs'])
    expect(await text(await call('files.preview', 'w', file(at('/vault/new/docs/a.txt'))))).toBe('edited')
    await call('files.delete', 'w', [folder(at('/vault')), file(at('/empty'))])
    expect(await readdir(files)).toEqual([])
  }
  async function fill(files: string): Promise<void> {
    await mkdir(join(files, 'docs', 'deep'), { recursive: true })
    await writeFile(join(files, 'docs', 'a.txt'), 'content'); await writeFile(join(files, 'docs', 'deep', 'b.txt'), 'deep')
  }

  it('FTP with one connection and without copying on the server', async () => {
    const server = await startServer()
    try {
      await fill(server.root)
      const w = open({ login: { username: 'duck', password: 'quack' }, confirm: { ok: true } })
      const state = await w.call('browser.connect', 'w', { ...await w.call('host.create', 'ftp'), hostname: '127.0.0.1', port: server.port })
      expect(state).toMatchObject({ secure: false, workdir: folder('/') })
      expect(w.asked).toContain('login')
      await workout(w, '/', server.root)
      expect(w.asked.filter(k => k === 'login')).toHaveLength(1)
    } finally { await server.stop() }
  })

  it('FTP that was switched to TLS stays encrypted in the bookmark', async () => {
    const server = await startServer({ tls: 'explicit' })
    try {
      const w = open({ login: { username: 'duck', password: 'quack', save: true }, confirm: { ok: true }, certificate: { accept: true, always: false } })
      const bookmark = await w.call('bookmarks.save', { ...await w.call('host.create', 'ftp'), hostname: '127.0.0.1', port: server.port, username: 'duck' })
      expect((await w.call('browser.connect', 'w', bookmark)).secure).toBe(true)
      await until(async () => expect((await w.call('bookmarks.list', 'bookmarks')).map(b => b.protocol)).toEqual(['ftps']))
      const asked = w.asked.filter(k => k === 'login').length
      const [changed] = await w.call('bookmarks.list', 'bookmarks')
      expect((await w.call('browser.connect', 'w', changed!)).secure).toBe(true)
      expect(w.asked.filter(k => k === 'login')).toHaveLength(asked)
      // Without a bookmark nothing is saved.
      await w.call('bookmarks.remove', 'bookmarks', [changed!.uuid])
      await w.call('browser.connect', 'w', { ...bookmark, uuid: '00000000-0000-4000-8000-000000000001' })
      expect(await w.call('bookmarks.list', 'bookmarks')).toEqual([])
    } finally { await server.stop() }
  })

  it('SFTP with a question about the host key', async () => {
    const files = join(root, 'sftp')
    await fill(files)
    const server = await startSftpServer({ root: files, password: 'secret', steps: [['password']] })
    try {
      const w = open({ 'host-key': { accept: true, always: true } })
      const state = await w.call('browser.connect', 'w', { ...await w.call('host.create', 'sftp'), hostname: '127.0.0.1', port: server.port, username: 'user' }, { username: 'user', password: 'secret' })
      expect(state.secure).toBe(true)
      expect(w.asked).toEqual(['host-key'])
      await workout(w, state.workdir.path, files)
      expect(w.asked).toEqual(['host-key'])
    } finally { await server.stop() }
  })
})
