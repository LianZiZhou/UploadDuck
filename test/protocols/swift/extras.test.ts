import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Session } from '../../../src/core/contracts/index.ts'
import { parseInfo } from '../../../src/protocols/swift/capabilities.ts'
import { signUrl, tempUrlSignature } from '../../../src/protocols/swift/signed.ts'
import { archivePrefix } from '../../../src/protocols/swift/versions.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { SwiftMock } from './server.ts'
import { collect, open, volume } from './support.ts'

let mock: SwiftMock, s: Session
beforeEach(async () => { mock = await SwiftMock.start(); mock.addContainer('c'); s = (await open(mock)).session })
afterEach(async () => { await s.close(); await mock.stop(); expect(mock.violations).toEqual([]) })
const put = (path: string, data: string) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data), exists: true })
const text = async (ref: Parameters<Session['features']['read']>[0]) => (await readAll(await s.features.read(ref))).toString()
const get = (url: string, method = 'GET') => new Promise<{ status: number; body: string }>((resolve, reject) => {
  http.request(url, { method, socketPath: mock.pipes.get(Number(new URL(url).port))! }, async res => resolve({ status: res.statusCode!, body: (await readAll(res)).toString() })).on('error', reject).end()
})

describe('temporary URLs', () => {
  const path = '/v1/AUTH_account/container/object', key = 'mykey'
  // https://docs.openstack.org/swift/latest/middleware.html#tempurl
  it('match the signatures published in the documentation', () => {
    expect(tempUrlSignature({ method: 'GET', expires: 1512508563, path, key, digest: 'sha256' })).toBe('732fcac368abb10c78a4cbe95c3fab7f311584532bf779abd5074e13cbe8b88b')
    expect(tempUrlSignature({ method: 'GET', expires: 1516741234, path, key, digest: 'sha512' })).toBe('sha512:ZrSijn0GyDhsv1ltIj9hWUTrbAeE45NcKXyBaz7aPbSMvROQ4jtYH4nRAmm5ErY2X11Yc1Yhy2OMCyN3yueeXg==')
  })
  it('sign the path from the API version on', () => {
    const options = { method: 'GET', expires: 1512508563, key, digest: 'sha256' } as const
    expect(signUrl(`https://gateway.example.com/swift${path}`, options)).toBe(`https://gateway.example.com/swift${path}?temp_url_sig=732fcac368abb10c78a4cbe95c3fab7f311584532bf779abd5074e13cbe8b88b&temp_url_expires=1512508563`)
  })
  it('download files with every digest and the key of account or container', async () => {
    mock.addObject('c', 'ä b+c.txt', 'signed')
    const [item] = await collect(s.features.list(volume('/c')))
    expect((await s.features.urls!(item!)).map(u => u.kind)).toEqual(['provider'])
    for (const digest of ['sha256', 'sha512', 'sha1']) for (const owner of ['account', 'container']) {
      mock.region().info.tempurl.allowed_digests = [digest]
      mock.region().meta = {}; mock.container('c').meta = {}
      const target = owner === 'account' ? mock.region() : mock.container('c')
      target.meta['temp-url-key'] = `s3cr3t ${digest}%20`
      await s.close(); s = (await open(mock)).session
      const signed = (await s.features.urls!(item!)).filter(u => u.kind === 'signed')
      expect(signed.map(u => u.label)).toContain('Pre-Signed URL (expires in 24 hours)')
      expect(Math.abs(signed[1]!.expires! - Date.now() - 86_400_000)).toBeLessThan(5000)
      for (const { url } of signed) expect(await get(url)).toEqual({ status: 200, body: 'signed' })
      expect((await get(signed[0]!.url, 'DELETE')).status).toBe(401)
      expect((await get(signed[0]!.url.replace('b%2Bc', 'other'))).status).toBe(401)
    }
  })
  it('follow what the server announces', () => {
    expect(parseInfo({ tempurl: {} }).tempUrl).toEqual(['sha1'])
    expect(parseInfo({ tempurl: { allowed_digests: ['sha1', 'sha512', 'md5'] } }).tempUrl).toEqual(['sha512', 'sha1'])
    expect(parseInfo({ swift: { version: '2.1.0' } })).toMatchObject({ sloEtag: false, objectVersioning: false, versionsLocation: false })
    expect(parseInfo({ swift: { version: '2.1.0' } })).not.toHaveProperty('tempUrl')
  })
})

describe('versions', () => {
  it('work with X-Versions-Enabled', async () => {
    const { versioning } = s.features
    expect(await versioning!.config!.get(volume('/c'))).toEqual({ enabled: false })
    expect(await versioning!.versions(file('/c/f'))).toEqual([])
    await versioning!.config!.set(volume('/c'), { enabled: true })
    expect(mock.container('c').versionsEnabled).toBe(true)
    for (const data of ['one', 'two', 'three']) await put('/c/f', data)
    await put('/c/f.other', 'x'); await put('/c/f.other', 'y')
    const versions = await versioning!.versions(file('/c/f'))
    expect(versions).toMatchObject([{ path: '/c/f', attributes: { size: 3, previousVersion: true } }, { path: '/c/f', attributes: { size: 3, previousVersion: true } }])
    expect(await Promise.all(versions.map(v => text(v)))).toEqual(['two', 'one'])
    expect((await s.features.stat(versions[1]!)).attributes).toMatchObject({ size: 3, previousVersion: true })
    await versioning!.revert!(versions[1]!)
    expect(await text(file('/c/f'))).toBe('one')
    await s.features.delete!.run([versions[0]!])
    expect(await Promise.all((await versioning!.versions(file('/c/f'))).map(v => text(v)))).toEqual(['three', 'one'])
    await s.features.delete!.run([file('/c/f')])
    expect((await collect(s.features.list(volume('/c')))).map(i => i.name)).toEqual(['f.other'])
    const all = await collect(s.features.list(volume('/c'), { versions: true }))
    expect(all.filter(i => i.name === 'f').map(i => [i.attributes.deleteMarker, i.attributes.previousVersion, i.versionId !== undefined])).toEqual([[true, true, true], [undefined, true, true], [undefined, true, true], [undefined, true, true]])
    expect(all.filter(i => i.name === 'f.other').map(i => i.attributes.previousVersion)).toEqual([undefined, true])
    await s.features.delete!.run([volume('/c')])
    expect(mock.region().containers.has('c')).toBe(false)
  })
  it('are listed page by page', async () => {
    mock.region().info.swift.container_listing_limit = 2
    await s.close(); s = (await open(mock)).session
    await s.features.versioning!.config!.set(volume('/c'), { enabled: true })
    for (let i = 0; i < 6; i++) await put('/c/f', String(i))
    await put('/c/g', 'x')
    expect(await Promise.all((await s.features.versioning!.versions(file('/c/f'))).map(v => text(v)))).toEqual(['4', '3', '2', '1', '0'])
    const all = await collect(s.features.list(volume('/c'), { versions: true }))
    expect(all.map(i => i.name)).toEqual(['f', 'f', 'f', 'f', 'f', 'f', 'g'])
  })
  it('work with an archive container', async () => {
    delete mock.region().info.object_versioning
    await s.close(); s = (await open(mock)).session
    const { versioning } = s.features
    await versioning!.config!.set(volume('/c'), { enabled: true })
    expect(mock.container('c').versionsLocation).toBe('.c-versions')
    expect(archivePrefix('ü/f')).toBe('004ü/f/')
    for (const data of ['one', 'two', 'three']) await put('/c/ü/f', data)
    const versions = await versioning!.versions(file('/c/ü/f'))
    expect(await Promise.all(versions.map(v => text(v)))).toEqual(['two', 'one'])
    expect(versions[0]).toMatchObject({ path: '/c/ü/f', versionId: expect.stringMatching(/^\.c-versions\/004ü\/f\//) })
    await versioning!.revert!(versions[1]!)
    expect(await text(file('/c/ü/f'))).toBe('one')
    await s.features.delete!.run([versions[0]!])
    expect(await Promise.all((await versioning!.versions(file('/c/ü/f'))).map(v => text(v)))).toEqual(['three', 'one'])
    await versioning!.config!.set(volume('/c'), { enabled: false })
    expect(await versioning!.config!.get(volume('/c'))).toEqual({ enabled: false })
  })
  it('do not bring files back while their container is deleted', async () => {
    mock.addContainer('archive'); mock.container('c').versionsLocation = 'archive'
    for (let i = 0; i < 6; i++) await put('/c/f', `version ${i}`)
    await s.features.delete!.run([volume('/c')])
    expect([...mock.region().containers.keys()]).toEqual(['archive'])
    expect(mock.keys('archive')).toHaveLength(5)
  })
  it('keep the segments that another version needs', async () => {
    await s.features.versioning!.config!.set(volume('/c'), { enabled: true })
    const mp = s.features.multipart!, data = randomBytes(1000)
    const upload = await mp.create(file('/c/f'), { size: 1000 })
    await mp.complete(upload, [await mp.uploadPart(upload, 1, bufferStream(data), { offset: 0, size: 1000 })])
    await put('/c/f', 'small')
    const [large] = await s.features.versioning!.versions(file('/c/f'))
    await s.features.versioning!.revert!(large!)
    expect((await readAll(await s.features.read(file('/c/f')))).equals(data)).toBe(true)
    await s.features.delete!.run([large!])
    expect((await readAll(await s.features.read(file('/c/f')))).equals(data)).toBe(true)
    await s.features.delete!.run([file('/c/f')])
    const [marker, current] = await s.features.versioning!.versions(file('/c/f'))
    expect(marker!.attributes.deleteMarker).toBe(true)
    await s.features.delete!.run([current!])
    expect(mock.keys('.c-segments')).toEqual([])
  })
  it('are not offered when the server announces no support', async () => {
    delete mock.region().info.object_versioning; delete mock.region().info.versioned_writes
    await s.close(); s = (await open(mock)).session
    expect(s.features.versioning).toBeUndefined()
  })
})

describe('Rackspace CDN', () => {
  it('publishes containers and offers their links', async () => {
    await s.close()
    s = (await open(mock, { vendor: 'rackspace', credentials: { username: 'racker', password: 'a00f6f6e4b1c4b0f8a7f0c1d2e3f4a5b' } })).session
    mock.addObject('c', 'a b.txt', 'x')
    const { cdn } = s.features
    const [item] = await collect(s.features.list(volume('/c')))
    const before = await cdn!.read(volume('/c'), 'download')
    expect(before.enabled).toBe(false)
    const after = await cdn!.write(volume('/c'), { ...before, enabled: true, ttl: 3600, indexDocument: 'index.html' })
    expect(after).toMatchObject({ enabled: true, ttl: 3600, indexDocument: 'index.html' })
    expect(mock.container('c').meta['web-index']).toBe('index.html')
    expect((await s.features.urls!(item!)).filter(u => u.kind === 'cdn').map(u => u.url)).toContain(`${after.url}/a%20b.txt`)
    mock.expireTokens()
    await cdn!.purge!(volume('/c'), 'download', [file('/c/a b.txt')])
    expect(mock.region().purged).toEqual(['c/a b.txt'])
  })
})

it('leaves symbolic links to files alone when they are deleted', async () => {
  mock.addObject('c', 'target', 'content'); mock.addObject('c', 'link', '', { symlink: 'c/target' })
  const items = await collect(s.features.list(volume('/c')))
  expect(items.map(i => [i.name, i.type, i.attributes.size])).toEqual([['link', 'file', 7], ['target', 'file', 7]])
  await s.features.delete!.run([file('/c/link')])
  expect(mock.keys('c')).toEqual(['target'])
})
it('pings, closes and refuses work afterwards', async () => {
  await s.ping!()
  await s.close(); await s.close()
  await expect(s.ping!()).rejects.toMatchObject({ name: 'BackendError' })
})
