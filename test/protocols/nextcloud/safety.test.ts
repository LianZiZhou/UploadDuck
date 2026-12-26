import { createHash, randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Duplex } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { MultipartUpload, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { resolveOAuth } from '../../../src/protocols/nextcloud/oidc.ts'
import { loadSpaces } from '../../../src/protocols/nextcloud/spaces.ts'
import { file, folder } from '../../support/conformance.ts'
import { LOGIN, PASSWORD, startCloud } from './server.ts'
import type { Cloud } from './server.ts'
import { connected, get, MIB, open, put } from './support.ts'
import { hasPython } from './wsgidav.ts'

const MODIFIED = Date.UTC(2021, 4, 6, 7, 8, 9)
const sha1 = (b: Buffer | string) => ({ algorithm: 'sha1' as const, hash: createHash('sha1').update(b).digest('hex') })
const content = async (s: Session, path: string) => readAll(await s.features.read(file(path)))
/** Sends `data` in parts of 5 MiB. */
const sendParts = async (s: Session, upload: MultipartUpload, data: Buffer, from = 1, to = Math.ceil(data.length / (5 * MIB))) => {
  const parts = []
  for (let number = from; number <= to; number++) {
    const offset = (number - 1) * 5 * MIB, part = data.subarray(offset, offset + 5 * MIB)
    parts.push(await s.features.multipart!.uploadPart(upload, number, bufferStream(part), { offset, size: part.length }))
  }
  return parts
}
const stalled = (first: number) => Readable.from((async function* () { yield Buffer.alloc(first); await new Promise(() => {}) })(), { objectMode: false })
/** An aborted upload has to end soon and must leave nothing open. */
const abortsQuickly = async (cloud: Cloud, id: string, sizes: (number | undefined)[]) => {
  const { session, context } = open(cloud, { id })
  const sockets: Duplex[] = [], { connect } = context.connector
  context.connector.connect = async o => { const socket = await connect(o); sockets.push(socket); return socket }
  await session.connect()
  for (const size of sizes) for (const first of [10, 5 * MIB + 10, 16 * MIB + 10].filter(n => n < (size ?? Infinity))) {
    const controller = new AbortController(), source = stalled(first)
    const upload = session.features.write!(file('/stalled.bin'), source, { ...(size !== undefined && { size }), signal: controller.signal })
    setTimeout(() => controller.abort(), 700)
    const start = Date.now()
    await expect(upload).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - start).toBeLessThan(1700)
    expect(source.destroyed).toBe(true)
  }
  await session.close()
  await expect.poll(() => sockets.filter(x => !x.destroyed).length, { timeout: 1000 }).toBe(0)
}

describe.runIf(hasPython)('safety on Nextcloud', () => {
  let cloud: Cloud, s: Session
  const data = randomBytes(11 * MIB)
  beforeAll(async () => { cloud = await startCloud({ kind: 'nextcloud' }); s = await connected(cloud) })
  afterAll(async () => { await s?.close(); await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.clearFaults() })
  const isMove = (r: { method: string }) => r.method === 'MOVE'

  it('recognises an assembled file without knowing its date', async () => {
    const upload = await s.features.multipart!.create(file('/undated.bin'), { size: data.length })
    const parts = await sendParts(s, upload, data)
    cloud.fault(isMove, { late: true })
    expect((await s.features.multipart!.complete(upload, parts)).attributes.size).toBe(data.length)
    expect((await content(s, '/undated.bin')).equals(data)).toBe(true)
  })
  it('waits until the file is assembled instead of trusting an older one of the same size and date', async () => {
    const old = randomBytes(data.length)
    await writeFile(join(cloud.files, 'twin.bin'), old)
    await s.features.timestamps!.set(file('/twin.bin'), { modified: MODIFIED })
    const upload = await s.features.multipart!.create(file('/twin.bin'), { size: data.length, modified: MODIFIED })
    const parts = await sendParts(s, upload, data)
    cloud.fault(isMove, { status: 504 })
    let done = false
    const result = s.features.multipart!.complete(upload, parts).finally(() => { done = true })
    await new Promise(r => setTimeout(r, 1500))
    expect(done).toBe(false)
    // The server finishes on its own.
    const sent = cloud.log.find(isMove)!
    await fetch(`${cloud.origin}${encodeURI(sent.path)}`, {
      method: 'MOVE', headers: { authorization: 'Basic ' + Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64'), destination: String(sent.headers.destination), overwrite: 'T', 'x-oc-mtime': String(MODIFIED / 1000) },
    })
    expect((await result).attributes).toMatchObject({ size: data.length, modified: MODIFIED })
    expect((await content(s, '/twin.bin')).equals(data)).toBe(true)
  }, 20_000)
  it('only offers unfinished uploads of the same version of a file', async () => {
    const { multipart } = s.features
    const upload = await multipart!.create(file('/version.bin'), { size: data.length, modified: MODIFIED })
    const pending = async (options: object) => (await multipart!.pending!(file('/version.bin'), options)).map(u => u.id)
    expect(await pending({})).toEqual([upload.id])
    expect(await pending({ size: data.length, modified: MODIFIED + 400 })).toEqual([upload.id])
    expect(await pending({ size: data.length, modified: MODIFIED + 5000 })).toEqual([])
    expect(await pending({ size: data.length + 1, modified: MODIFIED })).toEqual([])
    await multipart!.abort(upload)
  })
  it('notices a source of another size', async () => {
    for (const size of [data.length - 1000, data.length + 1000]) await expect(s.features.write!(file('/changed.bin'), bufferStream(data), { size })).rejects.toMatchObject({ code: 'local-io' })
    await expect(s.features.stat(file('/changed.bin'))).rejects.toMatchObject({ code: 'not-found' })
    expect(cloud.uploads.size).toBe(0)
  })
  it('uploads files from the first days of 1970', async () => {
    // `MtimeSanitizer` of the server refuses dates up to the end of the first day.
    for (const modified of [0, -1000, 86_400_000]) {
      await put(s, '/epoch.txt', 'x', { modified, created: modified })
      const { headers } = cloud.log.findLast(r => r.method === 'PUT')!
      expect([headers['x-oc-mtime'], headers['x-oc-ctime']]).toEqual([undefined, undefined])
    }
  })
  it('ends a canceled upload within a second', () => abortsQuickly(cloud, 'nextcloud', [500_000, 30 * MIB, undefined]), 60_000)
  it('takes a file called remote.php for a file', async () => {
    // E.g. the backup of a Nextcloud server.
    const session = await connected(cloud, { host: { defaultPath: '/remote.php/webdav' } })
    await session.features.mkdir!(folder('/backup')); await session.features.mkdir!(folder('/backup/remote.php')); await session.features.mkdir!(folder('/backup/remote.php/webdav'))
    await session.features.mkdir!(folder('/www'))
    await put(session, '/webdav.txt', 'mine')
    for (const path of ['/www/remote.php', '/remote.php', '/backup/remote.php/webdav/webdav.txt']) {
      await put(session, path, path)
      expect(await get(session, file(path))).toBe(path)
      expect((await session.features.stat(file(path))).type).toBe('file')
      await session.features.delete!.run([file(path)])
    }
    expect(await get(session, file('/remote.php/webdav/webdav.txt'))).toBe('mine')
    await session.close()
  })
  it('keeps both files when an item is restored whose name is taken', async () => {
    await put(s, '/both.txt', 'old')
    await s.features.delete!.run([file('/both.txt')])
    await put(s, '/both.txt', 'new')
    const trashed = []
    for await (const items of s.features.list(folder('/'), { versions: true })) trashed.push(...items.filter(i => i.attributes.trashed && i.name === 'both.txt'))
    await s.features.versioning!.revert!(trashed[0]!)
    expect([await get(s, file('/both.txt')), await get(s, file('/both (restored).txt'))]).toEqual(['new', 'old'])
  })
  it('knows that an item was restored although the answer was lost', async () => {
    await put(s, '/back.txt', 'back')
    await s.features.delete!.run([file('/back.txt')])
    const trashed = []
    for await (const items of s.features.list(folder('/'), { versions: true })) trashed.push(...items.filter(i => i.attributes.trashed && i.name === 'back.txt'))
    cloud.fault(isMove, { late: true })
    await s.features.versioning!.revert!(trashed[0]!)
    expect(await get(s, file('/back.txt'))).toBe('back')
  })
})

describe.runIf(hasPython)('safety on ownCloud Server', () => {
  let cloud: Cloud, s: Session
  beforeAll(async () => { cloud = await startCloud({ kind: 'owncloud' }); s = await connected(cloud, { id: 'owncloud' }) })
  afterAll(async () => { await s?.close(); await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.clearFaults() })

  it('does not restore a version over another file that took the name', async () => {
    await put(s, '/report.txt', 'first', { modified: MODIFIED })
    await put(s, '/report.txt', 'second', { modified: MODIFIED + 60_000 })
    const [version] = await s.features.versioning!.versions(file('/report.txt'))
    await s.features.move!.run(file('/report.txt'), file('/report-2020.txt'))
    await put(s, '/report.txt', 'unrelated')
    await expect(s.features.versioning!.revert!(version!)).rejects.toMatchObject({ code: 'conflict' })
    expect(cloud.log.some(r => r.method === 'COPY')).toBe(false)
    expect(await get(s, file('/report.txt'))).toBe('unrelated')
  })
  it('copies folders, stores metadata and creates upload links', async () => {
    await s.features.mkdir!(folder('/tree')); await s.features.mkdir!(folder('/tree/sub')); await put(s, '/tree/sub/x.txt', 'x')
    await s.features.copy!.run(folder('/tree'), folder('/tree copy'))
    expect(await get(s, file('/tree copy/sub/x.txt'))).toBe('x')
    await s.features.metadata!.set(file('/tree/sub/x.txt'), { Project: 'Duck' })
    expect(await s.features.metadata!.get(file('/tree/sub/x.txt'))).toEqual({ Project: 'Duck' })
    expect((await s.features.share!.upload!.create(folder('/tree'))).url).toMatch(/\/s\/tok\d+$/)
    expect([...cloud.shares.values()].at(-1)).toMatchObject({ share_type: 3, permissions: 4, path: '/tree' })
  })
  it('presents its lock when a large file is assembled', async () => {
    await put(s, '/big-locked.bin', 'x')
    const token = await s.features.lock!.lock(file('/big-locked.bin'))
    const data = randomBytes(11 * MIB)
    await put(s, '/big-locked.bin', data)
    expect(cloud.log.find(r => r.method === 'MOVE')?.headers.if).toBe(`<${cloud.origin}/remote.php/dav/files/alice%20smith/big-locked.bin> (<${token}>)`)
    await s.features.lock!.unlock(file('/big-locked.bin'), token)
  })
})

describe.runIf(hasPython)('safety on Infinite Scale', () => {
  let cloud: Cloud, s: Session
  const data = randomBytes(11 * MIB)
  beforeAll(async () => { cloud = await startCloud({ kind: 'ocis' }); s = await connected(cloud, { id: 'owncloud' }) })
  afterAll(async () => { await s?.close(); await cloud?.close() })
  beforeEach(() => { cloud.take(); cloud.clearFaults() })
  const last = async (upload: MultipartUpload) => (await sendParts(s, upload, data, 3, 3))[0]!

  it('recognises a complete file when the last answer was lost', async () => {
    const upload = await s.features.multipart!.create(file('/Personal/lost.bin'), { size: data.length, modified: MODIFIED, checksum: sha1(data) })
    const parts = await sendParts(s, upload, data, 1, 2)
    cloud.fault(r => r.method === 'PATCH', { late: true })
    await expect(last(upload)).rejects.toMatchObject({ retriable: true })
    cloud.take()
    parts.push(await last(upload))
    expect(cloud.log.some(r => r.method === 'PATCH' || r.method === 'POST')).toBe(false)
    expect((await s.features.multipart!.complete(upload, parts)).attributes.size).toBe(data.length)
    expect((await content(s, '/Personal/lost.bin')).equals(data)).toBe(true)
  })
  it('does not take another file for the lost one', async () => {
    await put(s, '/Personal/other.bin', randomBytes(data.length), { modified: MODIFIED })
    const upload = await s.features.multipart!.create(file('/Personal/other.bin'), { size: data.length, modified: MODIFIED, checksum: sha1(data) })
    await sendParts(s, upload, data, 1, 2)
    cloud.fault(r => r.method === 'PATCH', { status: 504 })
    await expect(last(upload)).rejects.toMatchObject({ retriable: true })
    cloud.tus.clear()
    await expect(last(upload)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('presents a lock when it begins an upload', async () => {
    await put(s, '/Personal/locked.bin', 'x')
    await s.features.multipart!.create(file('/Personal/locked.bin'), { size: data.length, lockToken: 'urn:uuid:1' })
    expect(cloud.log.find(r => r.method === 'POST')?.headers.if).toBe('(<urn:uuid:1>)')
  })
  it('ends a canceled upload within a second', () => abortsQuickly(cloud, 'owncloud', [30 * MIB, undefined]), 60_000)
  it('keeps the address of an upload, which contains a token, out of errors', async () => {
    const upload = await s.features.multipart!.create(file('/Personal/secret.bin'), { size: data.length })
    const token = 'eyJhbGciOiJIUzI1NiJ9.eyJ0Ijoic2VjcmV0In0.c2lnbmF0dXJl'
    const moved = { ...upload, state: { ...upload.state!, url: `${cloud.origin}/data/${token}` } }
    cloud.fault(r => r.path.startsWith('/data/'), { status: 418 })
    const error = await s.features.multipart!.listParts!(moved).catch(e => e)
    expect(JSON.stringify(error)).not.toContain(token)
  })
})

describe('answers of a hostile server', () => {
  const reply = (...answers: unknown[]) => ({ urls: [] as string[], async serve(use: (client: Parameters<typeof loadSpaces>[0], origin: string) => Promise<unknown>) {
    const server = http.createServer((req, res) => { this.urls.push(req.url!); res.end(JSON.stringify(answers[Math.min(this.urls.length, answers.length) - 1])) })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const request = async ({ url }: { url: string | URL }) => { const { pathname, search } = new URL(url, origin); const r = await fetch(origin + pathname + search); return { ok: r.ok, status: r.status, text: () => r.text(), json: () => r.json(), discard: async () => {} } as never }
    try { return await use({ request: request as never, send: request as never }, origin) } finally { server.closeAllConnections(); server.close() }
  } })
  it('does not follow an endless list of spaces', async () => {
    const answer = reply({ value: [], '@odata.nextLink': '/graph/v1.0/me/drives?page=2' })
    await expect(answer.serve(client => loadSpaces(client, ''))).rejects.toMatchObject({ code: 'interoperability' })
  }, 20_000)
  it('ignores spaces whose name or address cannot be used', async () => {
    const drive = (name: string, path: string) => ({ id: name + path, name, driveType: 'project', root: { webDavUrl: `https://host${path}` } })
    const spaces = await reply({ value: [drive('..', '/dav/a'), drive('.', '/dav/b'), drive('Broken', '/dav/%zz'), drive('Good', '/dav/g%20d')] }).serve(client => loadSpaces(client, ''))
    expect(spaces).toMatchObject({ projects: expect.arrayContaining([expect.objectContaining({ name: 'Good', root: '/dav/g d' })]) })
    expect((spaces as { projects: { name: string }[] }).projects.some(p => /^\.+$/.test(p.name))).toBe(false)
  })
  it('only opens web pages for the login', async () => {
    const config = { authorizationUrl: '', tokenUrl: '', scopes: ['openid'], redirectUri: 'http://127.0.0.1:0/' }
    const provider = { authorization_endpoint: 'ms-settings:privacy', token_endpoint: 'http://127.0.0.1/token' }
    await expect(reply({ links: [] }, provider).serve((client, origin) => resolveOAuth(client, origin, config))).rejects.toMatchObject({ name: 'BackendError' })
    const plain = reply({ links: [{ rel: 'http://openid.net/specs/connect/1.0/issuer', href: 'http://idp.example.net' }] })
    await expect(plain.serve(client => resolveOAuth(client, 'https://cloud.example.net', config))).rejects.toMatchObject({ code: 'ssl-failure' })
  })
})
