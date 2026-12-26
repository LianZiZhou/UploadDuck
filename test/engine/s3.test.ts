import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, Session, SessionFeatures } from '../../src/core/contracts/index.ts'
import { createAppPaths } from '../../src/core/preferences/index.ts'
import { readAll } from '../../src/core/util/streams.ts'
import { createEngine } from '../../src/engine/engine.ts'
import type { Engine } from '../../src/engine/engine.ts'
import { createServices } from '../../src/engine/services.ts'
import type { EngineEvents, EngineMethods, PromptRequest } from '../../src/shared/api.ts'
import { createRpcClient, portPair } from '../../src/shared/rpc.ts'
import { protocol } from '../../src/protocols/s3/index.ts'
import { listAll } from '../support/conformance.ts'
import { available, connect as connectS3, KEYS, plain, startPeer } from '../protocols/s3/peer.ts'
import type { Peer } from '../protocols/s3/peer.ts'
import { FakeCredentials } from './support.ts'

/** Vaults on a real object store (moto), which has no operation for folders. */
let peer: Peer, root: string, engine: Engine, store: Session, features: SessionFeatures
let limits: (f: SessionFeatures) => SessionFeatures
const folder = (path: string): PathRef => ({ path, type: 'directory' }), file = (path: string): PathRef => ({ path, type: 'file' })
/** Every test has a bucket of its own, so that one that fails leaves nothing in the way of the next. */
let B = '', buckets = 0
/** Questions that a test did not expect. */
let unexpected: string[] = []

describe.skipIf(!available)('vaults on S3', () => {
  beforeAll(async () => { peer = await startPeer(); store = await connectS3(peer.port, { descriptor: plain }); features = store.features })
  afterAll(async () => { await store?.close(); await peer?.stop() })
  beforeEach(async () => {
    await mkdir(resolve('.tmp/review-engine'), { recursive: true })
    root = await mkdtemp(resolve('.tmp/review-engine/s3-'))
    limits = f => f
    unexpected = []
    B = `/vaults-${++buckets}`
    await features.mkdir!({ path: B, type: 'volume' })
    const sub = (name: string) => join(root, name)
    const paths = createAppPaths({ support: root, bookmarks: sub('Bookmarks'), history: sub('History'), profiles: sub('Profiles'), sessions: sub('Sessions'), transfers: sub('Transfers'), logs: sub('Logs'), temp: sub('Temp'), downloads: sub('Downloads') })
    const services = await createServices(paths, { openExternal: async () => {}, notify() {}, resolveSystemProxy: async () => 'DIRECT', setProgress() {} })
    for (const [k, v] of Object.entries({ 'rendezvous.enable': 'false', 's3.aws.directory': sub('no-aws') })) await services.preferences.set(k, v)
    const module = { ...protocol, createSession: (...a: Parameters<typeof protocol.createSession>) => { const s = protocol.createSession(...a); return new Proxy(s, { get: (t, k) => { const v = Reflect.get(t, k, t) as unknown; return k === 'features' ? limits(v as SessionFeatures) : typeof v === 'function' ? v.bind(t) : v } }) } }
    const profiles = Object.assign(Object.create(services.profiles) as typeof services.profiles, { find: () => plain, module: async () => module })
    engine = await createEngine({ ...services, profiles, credentials: new FakeCredentials() })
  })
  afterEach(async () => {
    await engine.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    expect(unexpected).toEqual([])
  })

  function open(id: string) {
    const [local, remote] = portPair()
    engine.connectWindow(remote, id, 'browser')
    const client = createRpcClient<EngineMethods, EngineEvents>(local)
    const prompts: PromptRequest[] = [], answers: unknown[] = [], unreadable: string[] = []
    client.on('browser.message', m => { if (m.message.includes('could not be read')) unreadable.push(m.message) })
    client.on('prompt', p => {
      prompts.push(p)
      if (p.kind !== 'text' && !answers.length) unexpected.push('message' in p ? p.message : p.kind)
      void client.call('prompt.respond', p.id, (p.kind === 'text' ? { value: 'correct', save: false } : answers.shift() ?? { ok: false }) as never)
    })
    return { ...client, prompts, answers, unreadable, id, connect: () => client.call('browser.connect', id, { uuid: id, protocol: 's3', vendor: 'test', hostname: '127.0.0.1', port: peer.port, username: KEYS.username! }, KEYS) }
  }
  /** All objects below a folder with their contents, read by a session that knows nothing about vaults. */
  async function objects(path: string): Promise<Record<string, string>> {
    const found: Record<string, string> = {}
    // A folder without objects does not exist. Everything else is a failure of this test.
    for (const i of await listAll(store, folder(path)).catch((e: { code?: string }) => { if (e.code === 'not-found') return []; throw e })) {
      if (i.type === 'file') found[i.path.slice(path.length)] = (await readAll(await features.read(i))).toString('base64')
      else for (const [k, v] of Object.entries(await objects(i.path))) found[i.path.slice(path.length) + k] = v
    }
    return found
  }
  const LONG = `${'long '.repeat(40)}.txt`
  /** A vault with a file, a nested one, an empty file and one with a long name. */
  async function fill(w: ReturnType<typeof open>, at: string): Promise<void> {
    await w.call('files.mkvault', w.id, folder(B), at, { passphrase: 'correct' })
    const { bufferStream } = await import('../../src/core/util/streams.ts')
    for (const [name, text] of [['a.txt', 'clear text'], ['d/b.txt', 'more clear text'], [`d/${LONG}`, 'long'], ['empty', '']]) await features.write!(file(`${B}/src/${name}`), bufferStream(text!), { size: text!.length })
    for (const i of await w.call('browser.list', w.id, folder(`${B}/src`))) await w.call('files.move', w.id, [i], folder(`${B}/${at}`))
  }
  const contents = async (w: ReturnType<typeof open>, at: string) => {
    const text = async (path: string) => readFile(await w.call('files.preview', w.id, file(path)), 'utf8')
    const names = async (path: string) => (await w.call('browser.list', w.id, folder(path))).map(i => i.name).sort()
    // The folder of the vault comes first, which opens it. Before that, `d` is the folder with the encrypted files.
    return [await names(at), await names(`${at}/d`), await text(`${at}/a.txt`), await text(`${at}/d/b.txt`), await text(`${at}/d/${LONG}`), w.unreadable]
  }
  const expected = [['a.txt', 'd', 'empty'], ['b.txt', LONG], 'clear text', 'more clear text', 'long', []]

  /** What a store can do for the engine: everything, copies of single files only, or nothing. */
  const stores: Record<string, (f: SessionFeatures) => SessionFeatures> = {
    'as it is': f => f,
    'file by file': f => ({ ...f, move: { ...f.move!, recursive: false }, copy: { ...f.copy!, recursive: false } }),
    'through this computer': ({ move: _, copy: _c, ...f }) => f,
  }
  it.each(Object.entries(stores))('stay encrypted and open at their new place: %s', async (_name, limit) => {
    const w = open('w')
    await w.connect()
    await fill(w, 'v')
    expect(await contents(w, `${B}/v`)).toEqual(expected)
    expect(await objects(`${B}/src`)).toEqual({})
    const before = await objects(`${B}/v`)
    expect(Object.values(before).some(v => Buffer.from(v, 'base64').includes('clear text'))).toBe(false)
    limits = limit
    await w.call('files.rename', w.id, folder(`${B}/v`), 'renamed')
    expect(w.prompts).toEqual([])
    expect(await objects(`${B}/renamed`)).toEqual(before)
    expect(await objects(`${B}/v`)).toEqual({})
    expect(await contents(w, `${B}/renamed`)).toEqual(expected)

    // A copy in one call needs no question either.
    w.answers.push({ ok: true })
    await w.call('files.duplicate', w.id, folder(`${B}/renamed`), 'copy')
    expect(await objects(`${B}/copy`)).toEqual(before)
    expect(await contents(w, `${B}/renamed`)).toEqual(expected)
    const other = open('other')
    await other.connect()
    expect(await contents(other, `${B}/copy`)).toEqual(expected)
    expect(await readdir(join(root, 'Temp')).then(n => n.filter(x => x.startsWith('copy-')))).toEqual([])
  }, 60_000)

  it('are not needed for large files to be sent in parts', async () => {
    await engine.methods['prefs.set']('s3.upload.put.limit', String(6 * 1024 * 1024))
    const w = open('w')
    await w.connect()
    limits = stores['through this computer']!
    const { bufferStream } = await import('../../src/core/util/streams.ts'), { randomBytes } = await import('node:crypto')
    const data = randomBytes(11 * 1024 * 1024 + 5)
    await features.write!(file(`${B}/big`), bufferStream(data), { size: data.length })
    await peer.log()
    await w.call('files.duplicate', w.id, file(`${B}/big`), 'copy.bin')
    expect((await peer.log()).filter(l => l.includes('partNumber=')).length).toBeGreaterThanOrEqual(2)
    expect((await readAll(await features.read(file(`${B}/copy.bin`)))).equals(data)).toBe(true)
  }, 60_000)

  it('are decrypted completely before a move out of them deletes anything', async () => {
    const w = open('w')
    await w.connect()
    await fill(w, 'v')
    w.answers.push({ ok: true })
    await w.call('files.move', w.id, [folder(`${B}/v/d`), file(`${B}/v/a.txt`)], { path: B, type: 'volume' })
    expect(w.prompts).toMatchObject([{ kind: 'confirm', ok: 'Store Decrypted', cautious: true }])
    expect(Buffer.from((await objects(B))['/d/b.txt']!, 'base64').toString()).toBe('more clear text')
    expect((await w.call('browser.list', w.id, folder(`${B}/v`))).map(i => i.name)).toEqual(['empty'])
  }, 60_000)
})
