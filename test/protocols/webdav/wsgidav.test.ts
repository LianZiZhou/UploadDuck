import { randomBytes } from 'node:crypto'
import { readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Credentials } from '../../../src/core/contracts/index.ts'
import type { WebDavSession } from '../../../src/protocols/webdav/session.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { hasPython, openSession, startWsgidav } from './servers.ts'
import type { TestServer } from './servers.ts'

const credentials: Credentials = { username: 'tester', password: 's3cret:pass' }

describe.skipIf(!hasPython)('wsgidav', () => {
  for (const [auth, stored] of [['anonymous', { anonymous: true }], ['basic', credentials], ['digest', credentials]] as const) {
    let server: TestServer
    conformance(`webdav (${auth})`, {
      async connect() { server = await startWsgidav(auth, ...(auth === 'digest' ? ['mutable'] : [])); return (await openSession(server.port, { credentials: stored })).session },
      teardown: () => server.stop(),
    })
  }

  describe('login', () => {
    let basic: TestServer, digest: TestServer
    beforeAll(async () => { [basic, digest] = await Promise.all([startWsgidav('basic'), startWsgidav('digest')]) })
    afterAll(async () => { await Promise.all([basic.stop(), digest.stop()]) })

    it('asks again after a wrong password and saves the right one', async () => {
      for (const server of [basic, digest]) {
        const { session, context } = await openSession(server.port, { credentials: { username: 'tester', password: 'wrong' }, answers: [credentials] })
        expect(context.prompts).toHaveLength(1)
        expect(context.prompts[0]!.reason).toMatch(/rejected/)
        expect(context.saved).toEqual([credentials])
        expect(await listAll(session, folder('/'))).toEqual([])
        await session.close()
        expect(JSON.stringify(context.lines)).not.toContain(Buffer.from('tester:s3cret:pass').toString('base64'))
      }
    })
    it('asks for a login only when the server requires one', async () => {
      const { session, context } = await openSession(basic.port, { answers: [credentials] })
      expect(context.prompts[0]!.reason).toMatch(/requires a user name/)
      await session.close()
      await expect(openSession(basic.port)).rejects.toMatchObject({ code: 'login-canceled' })
      await expect(openSession(basic.port, { credentials: { anonymous: true } })).rejects.toMatchObject({ code: 'login-canceled' })
    })
    it('sends names and passwords beyond ASCII', async () => {
      const stored = { username: 'jörg', password: 'grüße' }
      // Only Basic: wsgidav reads the name of a Digest header in another character set than it hashes.
      const { session, context } = await openSession(basic.port, { credentials: stored })
      expect(context.prompts).toEqual([])
      await session.close()
    })
    it('does not send a Basic password in the clear without consent', async () => {
      const server = await startWsgidav('basic')
      await expect(openSession(server.port, { credentials, confirm: false })).rejects.toMatchObject({ code: 'login-canceled' })
      await server.stop()
    })
  })

  describe('features', () => {
    let server: TestServer, s: WebDavSession
    beforeAll(async () => { server = await startWsgidav('basic'); s = (await openSession(server.port, { credentials })).session })
    afterAll(async () => { await s.close(); await server.stop() })
    const put = (path: string, text: string, options = {}) => s.features.write!(file(path), bufferStream(text), { size: Buffer.byteLength(text), ...options })
    const text = async (path: string) => (await readAll(await s.features.read(file(path)))).toString()

    it('stores the original date next to a file and drops it when the file changes', async () => {
      const modified = Date.UTC(2019, 4, 6, 7, 8, 9)
      const result = await put('/dated.txt', 'one', { modified })
      expect(result.attributes.modified).toBe(modified)
      expect((await listAll(s, folder('/'))).find(i => i.name === 'dated.txt')?.attributes.modified).toBe(modified)
      const changed = new Date('2021-03-04T05:06:07Z')
      await utimes(join(server.root, 'dated.txt'), changed, changed)
      expect((await s.features.stat(file('/dated.txt'))).attributes.modified).toBe(changed.getTime())
      expect(await s.features.metadata!.get(file('/dated.txt'))).toEqual({})
    })
    it('edits custom properties', async () => {
      await put('/meta.txt', 'x', { metadata: { author: 'A & B <c>', 'x-1': 'ü' } })
      const { metadata } = s.features
      expect(await metadata!.get(file('/meta.txt'))).toEqual({ author: 'A & B <c>', 'x-1': 'ü' })
      await metadata!.set(file('/meta.txt'), { author: 'changed', '{urn:example}color': 'red' })
      expect(await metadata!.get(file('/meta.txt'))).toEqual({ author: 'changed', '{urn:example}color': 'red' })
      await expect(metadata!.set(file('/meta.txt'), { 'not a name': '1' })).rejects.toMatchObject({ code: 'invalid-argument' })
      await metadata!.set(file('/meta.txt'), {})
      expect(await metadata!.get(file('/meta.txt'))).toEqual({})
    })
    it('locks files against other users', async () => {
      await put('/locked.txt', 'one')
      const token = await s.features.lock!.lock(file('/locked.txt'))
      expect(token).toMatch(/^(opaquelocktoken|urn:uuid):/)
      const { session: other } = await openSession(server.port, { credentials })
      await expect(other.features.write!(file('/locked.txt'), bufferStream('two'), { size: 3 })).rejects.toMatchObject({ code: 'locked' })
      await expect(other.features.lock!.lock(file('/locked.txt'))).rejects.toMatchObject({ code: 'locked' })
      await expect(other.features.delete!.run([file('/locked.txt')])).rejects.toMatchObject({ code: 'locked' })
      await other.features.write!(file('/locked.txt'), bufferStream('three'), { size: 5, lockToken: token })
      await put('/locked.txt', 'four')
      expect(await text('/locked.txt')).toBe('four')
      await s.features.move!.run(file('/locked.txt'), file('/unlocked.txt'))
      await other.features.write!(file('/unlocked.txt'), bufferStream('five'), { size: 4 })
      const again = await s.features.lock!.lock(file('/unlocked.txt'))
      await s.features.lock!.unlock(file('/unlocked.txt'), again)
      await other.features.write!(file('/unlocked.txt'), bufferStream('six'), { size: 3 })
      expect(await text('/unlocked.txt')).toBe('six')
      await other.close()
    })
    it('rejects existing targets unless told to overwrite', async () => {
      await put('/a.txt', 'a'); await put('/b.txt', 'b')
      await s.features.mkdir!(folder('/dir')); await put('/dir/c.txt', 'c')
      for (const feature of [s.features.move!, s.features.copy!]) await expect(feature.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(s.features.mkdir!(folder('/dir'))).rejects.toMatchObject({ code: 'conflict' })
      await expect(put('/missing/parent.txt', 'x')).rejects.toMatchObject({ code: 'conflict' })
      await s.features.copy!.run(folder('/dir'), folder('/dir copy'))
      expect(await text('/dir copy/c.txt')).toBe('c')
      await s.features.copy!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
      expect(await text('/b.txt')).toBe('a')
    })
    it('distinguishes files from folders regardless of the hint', async () => {
      await put('/plain', 'x')
      expect((await s.features.stat(folder('/plain'))).type).toBe('file')
      expect((await s.features.stat(file('/dir'))).type).toBe('directory')
      await expect(listAll(s, folder('/plain'))).rejects.toMatchObject({ code: 'not-found' })
    })
    it('reports the quota and addresses', async () => {
      const quota = await s.features.quota!()
      expect(quota.available).toBeGreaterThan(0)
      const item = await s.features.stat(file('/a.txt'))
      expect(await s.features.urls!(item)).toEqual([{ kind: 'web', url: `http://127.0.0.1:${server.port}/a.txt`, label: 'HTTP URL' }])
    })
    it('refuses to append when the server ignores or rejects it', async () => {
      await put('/part.txt', 'first')
      await expect(put('/part.txt', 'second', { append: true, offset: 5 })).rejects.toMatchObject({ code: 'unsupported' })
    })
    it('transfers large files in parallel', async () => {
      const data = randomBytes(24 * 1024 * 1024)
      await writeFile(join(server.root, 'large.bin'), data)
      const jobs = [0, 1, 2].map(async i => {
        const source = await s.features.read(file('/large.bin'))
        await s.features.write!(file(`/copy${i}.bin`), source, { size: data.length })
        expect((await readFile(join(server.root, `copy${i}.bin`))).equals(data)).toBe(true)
      })
      await Promise.all(jobs)
      expect((await stat(join(server.root, 'large.bin'))).size).toBe(data.length)
    })
    it('stops a download and an upload', async () => {
      const controller = new AbortController()
      const stream = await s.features.read(file('/large.bin'), { signal: controller.signal })
      stream.once('data', () => controller.abort())
      await expect(readAll(stream)).rejects.toMatchObject({ code: 'canceled' })
      const upload = new AbortController()
      const source = await s.features.read(file('/large.bin'))
      source.once('data', () => upload.abort())
      await expect(s.features.write!(file('/stopped.bin'), source, { size: 24 * 1024 * 1024, signal: upload.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(source.destroyed).toBe(true)
      await s.ping()
    })
  })
})
