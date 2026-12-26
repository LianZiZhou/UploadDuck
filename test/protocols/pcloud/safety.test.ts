import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { createOAuthService, createOAuthState } from '../../../src/core/auth/oauth.ts'
import type { Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/pcloud/index.ts'
import { testCredentials, testLogger, testPreferences, testPrompts } from '../../core/auth/support.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { PCloudMock } from './mock.ts'

const descriptor = protocol.descriptors[0]!
let mock: PCloudMock
let s: Session
let uuid = 0

async function open(options: TestContextOptions = {}, region: 'us' | 'eu' = 'us'): Promise<void> {
  mock = await new PCloudMock(region).start()
  const credentials = { username: mock.email, password: mock.password }
  s = protocol.createSession(testHost(descriptor, { uuid: `safety-${uuid++}`, hostname: descriptor.defaultHostname! }), descriptor, createTestContext({ connector: mock.connector, credentials, options: { 'connection.retry': '1' }, ...options }))
}
async function start(options?: TestContextOptions): Promise<void> { await open(options); await s.connect() }
afterEach(async () => { await s.close(); await mock.stop(); expect(mock.violations).toEqual([]) })
const names = async (path: string) => (await listAll(s, folder(path))).map(i => i.name).sort()
const text = async (path: string) => (await readAll(await s.features.read(file(path)))).toString()
const count = (method: string) => mock.requests.filter(r => r.method === method).length
async function until(condition: () => boolean): Promise<void> { for (let i = 0; i < 100 && !condition(); i++) await delay(10); expect(condition()).toBe(true) }

describe('pCloud safety', () => {
  describe('replacing a folder', () => {
    const setup = async () => { await start(); for (const p of ['/x', '/y']) { mock.add(p); mock.add(`${p}/only${p.slice(1)}`, p) } }

    it('keeps it when the other one cannot be moved', async () => {
      await setup()
      const id = mock.find('/x', true)!.id
      mock.intercept = (method, q) => method === 'renamefolder' && (q.folderid === id || q.path === '/x') && !mock.find('/y', true) ? 2023 : undefined
      await expect(s.features.move!.run(folder('/x'), folder('/y'), { overwrite: true })).rejects.toMatchObject({ code: 'unsupported' })
      expect(await names('/')).toEqual(['x', 'y'])
      expect(await names('/y')).toEqual(['onlyy'])
    })
    it('does not delete the moved folder when an answer gets lost', async () => {
      await setup()
      for (const lost of [1, 2]) {
        mock.lost.push(...Array<string>(lost).fill('renamefolder'))
        const source = await s.features.stat(folder('/x'))
        await s.features.move!.run(source, folder('/y'), { overwrite: true })
        expect(await names('/')).toEqual(['y'])
        expect(await names('/y')).toEqual(['onlyx'])
        await s.features.move!.run(folder('/y'), folder('/x'))
        mock.add('/y')
      }
    })
    it('is refused when it contains the other one', async () => {
      await setup()
      mock.add('/x/inner'); mock.add('/x/inner/f', 'x')
      for (const feature of [s.features.move!, s.features.copy!]) await expect(feature.run(folder('/x/inner'), folder('/x'), { overwrite: true })).rejects.toMatchObject({ code: 'invalid-argument' })
      expect(await names('/x')).toEqual(['inner', 'onlyx'])
    })
  })

  it('recognises what a request has done although the answer got lost', async () => {
    await start()
    mock.add('/a', 'a'); mock.add('/c', 'c'); mock.add('/d'); mock.add('/d/f', 'x')
    mock.lost.push('renamefile')
    expect(await s.features.move!.run(file('/a'), file('/b'))).toMatchObject({ path: '/b', name: 'b' })
    expect(await text('/b')).toBe('a')
    mock.lost.push('deletefile')
    await s.features.delete!.run([file('/b')])
    mock.lost.push('deletefolderrecursive')
    await s.features.delete!.run([folder('/d')])
    expect(await names('/')).toEqual(['c'])
    expect(mock.root.children.map(c => c.name)).toEqual(['c'])
    await expect(s.features.delete!.run([file('/b')])).rejects.toMatchObject({ code: 'not-found' })
    const data = randomBytes(9_000_000)
    mock.lost.push('upload_save')
    const { ref } = await s.features.write!(file('/big'), bufferStream(data), {})
    expect(ref.fileId).toBe(mock.find('/big')!.id)
    expect(count('upload_create')).toBe(1)
  })

  it('does not write the content of a file that was renamed over the one with its old name', async () => {
    await start()
    const node = mock.add('/a', 'renamed')
    const item = await s.features.stat(file('/a'))
    node.name = 'b'
    mock.add('/a', 'other')
    await s.features.timestamps!.set(item, { modified: 1e12 })
    expect([await text('/a'), await text('/b')]).toEqual(['other', 'renamed'])
    expect(node.modified).toBe(1e9)
  })

  it('never touches the trash as a whole', async () => {
    await start()
    mock.add('/a', 'x')
    await s.features.delete!.trash!([file('/a')])
    for (const ref of [{ ...file('/a'), versionId: 'trash' }, { ...folder('/a'), versionId: 'trash' }, { ...folder('/'), versionId: 'trash', fileId: '0' }]) {
      await expect(s.features.delete!.run([ref])).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.versioning!.revert!(ref)).rejects.toMatchObject({ name: 'BackendError' })
    }
    expect(mock.requests.filter(r => ['trash_clear', 'trash_restore'].includes(r.method) && !r.query.fileid && (!r.query.folderid || r.query.folderid === '0'))).toEqual([])
  })

  describe('uploads', () => {
    it.each([['more', 5], ['less', -5]])('refuses a source with %s data than announced', async (_what, difference) => {
      await start()
      mock.add('/f', 'old')
      const started = Date.now()
      await expect(s.features.write!(file('/f'), Readable.from([Buffer.alloc(50_000), Buffer.alloc(50_000 + difference)]), { size: 100_000 })).rejects.toMatchObject({ code: 'interoperability' })
      expect(Date.now() - started).toBeLessThan(2000)
      await until(() => mock.stalled.size === 0)
      expect(await text('/f')).toBe('old')
      const { multipart } = s.features
      const upload = await multipart!.create(file('/f'), { size: 100_000 })
      await expect(multipart!.uploadPart(upload, 1, Readable.from([Buffer.alloc(100_000 + difference)]), { offset: 0, size: 100_000 })).rejects.toMatchObject({ code: 'interoperability' })
    })
    it('starts again when the server has forgotten the upload', async () => {
      await start()
      const { multipart } = s.features
      const upload = await multipart!.create(file('/f'), { size: 3 })
      mock.intercept = method => method.startsWith('upload_') ? 1900 : undefined
      await expect(multipart!.uploadPart(upload, 1, bufferStream('abc'), { offset: 0, size: 3 })).rejects.toMatchObject({ code: 'not-found' })
      await expect(multipart!.complete(upload, [{ number: 1, size: 3 }])).rejects.toMatchObject({ code: 'not-found' })
    }, 30_000)
    it('replaces nothing when the content is wrong', async () => {
      await start()
      mock.add('/f', 'old')
      const { multipart } = s.features
      const upload = await multipart!.create(file('/f'), { size: 3, checksum: { algorithm: 'sha1', hash: createHash('sha1').update('abc').digest('hex') } })
      const part = await multipart!.uploadPart(upload, 1, bufferStream('abd'), { offset: 0, size: 3 })
      await expect(multipart!.complete(upload, [part])).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(await text('/f')).toBe('old')
    })
  })

  describe('stalled transfers', () => {
    const silent = () => { const source = new Readable({ read() { /* nothing more comes */ } }); source.push(Buffer.alloc(1000)); return source }
    const quickly = async (action: Promise<unknown>) => { const started = Date.now(); await expect(action).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' }); expect(Date.now() - started).toBeLessThan(1000) }

    it('end with an abort or when the reader stops', async () => {
      await start()
      mock.add('/big', 'x'.repeat(100_000))
      mock.stallDownloads = true
      await quickly(s.features.read(file('/big'), { signal: AbortSignal.timeout(300) }).then(readAll))
      await until(() => mock.stalled.size === 0)
      const stream = await s.features.read(file('/big'))
      for await (const _ of stream) break
      await until(() => mock.stalled.size === 0)
    })
    it.each([5000, undefined, 100_000_000])('end while the source of %s bytes is silent', async size => {
      await start()
      const source = silent()
      await quickly(s.features.write!(file('/f'), source, { ...(size && { size }), signal: AbortSignal.timeout(300) }))
      expect(source.destroyed).toBe(true)
      await until(() => mock.stalled.size === 0)
      expect(mock.find('/f')).toBeUndefined()
    })
  })

  it('finds the region of accounts that pCloud reports as located elsewhere', async () => {
    await open({}, 'eu')
    mock.intercept = (method, q) => method === 'userinfo' && q.username && mock.requests.at(-1)!.host === 'api.pcloud.com' ? 2321 : undefined
    await s.connect()
    expect(mock.requests.at(-1)!.host).toBe('eapi.pcloud.com')
  })

  it('sends the same redirect address in the authorization and in the token request', async () => {
    await open({}, 'eu')
    const log = testLogger(), credentials = testCredentials(), preferences = testPreferences({ 'pcloud.oauth.clientid': 'my-app', 'pcloud.oauth.clientsecret': 'my secret' })
    const opened: URL[] = []
    /** The page of pCloud: names the region of the account when it returns to the application. */
    const openExternal = async (url: string) => {
      opened.push(new URL(url))
      const { searchParams: q } = opened[0]!
      http.get(`${q.get('redirect_uri')}?code=the-code&state=${encodeURIComponent(q.get('state')!)}&locationid=2&hostname=eapi.pcloud.com`, { agent: false }, r => r.resume())
    }
    const context = createTestContext({ connector: mock.connector })
    const oauth = createOAuthService({ context: { ...context, log }, prompts: testPrompts(), platform: { openExternal }, preferences, state: createOAuthState({ credentials, preferences, log }) })
    s = protocol.createSession(testHost(descriptor, { uuid: 'oauth', hostname: descriptor.defaultHostname! }), descriptor, { ...context, oauth })
    await s.connect()
    expect(opened).toHaveLength(1)
    expect(opened[0]!.origin + opened[0]!.pathname).toBe('https://my.pcloud.com/oauth2/authorize')
    expect(opened[0]!.search).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A38927%2Fcallback')
    expect(Object.fromEntries(opened[0]!.searchParams)).toMatchObject({ client_id: 'my-app', response_type: 'code', redirect_uri: 'http://127.0.0.1:38927/callback' })
    const token = mock.requests.find(r => r.method === 'oauth2_token')!
    expect(token.host).toBe('eapi.pcloud.com')
    expect({ ...token.query, ...token.form }).toMatchObject({ client_id: 'my-app', client_secret: 'my secret', code: 'the-code', redirect_uri: 'http://127.0.0.1:38927/callback' })
    expect(JSON.stringify(context.lines) + log.text()).not.toMatch(/my.secret|the-code|test-token/)
  })
})
