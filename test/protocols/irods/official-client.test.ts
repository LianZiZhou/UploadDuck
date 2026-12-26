import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAll } from '../../../src/core/util/streams.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import type { MockOptions } from './mock/server.ts'
import { MockIrods } from './mock/server.ts'
import { HOME, PARALLEL, put, reconnect, start } from './support.ts'

/**
 * The mock is only as good as its author's reading of the documentation. The official client, written by the makers of
 * iRODS, has to get along with it before it may judge our own session.
 */
const python = process.platform === 'win32' ? '.venv-test/Scripts/python.exe' : '.venv-test/bin/python'
const available = existsSync(python) && spawnSync(python, ['-c', 'import irods'], { stdio: 'ignore' }).status === 0
if (!available) console.warn('Skipping the test with the official iRODS client: python-irodsclient is not installed in .venv-test')

const certificate = 'test/protocols/irods/fixtures/cert.pem'
const tls = { cert: readFileSync(certificate, 'utf8'), key: readFileSync('test/protocols/irods/fixtures/key.pem', 'utf8') }

describe.skipIf(!available)('mock server with the official Python client', () => {
  let server: MockIrods | undefined
  afterEach(async () => { await server?.stop(); server = undefined })
  const run = async (options: MockOptions, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    server = await new MockIrods({ lenient: true, ...options }).start()
    const { stdout } = await promisify(execFile)(python, ['test/protocols/irods/official_client.py', JSON.stringify({ port: server.port, ...args })], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    return JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>
  }

  it.each(['5.0.2', '4.3.2', '4.2.11'])('completes the scenario with version %s', async version => {
    const result = await run({ version }, { scheme: 'native', password: 'secret' })
    const underscore = version.startsWith('4.2') ? ' ' : '_'
    expect(result).toMatchObject({
      version: version.split('.').map(Number), roundtrip: true, size: 1_280_000, owner: 'alice', range: true, mismatch: true, modified: 1_500_000_000,
      metadata: [['temperature', '20', 'C']], collection_metadata: [['kind', "it's & <odd>", null]],
      acl: [['alice', 'own', 'rodsuser'], ['bob', `read${underscore}object`, 'rodsuser']], collection_acl: [['alice', 'own'], ['bob', `modify${underscore}object`]],
      inheritance: true, collections: [expect.stringMatching(/\/z$/)], forbidden: true, missing: true, removed: true, wrong_password: true,
    })
    expect(result.checksum).toMatch(/^sha2:/)
    expect(result.chksum).toBe(result.checksum)
    expect(server!.violations).toEqual([])
    expect(server!.calls).toContain('REPLICA_CLOSE')
  }, 60_000)

  it.each([['4.3.2', 'pam_password'], ['4.2.11', 'pam']])('logs in with PAM over TLS on version %s', async (version, scheme) => {
    const result = await run({ version, tls, policy: 'CS_NEG_REQUIRE' }, { scheme, password: 'p;a=s\\s word', certificate, login_only: true })
    expect(result.home).toBe('/tempZone/home/alice')
    expect(server!.tokens.size).toBeGreaterThan(0)
    expect(server!.violations).toEqual([])
  }, 60_000)
})

describe.skipIf(!available)('files exchanged with the official Python client', () => {
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  const exchange = async (server: MockIrods, args: Record<string, unknown>) => {
    const { stdout } = await promisify(execFile)(python, ['test/protocols/irods/official_exchange.py', JSON.stringify({ port: server.port, write: {}, ...args })], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    return JSON.parse(stdout.trim().split('\n').at(-1)!) as { files: Record<string, Record<string, unknown>>; collection_metadata: unknown }
  }
  it.each(['4.2.12', '4.3.2', '5.0.1'])('are the same on both sides with version %s', async version => {
    const server = await start({ version, lenient: true })
    const session = await reconnect(server, PARALLEL)
    // The official client cannot address names with an operator behind an apostrophe.
    const base = `${HOME}/it's 100% _shared_ & "<ü>"`, modified = Date.UTC(2021, 5, 6, 7, 8, 9)
    await session.features.mkdir!(folder(base))
    await session.features.mkdir!(folder(`${base}/sub`))
    const large = randomBytes(1_234_567), names = ["it's", 'a && b', '100%_\\', '<tag>&amp;', ' blank ', '日本 ü']
    await put(session, `${base}/large`, large, { modified, checksum: { algorithm: 'sha256', hash: sha256(large) }, metadata: { "it's [°C]": '<20>' }, acl: { entries: [{ kind: 'user', identifier: 'alice', role: 'own' }, { kind: 'user', identifier: 'carol#otherZone', role: 'read' }] } })
    await put(session, `${base}/empty`, '')
    for (const n of names) await put(session, `${base}/sub/${n}`, n)
    await put(session, `${base}/sub/part`, 'first ')
    await put(session, `${base}/sub/part`, 'second', { append: true, offset: 6 })
    await session.features.move!.run(file(`${base}/sub/part`), file(`${base}/moved`))
    await session.features.metadata!.set(folder(base), { project: 'duck' })
    expect(server.logins).toHaveLength(3)

    const { files, collection_metadata } = await exchange(server, { base, write: { 'from python': 40_000_000, small: 10 } })
    expect(Object.keys(files).sort()).toEqual(['/large', '/empty', '/moved', ...names.map(n => `/sub/${n}`)].sort())
    expect(files['/large']).toEqual({
      sha256: sha256(large), size: large.length, modified: modified / 1000, status: ['1'], checksum: `sha2:${createHash('sha256').update(large).digest('base64')}`, computed: files['/large']!.checksum,
      metadata: [["it's", '<20>', '°C']], acl: [['alice', 'tempZone', 'own'], ['carol', 'otherZone', 'read_object']],
    })
    for (const n of names) expect(files[`/sub/${n}`], n).toMatchObject({ sha256: sha256(Buffer.from(n)), size: Buffer.byteLength(n) })
    expect(files['/empty']).toMatchObject({ size: 0, sha256: sha256(Buffer.alloc(0)) })
    expect(files['/moved']).toMatchObject({ sha256: sha256(Buffer.from('first second')) })
    expect(collection_metadata).toEqual([['project', 'duck', null]])

    const items = (await listAll(session, folder(base))).filter(i => i.name === 'from python' || i.name === 'small')
    expect(items.map(i => i.attributes.size).sort()).toEqual([10, 40_000_000])
    for (const item of items) {
      const hash = sha256(await readAll(await (await reconnect(server)).features.read(item)))
      expect(await session.features.metadata!.get(item)).toEqual({ 'sha256 [hex]': hash })
      expect(item.attributes.checksum).toEqual({ algorithm: 'sha256', hash })
      expect((await session.features.acl!.get(item)).entries).toContainEqual({ kind: 'user', identifier: 'bob', role: 'write' })
    }
  }, 60_000)
  it('are known to be incomplete when the official client dies during an upload', async () => {
    const server = await start({ lenient: true })
    const session = await reconnect(server)
    await session.features.mkdir!(folder(`${HOME}/base`))
    await exchange(server, { base: `${HOME}/base`, interrupt: `${HOME}/torn` })
    await vi.waitFor(() => expect(server.descriptors).toEqual([]))
    const { attributes } = await session.features.stat(file(`${HOME}/torn`))
    expect(attributes).toMatchObject({ custom: { 'irods.status': 'stale' } })
    expect(attributes.size).toBeUndefined()
  }, 60_000)
})
