import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProtocolModule } from '../../../src/core/contracts/index.ts'
import type { KeyPairContainer } from '../../../src/protocols/dracoon/crypto.ts'
import { protocol } from '../../../src/protocols/dracoon/index.ts'
import { harness } from '../../core/transfer/support.ts'
import type { Harness } from '../../core/transfer/support.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { DracoonServer } from './server.ts'

/* Downloads with the real transfer engine, which divides large files into segments where that is safe. */

const SIZE = 12 * 1024 * 1024
const { keyPairs } = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')) as { keyPairs: (KeyPairContainer & { name: string; password: string })[] }
const { privateKeyContainer, publicKeyContainer, password } = keyPairs.find(k => k.name === 'java kp_rsa4096')!

describe('DRACOON downloads', () => {
  const data = randomBytes(SIZE)
  let server: DracoonServer
  let h: Harness
  let target: string
  const descriptor = { ...protocol.descriptors[0]!, secure: false }
  const connect = () => protocol.createSession(testHost(descriptor, { port: server.port }), descriptor, createTestContext({ answers: [{ password }] }))
  const module: ProtocolModule = { ...protocol, descriptors: [descriptor], createSession: connect }
  const run = (path: string) => h.run({ kind: 'download', exists: 'overwrite', roots: [{ remote: file(path), local: target }] })
  const ranges = () => server.requests('GET /v4/downloads/{token}').map(r => r.headers.range)
  const left = () => existsSync(dirname(target)) ? readdirSync(dirname(target)) : []

  beforeEach(async () => {
    server = await new DracoonServer().start()
    server.me.pairs.push({ privateKeyContainer, publicKeyContainer })
    server.room('Room')
    server.room('Secret', { encrypted: true })
    const session = connect()
    await session.connect()
    for (const path of ['/Room/a.bin', '/Secret/a.bin']) await session.features.write!(file(path), bufferStream(data), { size: SIZE })
    await session.close()
    h = harness({ root: resolve('.tmp/review-clouds/downloads'), modules: { a: module }, exclusive: false })
    target = h.local('a.bin')
  })
  afterEach(async () => {
    await h.close()
    await server.stop()
    rmSync(h.root, { recursive: true, force: true })
    expect(server.violations).toEqual([])
  })

  it('reads encrypted files in one piece and others in segments', async () => {
    expect((await run('/Secret/a.bin')).state).toBe('complete')
    expect(readFileSync(target).equals(data)).toBe(true)
    expect(ranges()).toEqual([undefined])
    server.seen = []
    expect((await run('/Room/a.bin')).state).toBe('complete')
    expect(readFileSync(target).equals(data)).toBe(true)
    expect(ranges().length).toBeGreaterThan(1)
  })

  it.each([0, SIZE / 2, SIZE - 1])('never stores an encrypted file with a manipulated byte (at %i)', async position => {
    server.find('/Secret/a.bin')!.content[position]! ^= 1
    expect(await run('/Secret/a.bin')).toMatchObject({ state: 'failed', error: { code: 'checksum-mismatch' } })
    expect(left()).toEqual([])
    // The previous file stays as it is.
    writeFileSync(target, 'previous')
    expect((await run('/Secret/a.bin')).state).toBe('failed')
    expect(readFileSync(target, 'utf8')).toBe('previous')
    expect(left()).toEqual(['a.bin'])
  })

  it('starts over when the connection breaks in the middle of an encrypted file', async () => {
    const { content } = server.find('/Secret/a.bin')!
    let failures = 1
    server.intercept = r => r.path.startsWith('/v4/downloads/') && failures-- > 0 ? { status: 200, raw: content.subarray(0, SIZE / 2), headers: { 'content-length': String(SIZE) }, cut: true } : undefined
    expect((await run('/Secret/a.bin')).state).toBe('complete')
    expect(readFileSync(target).equals(data)).toBe(true)
    expect(ranges()).toEqual([undefined, undefined])
  })

  it('does not mix two versions of a file', async () => {
    const next = randomBytes(SIZE)
    const session = connect()
    await session.connect()
    const { timestampModification: modified } = server.find('/Room/a.bin')!
    let replacing: Promise<unknown> | undefined
    // The new version has the same size and date.
    server.before = async r => { if (r.path.startsWith('/v4/downloads/')) await (replacing ??= session.features.write!(file('/Room/a.bin'), bufferStream(next), { size: SIZE, modified, exists: true })) }
    expect((await run('/Room/a.bin')).state).toBe('complete')
    expect(readFileSync(target).equals(next)).toBe(true)
    await session.close()
  })
})
