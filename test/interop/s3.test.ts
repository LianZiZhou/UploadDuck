import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PathRef, Session } from '../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../src/core/util/streams.ts'
import { file, listAll } from '../support/conformance.ts'
import { installed } from './install.ts'
import { startRustfs, startSeaweed, startVersity } from './objects.ts'
import { startRclone } from './rclone.ts'
import { interop } from './scenarios.ts'
import type { Limits } from './scenarios.ts'
import { open, prepare } from './target.ts'
import type { Target } from './target.ts'

const put = (s: Session, path: string, text: string, more = {}) => s.features.write!(file(path), bufferStream(text), { size: Buffer.byteLength(text), ...more })
const text = async (s: Session, ref: PathRef) => (await readAll(await s.features.read(ref))).toString()

/** What only object stores have. */
function objects(name: string, start: () => Promise<Target>, skip: string[] = []): void {
  describe(`${name} objects`, () => {
    let target: Target, s: Session
    beforeAll(async () => { target = await start(); s = (await open(target)).session; await prepare(target, s) }, 60_000)
    afterAll(async () => { await s?.close(); await target?.close() })
    const test = (title: string, fn: () => Promise<void>) => it.skipIf(skip.includes(title))(title, fn, 60_000)

    test('keeps, lists, restores and deletes versions', async () => {
      const volume: PathRef = { path: '/versioned', type: 'volume' }, path = '/versioned/a b+c.txt'
      await s.features.mkdir!(volume)
      const { config, versions, revert } = s.features.versioning!
      expect((await config!.get(volume)).enabled).toBe(false)
      await config!.set(volume, { enabled: true })
      expect((await config!.get(volume)).enabled).toBe(true)
      for (const t of ['one', 'two', 'three']) await put(s, path, t)
      const old = await versions(file(path))
      expect(await Promise.all(old.map(v => text(s, v)))).toEqual(['two', 'one'])
      await revert!(old[1]!)
      expect(await text(s, await s.features.stat(file(path)))).toBe('one')
      await s.features.delete!.run([file(path)])
      await expect(s.features.stat(file(path))).rejects.toMatchObject({ code: 'not-found' })
      const all: PathRef[] = []
      for await (const chunk of s.features.list(volume, { versions: true })) all.push(...chunk)
      expect(all).toHaveLength(5)
      await s.features.delete!.run(all)
      const left: PathRef[] = []
      for await (const chunk of s.features.list(volume, { versions: true })) left.push(...chunk)
      expect(left).toEqual([])
      // Versions would be lost with the bucket, so the user is asked first.
      for (const t of ['four', 'five']) await put(s, path, t)
      const declined = (await open(target, { confirm: false })).session
      await expect(declined.features.delete!.run([volume])).rejects.toMatchObject({ code: 'canceled' })
      await declined.close()
      expect(await versions(file(path))).toHaveLength(1)
      await s.features.delete!.run([volume])
      expect((await listAll(s, { path: '/', type: 'directory' })).map(i => i.name)).not.toContain('versioned')
    })
    test('serves pre-signed addresses', async () => {
      await put(s, '/uploadduck/signed #1 \u00e9+.txt', 'signed')
      const item = await s.features.stat(file('/uploadduck/signed #1 \u00e9+.txt'))
      const signed = (await s.features.urls!(item)).filter(u => u.kind === 'signed')
      expect(signed.length).toBeGreaterThan(0)
      for (const { url } of signed) { const r = await fetch(url); expect([r.status, await r.text()]).toEqual([200, 'signed']) }
      const broken = await fetch(signed[0]!.url.replace(/(Signature=)(.)/, (_, a: string, b: string) => a + (b === '0' ? '1' : '0')))
      expect(broken.status).toBe(403)
      await broken.body?.cancel()
    })
    test('stores metadata and content type', async () => {
      const path = '/uploadduck/meta.txt'
      await put(s, path, 'meta', { contentType: 'text/x-test', metadata: { colour: 'red', 'x-long-name': 'a b' } })
      const { metadata } = s.features
      expect(await metadata!.get(file(path))).toMatchObject({ colour: 'red', 'x-long-name': 'a b', 'Content-Type': 'text/x-test' })
      await metadata!.set(file(path), { colour: 'blue', 'Content-Type': 'text/plain' })
      const changed = await metadata!.get(file(path))
      expect(changed).toMatchObject({ colour: 'blue', 'Content-Type': 'text/plain' })
      expect(changed).not.toHaveProperty('x-long-name')
      expect(await text(s, file(path))).toBe('meta')
    })
    test('encrypts on the server', async () => {
      const path = '/uploadduck/encrypted.txt'
      await put(s, path, 'secret', { encryption: { algorithm: 'AES256' } })
      expect(await s.features.encryption!.get(file(path))).toMatchObject({ algorithm: 'AES256' })
      expect(await text(s, file(path))).toBe('secret')
    })
    test('keeps the original modification date', async () => {
      const path = '/uploadduck/dated.txt', modified = Date.UTC(2020, 1, 29, 12, 34, 56)
      await put(s, path, 'x', { modified })
      expect((await s.features.stat(file(path))).attributes.modified).toBe(modified)
    })
    test('lists and aborts incomplete uploads', async () => {
      const { multipart } = s.features
      const upload = await multipart!.create(file('/uploadduck/pending.bin'), {})
      expect((await multipart!.pending!(file('/uploadduck/pending.bin'))).map(u => u.id)).toEqual([upload.id])
      await multipart!.abort(upload)
      expect(await multipart!.pending!(file('/uploadduck/pending.bin'))).toEqual([])
    })
    test('creates a bucket and deletes it with its contents', async () => {
      const volume: PathRef = { path: '/second-bucket', type: 'volume' }
      await s.features.mkdir!(volume)
      expect((await listAll(s, { path: '/', type: 'directory' })).map(i => i.name).sort()).toContain('second-bucket')
      await put(s, '/second-bucket/x', 'x')
      await s.features.delete!.run([volume])
      expect((await listAll(s, { path: '/', type: 'directory' })).map(i => i.name)).not.toContain('second-bucket')
    })
  })
}
/** Parts of a transfer are 5 MiB, so that a restart hits an upload in parts. */
const STORE: Limits = { virtualFolders: true, many: 1100, preferences: { 's3.upload.multipart.threshold': '10485760', 's3.upload.multipart.size': '5242880' } }

describe.skipIf(!installed('rustfs'))('RustFS', () => {
  interop('RustFS S3', () => startRustfs(), STORE)
  interop('RustFS S3 TLS', () => startRustfs({ tls: true }), STORE)
  objects('RustFS', () => startRustfs())
  it('logs in with a role of its token service', async () => {
    const target = await startRustfs()
    try {
      const role = 'arn:aws:iam::000000000000:role/invented'
      const options = { 's3.sts.endpoint': `http://127.0.0.1:${target.host.port}` }
      const { session, context } = await open({ ...target, descriptor: { ...target.descriptor, roleConfigurable: true }, options }, { host: { role } })
      await prepare(target, session)
      await put(session, '/uploadduck/role.txt', 'role')
      expect(await text(session, file('/uploadduck/role.txt'))).toBe('role')
      // Requests with temporary credentials carry their token.
      expect(context.lines.some(l => /x-amz-security-token/i.test(l.line))).toBe(true)
      await session.close()
    } finally { await target.close() }
  }, 60_000)
})
describe.skipIf(!installed('seaweedfs'))('SeaweedFS', () => {
  interop('SeaweedFS S3', () => startSeaweed(), STORE)
  // Needs a key management service.
  objects('SeaweedFS', () => startSeaweed(), ['encrypts on the server'])
})
describe.skipIf(!installed('versitygw'))('VersityGW', () => {
  interop('VersityGW S3', () => startVersity(), STORE)
  // Answers NotImplemented.
  objects('VersityGW', () => startVersity(), ['encrypts on the server'])
})
describe.skipIf(!installed('rclone'))('rclone', () => {
  interop('rclone S3', () => startRclone('s3'), STORE)
  // Has no versions and ignores encryption.
  objects('rclone', () => startRclone('s3'), ['encrypts on the server', 'keeps, lists, restores and deletes versions'])
})
