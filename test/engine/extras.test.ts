import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionContext } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { withSystemTrash } from '../../src/engine/capabilities.ts'
import { createFavicons, iconLinks } from '../../src/engine/favicon.ts'
import { fromNativePath } from '../../src/protocols/local/paths.ts'
import { protocol as local } from '../../src/protocols/local/index.ts'
import { createTestContext, testHost as hostFor } from '../support/context.ts'
import { file, startEngine, testHost, until } from './support.ts'
import type { Harness } from './support.ts'

let root: string
beforeEach(async () => { await mkdir(resolve('.tmp/review-engine'), { recursive: true }); root = await mkdtemp(resolve('.tmp/review-engine/x-')) })
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

describe('icons of web sites', () => {
  const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(20)]), ICO = Buffer.concat([Buffer.from('00000100', 'hex'), Buffer.alloc(20)])
  let server: http.Server, port: number, seen: http.IncomingMessage[]
  let pages: Record<string, { status?: number; headers?: Record<string, string>; body?: string | Buffer; hang?: boolean }>
  beforeEach(async () => {
    seen = []; pages = {}
    server = http.createServer((req, res) => { seen.push(req); const p = pages[req.url!]; if (p?.hang) return; res.writeHead(p ? p.status ?? 200 : 404, p?.headers).end(p?.body) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  afterEach(() => { server.closeAllConnections(); server.close() })
  const icons = () => {
    const context = createTestContext()
    return createFavicons({ directory: join(root, 'Icons'), log: context.log, context: context as Pick<SessionContext, 'connector' | 'options' | 'userAgent'> })
  }
  const site = (path = '/') => `http://127.0.0.1:${port}${path}`
  const png = `data:image/png;base64,${PNG.toString('base64')}`

  it('come from the link of the page, without credentials or cookies', async () => {
    pages['/'] = { headers: { 'set-cookie': 'a=b' }, body: `<html><link rel="stylesheet" href="/x.css"><link rel="icon" type="image/svg+xml" href="/i.svg"><LINK REL='shortcut icon' HREF='/i.png?a=1&amp;b=2'>` }
    pages['/i.png?a=1&b=2'] = { body: PNG }
    expect(await icons()(`http://user:secret@127.0.0.1:${port}/`)).toBe(png)
    expect(seen.map(r => r.url)).toEqual(['/', '/i.png?a=1&b=2'])
    expect(seen.every(r => !r.headers.authorization && !r.headers.cookie)).toBe(true)
  })
  it('come from favicon.ico otherwise, and are kept', async () => {
    pages['/favicon.ico'] = { body: ICO }
    expect(await icons()(site('/sub/'))).toMatch(/^data:image\/x-icon;base64,/)
    expect(await icons()(site('/sub/'))).toMatch(/^data:image\/x-icon;base64,/)
    expect(seen).toHaveLength(2)
  })
  it('are looked for again a day after a failure', async () => {
    expect(await icons()(site())).toBeUndefined()
    const requests = seen.length
    pages['/favicon.ico'] = { body: PNG }
    expect(await icons()(site())).toBeUndefined()
    expect(seen).toHaveLength(requests)
    const [name] = await readdir(join(root, 'Icons'))
    const old = new Date(Date.now() - 25 * 3_600_000)
    await utimes(join(root, 'Icons', name!), old, old)
    expect(await icons()(site())).toBe(png)
  })
  it.each([
    ['a script in an image', { body: '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>' }], ['a web page', { body: '<html>' }], ['too large', { body: Buffer.concat([PNG, Buffer.alloc(101 * 1024)]) }],
    ['a redirect to a file', { status: 302, headers: { location: 'file:///etc/passwd' } }], ['an endless redirect', { status: 302, headers: { location: '/favicon.ico' } }],
  ])('are refused: %s', async (_name, answer) => {
    pages['/favicon.ico'] = answer
    expect(await icons()(site())).toBeUndefined()
    expect(seen.length).toBeLessThanOrEqual(5)
  })
  it('do not wait for a server that never answers', async () => {
    pages['/'] = { hang: true }; pages['/favicon.ico'] = { body: PNG }
    const started = Date.now()
    expect(await icons()(site())).toBe(png)
    expect(Date.now() - started).toBeLessThan(9000)
  }, 15_000)
  it('reads links only from tags that name an icon', () => {
    expect(iconLinks('<link rel=mask-icon href=a.png><link rel=icon href=//cdn.example/b.png><link rel="icon" href="javascript:x">', new URL('https://e.net/x/')).map(String)).toEqual(['https://cdn.example/b.png'])
  })
  it('are switched off with the preference', async () => {
    pages['/favicon.ico'] = { body: PNG }
    const h = await startEngine()
    try {
      const w = h.window(), { uuid } = await w.call('bookmarks.save', testHost({ webUrl: site() })), plain = await w.call('bookmarks.save', testHost())
      await h.preferences.set('bookmark.favicon.download', 'false')
      expect(await w.call('bookmarks.favicon', uuid)).toBeUndefined()
      expect(seen).toEqual([])
      await h.preferences.set('bookmark.favicon.download', 'true')
      expect(await w.call('bookmarks.favicon', uuid)).toBe(png)
      expect(await w.call('bookmarks.favicon', plain.uuid)).toBeUndefined()
    } finally { await h.dispose() }
  })
})

describe('suggestions for a new bookmark', () => {
  it('come from the configuration of the command line clients', async () => {
    const { suggest } = await import('../../src/engine/suggest.ts')
    const { descriptors: [sftp] } = await import('../../src/protocols/sftp/descriptor.ts'), { descriptors: [s3] } = await import('../../src/protocols/s3/descriptor.ts')
    const key = join(root, 'id_work')
    await writeFile(key, 'key')
    await writeFile(join(root, 'config'), `Host work\n  HostName work.example.net\n  User alice\n  Port 2222\n  IdentityFile "${join(root, 'missing')}"\n  IdentityFile "${key}"\n`)
    await writeFile(join(root, 'credentials'), '[default]\naws_access_key_id = AKIADEFAULT\naws_secret_access_key = very-secret\n[Work]\naws_access_key_id = AKIAWORK\naws_secret_access_key = very-secret\n')
    const { options } = createTestContext({ options: { 'ssh.config.file': join(root, 'config'), 's3.aws.directory': root } })
    const ssh = (host = {}) => suggest(hostFor(sftp!, { hostname: 'work', ...host }), sftp!, options), aws = (host = {}) => suggest(hostFor(s3!, { hostname: 's3.amazonaws.com', port: 443, ...host }), s3!, options)
    expect(await ssh()).toEqual({ username: 'alice', port: 2222, identityFile: key })
    expect(await ssh({ username: 'bob', port: 2200, identityFile: '/k' })).toEqual({})
    expect(await ssh({ hostname: 'other' })).toEqual({})
    await writeFile(join(root, 'config'), `IdentityFile "${join(root, 'id_%p')}"\n`)
    await writeFile(join(root, 'id_2200'), 'key')
    expect(await ssh({ port: 2200 })).toEqual({ identityFile: join(root, 'id_2200') })
    expect(await ssh()).toEqual({})
    expect(await aws()).toEqual({ username: 'AKIADEFAULT' })
    expect(await aws({ nickname: 'Work' })).toEqual({ username: 'AKIAWORK' })
    expect(await aws({ username: 'x' })).toEqual({})
    expect(await aws({ hostname: 'minio.example.net' })).toEqual({})
  })
})

it('suggests nothing when the configuration cannot be used, and leaves the error to the connection', async () => {
  const { descriptors: [sftp] } = await import('../../src/protocols/sftp/descriptor.ts')
  const h = await startEngine({ prefs: { 'ssh.config.file': join(root, 'config') } })
  try {
    h.server().descriptor = sftp!
    const w = h.window(), ask = (hostname: string) => w.call('host.suggest', testHost({ protocol: 'sftp', hostname, port: 22, username: '' }))
    await writeFile(join(root, 'config'), 'Host work\n  User alice\n')
    expect(await ask('work')).toEqual({ username: 'alice' })
    await writeFile(join(root, 'config'), 'ProxyCommand nc %h %p\nUser alice\n')
    expect(await ask('a;calc')).toEqual({})
    await writeFile(join(root, 'config'), `Include "${join(root, 'config')}"\nHost work\n  User alice\n`)
    expect(await ask('work')).toEqual({})
  } finally { await h.dispose() }
})

describe('the trash of the system', () => {
  it('takes files that a download replaces', async () => {
    const trashed: string[] = []
    const h = await startEngine({ trash: async path => { trashed.push(await readFile(path, 'utf8')); await rm(path) } })
    try {
      h.server().put('/a.txt', 'new')
      const w = await h.connect(), path = join(h.paths.downloads, 'a.txt')
      await writeFile(path, 'old')
      const { id } = await w.call('transfers.add', { kind: 'download', host: testHost(), exists: 'overwrite', roots: [{ remote: file('/a.txt'), local: path }] })
      await until(() => expect(w.of('transfer.changed').findLast(t => t.id === id)?.state).toBe('complete'))
      expect([trashed, await readFile(path, 'utf8')]).toEqual([['old'], 'new'])
    } finally { await h.dispose() }
  })
  it('may refuse: the old file stays until the new one is complete', async () => {
    const h = await startEngine({ trash: async () => { throw new BackendError('local-io', 'No trash here') } })
    try {
      h.server().put('/a.txt', 'new content')
      const w = await h.connect(), path = join(h.paths.downloads, 'a.txt')
      await writeFile(path, 'old')
      h.window('t', 'transfers').answer(() => 'cancel', () => 'cancel')
      const run = async () => {
        const { id } = await w.call('transfers.add', { kind: 'download', host: testHost(), exists: 'overwrite', roots: [{ remote: file('/a.txt'), local: path }] })
        return until(() => { const t = w.of('transfer.changed').findLast(x => x.id === id); expect(['complete', 'failed']).toContain(t?.state); return t!.state })
      }
      h.server().before = op => { if (op === 'read') throw new BackendError('access-denied') }
      expect(await run()).toBe('failed')
      expect(await readFile(path, 'utf8')).toBe('old')
      h.server().before = undefined
      expect([await run(), await readFile(path, 'utf8')]).toEqual(['complete', 'new content'])
    } finally { await h.dispose() }
  })
  it('takes files that are deleted on the local disk, and nothing is deleted when it refuses', async () => {
    const bin = join(root, 'bin'), path = join(root, 'a b.txt')
    await mkdir(bin); await writeFile(path, 'x')
    const descriptor = local.descriptors[0]!, session = local.createSession(hostFor(descriptor), descriptor, createTestContext())
    let refuse = true
    const { features } = withSystemTrash(session, async p => { if (refuse) throw new BackendError('local-io', 'No trash'); await rename(p, join(bin, 'x')) })
    await session.connect()
    const item = file(fromNativePath(path))
    await expect(features.delete!.trash!([item])).rejects.toMatchObject({ code: 'local-io', path: item.path })
    expect(await readFile(path, 'utf8')).toBe('x')
    refuse = false
    const deleted: string[] = []
    await features.delete!.trash!([item], { onDeleted: i => { deleted.push(i.path) } })
    expect([deleted, await readdir(bin)]).toEqual([[item.path], ['x']])
    await expect(features.delete!.trash!([{ path: '/', type: 'directory' }])).rejects.toMatchObject({ code: 'unsupported' })
    await session.close()
  })
})

it('keeps key and certificate files that were chosen in a login prompt, but nothing secret', async () => {
  const h = await startEngine()
  try {
    h.server().password = 'secret'
    const bookmark = await h.bookmarks.save(testHost()), w = h.window()
    w.answer(() => ({ username: 'alice', password: 'secret', identityFile: '/keys/id', clientCertificate: '/keys/me.p12', clientCertificatePassphrase: 'secret' }))
    await w.call('browser.connect', w.id, bookmark)
    await until(() => expect(h.bookmarks.get(bookmark.uuid)).toMatchObject({ identityFile: '/keys/id', clientCertificate: '/keys/me.p12' }))
    expect(JSON.stringify(h.bookmarks.list())).not.toContain('secret')
  } finally { await h.dispose() }
})
