import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PathRef, Session, SessionFeatures } from '../../../src/core/contracts/index.ts'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { openMasterkey } from '../../../src/core/cryptomator/masterkey.ts'
import { hmac, scrypt, wrapKey } from '../../../src/core/cryptomator/primitives.ts'
import { createAppPaths } from '../../../src/core/preferences/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { createEngine } from '../../../src/engine/engine.ts'
import type { Engine } from '../../../src/engine/engine.ts'
import { createServices } from '../../../src/engine/services.ts'
import { protocol } from '../../../src/protocols/s3/index.ts'
import type { EngineEvents, EngineMethods, PromptRequest } from '../../../src/shared/api.ts'
import { createRpcClient, portPair } from '../../../src/shared/rpc.ts'
import { FakeCredentials } from '../../engine/support.ts'
import { KEYS, plain } from '../../protocols/s3/peer.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { FAULTS, S3Store } from './s3-store.ts'
import type { Plan } from './s3-store.ts'

/**
 * What the browser does with a vault on an object store while request k fails: alone, with some that follow, or with all.
 * Whatever happens, an operation has to report a failure or to be complete, and no file may be lost.
 * VAULT_FAULTS=single, burst or late tries every request, which takes many minutes. Otherwise a selection is spread evenly.
 */
const ALL = process.env.VAULT_FAULTS
const SELECTED = 28
/** Requests are repeated up to three times, and operations once more: outages that end within, between and after that. */
const KINDS: Record<string, Omit<Plan, 'at'>[]> = {
  single: FAULTS.filter(f => f !== 'late').flatMap(fault => [1, Infinity].map(count => ({ fault, count }))),
  burst: (['unsent', 'unanswered', 'busy'] as const).flatMap(fault => [3, 7, 14].map(count => ({ fault, count }))),
  late: [1, 4].map(count => ({ fault: 'late', count })),
}
const LONG = 'long '.repeat(40) + '.txt'
const B = '/bucket', V = `${B}/v`
const folder = (path: string): PathRef => ({ path, type: 'directory' }), file = (path: string): PathRef => ({ path, type: 'file' })
/** A store as it is, one without operations for whole folders, and one that can only read and write. */
const STORES: Record<string, (f: SessionFeatures) => SessionFeatures> = {
  'as it is': f => f,
  'file by file': f => ({ ...f, move: { ...f.move!, recursive: false }, copy: { ...f.copy!, recursive: false } }),
  'through this computer': ({ move: _, copy: __, ...f }) => f,
}
type Objects = S3Store['objects']

const store = new S3Store()
let root: string, engine: Engine, limits = STORES['as it is']!, empty: Objects, full: Objects
const realTimeout = globalThis.setTimeout

async function plainSession(): Promise<Session> {
  const { S3Session } = await import('../../../src/protocols/s3/session.ts')
  const s = new S3Session(testHost(plain, { hostname: '127.0.0.1', port: 80 }), plain, createTestContext({ credentials: KEYS, connector: store.connector, options: { 's3.aws.directory': resolve('.tmp/no-aws') } }))
  await s.connect()
  return s
}
const put = (s: Session, path: string, text: string) => s.features.write!(file(path), bufferStream(text), { size: text.length })
/** The passphrase is not what is tested here, and deriving a key takes longer than everything else. */
async function cheapen(path: string): Promise<void> {
  const object = store.objects.get(path)!, before = JSON.parse(object.data.toString()) as Record<string, unknown>, { keys, version } = await openMasterkey(object.data, 'correct')
  const kek = await scrypt(Buffer.from('correct'), Buffer.alloc(8), 2, 1), number = Buffer.alloc(4)
  number.writeUInt32BE(version)
  const data = Buffer.from(JSON.stringify({ ...before, scryptSalt: Buffer.alloc(8).toString('base64'), scryptCostParam: 2, scryptBlockSize: 1, primaryMasterKey: wrapKey(kek, keys.encryption).toString('base64'), hmacMasterKey: wrapKey(kek, keys.mac).toString('base64'), versionMac: hmac('sha256', keys.mac, number).toString('base64') }))
  store.objects.set(path, { ...object, data })
}

beforeAll(async () => {
  await mkdir(resolve('.tmp/review-vault'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/review-vault/faults-'))
  const sub = (name: string) => join(root, name)
  const paths = createAppPaths({ support: root, bookmarks: sub('Bookmarks'), history: sub('History'), profiles: sub('Profiles'), sessions: sub('Sessions'), transfers: sub('Transfers'), logs: sub('Logs'), temp: sub('Temp'), downloads: sub('Downloads') })
  const services = await createServices(paths, { openExternal: async () => {}, notify() {}, resolveSystemProxy: async () => 'DIRECT', setProgress() {} })
  for (const [k, v] of Object.entries({ 'rendezvous.enable': 'false', 's3.aws.directory': sub('no-aws') })) await services.preferences.set(k, v)
  const module = { ...protocol, createSession: (...[host, descriptor, context]: Parameters<typeof protocol.createSession>) => {
    const s = protocol.createSession(host, descriptor, { ...context, connector: store.connector })
    return new Proxy(s, { get: (t, k) => { const v = Reflect.get(t, k, t) as unknown; return k === 'features' ? limits(v as SessionFeatures) : typeof v === 'function' ? v.bind(t) : v } })
  } }
  const profiles = Object.assign(Object.create(services.profiles) as typeof services.profiles, { find: () => plain, module: async () => module })
  engine = await createEngine({ ...services, profiles, credentials: new FakeCredentials() })
  store.buckets.add('bucket')
  const s = await plainSession(), service = createVaultService()
  await service.create(s, folder(V), 'correct')
  await cheapen(`${V}/masterkey.cryptomator`)
  for (const [name, text] of Object.entries(SOURCE)) await put(s, `${B}/src/${name}`, text)
  empty = store.snapshot()
  const w = service.wrap(s)
  await w.features.mkdir!(folder(`${V}/d`))
  for (const [name, text] of Object.entries(SOURCE)) { await put(w, `${V}/${name}`, text); await s.features.delete!.run([file(`${B}/src/${name}`)]) }
  full = store.snapshot()
  // Pauses between repetitions, and nothing else, would make this slow.
  vi.stubGlobal('setTimeout', (fn: () => void, ms = 0, ...a: []) => realTimeout(fn, ms / 500, ...a))
})
afterAll(async () => { vi.unstubAllGlobals(); await engine.shutdown(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

const SOURCE: Record<string, string> = { 'a.txt': 'text of a', 'd/b.txt': 'text of b', [`d/${LONG}`]: 'text of the long one', empty: '' }

interface Window { call<T = unknown>(method: keyof EngineMethods, ...args: unknown[]): Promise<T>; messages: string[]; close(): Promise<void> }
let windows = 0
/** A new connection with nothing in its caches, whose vault is open. */
async function open(vault: string | undefined): Promise<Window> {
  const id = `w${++windows}`, [local, remote] = portPair()
  engine.connectWindow(remote, id, 'browser')
  const client = createRpcClient<EngineMethods, EngineEvents>(local), messages: string[] = []
  client.on('prompt', (p: PromptRequest) => { void client.call('prompt.respond', p.id, (p.kind === 'text' ? { value: 'correct', save: false } : { ok: true }) as never) })
  client.on('browser.message', (m: { message: string }) => { if (m.message.includes('could not be read')) messages.push(m.message) })
  await client.call('browser.connect', id, { uuid: id, protocol: 's3', vendor: 'test', hostname: '127.0.0.1', port: 80, username: KEYS.username! }, KEYS)
  if (vault) await client.call('browser.list', id, folder(vault))
  const call = <T>(method: keyof EngineMethods, ...a: unknown[]) => (client.call as (...a: unknown[]) => Promise<T>)(method, id, ...a)
  return { call, messages, close: async () => { await client.call('browser.disconnect', id) } }
}

/** Every file below `path` by its relative path, as somebody else finds it afterwards. `problems` are entries that cannot be read. */
async function read(path: string, session: Session): Promise<{ files: Record<string, string>; problems: string[] }> {
  const files: Record<string, string> = {}, problems: string[] = []
  const visit = async (dir: string) => {
    const items = []
    try { for await (const c of session.features.list(folder(dir), { onUnreadable: e => problems.push(`${dir}: ${e.reason}`) })) items.push(...c) } catch (e) { if ((e as { code?: string }).code !== 'not-found') throw e }
    for (const i of items) if (i.type === 'directory') await visit(i.path); else files[i.path.slice(path.length + 1)] = (await readAll(await session.features.read(i))).toString()
  }
  await visit(path)
  return { files, problems: late ? problems.filter(p => !EMPTIED.test(p)) : problems }
}
/** Contents of a vault, or nothing when there is none. */
async function readVault(path: string): Promise<{ files: Record<string, string>; problems: string[] }> {
  const s = await plainSession(), service = createVaultService()
  try { await service.unlock(s, folder(path), 'correct') } catch (e) { if (['not-found', 'vault-failure'].includes((e as { code: string }).code)) return { files: {}, problems: [`no vault: ${(e as Error).message}`] }; throw e }
  return read(path, service.wrap(s))
}
const rest = async (path: string) => (await read(path, await plainSession())).files

interface Scenario {
  before: () => Objects
  vault: string | undefined
  /** Folders that the window lists again when it learns about the change. */
  reload?: string[]
  run(w: Window): Promise<unknown>
  /** Throws unless everything is as it has to be after a success. `result` is what `run` has returned. */
  complete(result: unknown, w: Window): Promise<void>
  /** Throws when something is lost after a failure. */
  safe(): Promise<void>
}
const inFolder = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith('d/')).map(([p, t]) => [p.slice(2), t]))
const D = inFolder(SOURCE)
/** Every text has to be found in at least one of the places. */
const nothingLost = (wanted: Record<string, string>, ...places: Record<string, string>[]) => { for (const [name, text] of Object.entries(wanted)) expect(places.some(p => p[name] === text), `lost: ${name.slice(0, 20)}`).toBe(true) }

const SCENARIOS: Record<string, Scenario> = {
  'moves a folder into the vault': {
    before: () => empty, vault: V, reload: [V, `${V}/d`],
    run: w => w.call('files.move', [folder(`${B}/src/d`)], folder(V)),
    async complete() { expect(await readVault(V)).toEqual({ files: Object.fromEntries(Object.entries(SOURCE).filter(([p]) => p.startsWith('d/'))), problems: [] }); expect(await rest(`${B}/src/d`)).toEqual({}) },
    async safe() { nothingLost(D, await rest(`${B}/src/d`), inFolder((await readVault(V)).files)) },
  },
  'renames the vault': {
    before: () => full, vault: V,
    run: w => w.call('files.rename', folder(V), 'new'),
    async complete() { expect(await readVault(`${B}/new`)).toEqual({ files: SOURCE, problems: [] }); expect([...store.objects.keys()].filter(k => k.startsWith(V + '/'))).toEqual([]) },
    async safe() {
      // The objects of a vault that is half-way are in two places. Together they have to be complete.
      for (const [key, { data }] of full) if (key.startsWith(V + '/') && data.length) expect([key, `${B}/new${key.slice(V.length)}`].some(k => store.objects.get(k)?.data.equals(data)), `lost: ${key}`).toBe(true)
    },
  },
  'duplicates the vault': {
    before: () => full, vault: V,
    run: w => w.call('files.duplicate', folder(V), 'copy'),
    async complete() { expect(await readVault(`${B}/copy`)).toEqual({ files: SOURCE, problems: [] }); await this.safe() },
    async safe() { expect(await readVault(V)).toEqual({ files: SOURCE, problems: [] }) },
  },
  'renames a folder and a long name in the vault': {
    before: () => full, vault: V, reload: [V, `${V}/e`],
    async run(w) { await w.call('files.rename', folder(`${V}/d`), 'e'); await w.call('files.rename', file(`${V}/e/${LONG}`), 'other ' + LONG) },
    async complete() { expect(await readVault(V)).toEqual({ files: { 'a.txt': SOURCE['a.txt'], empty: '', 'e/b.txt': D['b.txt'], [`e/other ${LONG}`]: D[LONG] }, problems: [] }) },
    async safe() { const { files } = await readVault(V); for (const [name, text] of Object.entries(SOURCE)) expect(Object.values(files), `lost: ${name.slice(0, 20)}`).toContain(text) },
  },
  'moves a folder out of the vault': {
    before: () => full, vault: V, reload: [V],
    run: w => w.call('files.move', [folder(`${V}/d`)], { path: B, type: 'volume' }),
    async complete() { expect(await rest(`${B}/d`)).toEqual(D); expect(await readVault(V)).toEqual({ files: { 'a.txt': SOURCE['a.txt'], empty: '' }, problems: [] }) },
    async safe() { nothingLost(D, await rest(`${B}/d`), inFolder((await readVault(V)).files)) },
  },
  'deletes a folder in the vault': {
    before: () => full, vault: V, reload: [V],
    run: w => w.call('files.delete', [folder(`${V}/d`)]),
    async complete() { expect(await readVault(V)).toEqual({ files: { 'a.txt': SOURCE['a.txt'], empty: '' }, problems: [] }) },
    async safe() { const { files } = await readVault(V); expect([files['a.txt'], files.empty]).toEqual([SOURCE['a.txt'], '']) },
  },
  'unlocks, lists and reads': {
    before: () => full, vault: undefined,
    async run(w) {
      const names = async (path: string) => (await w.call<{ name: string }[]>('browser.list', folder(path))).map(i => i.name).sort()
      return [await names(V), await names(`${V}/d`), await readFile(await w.call<string>('files.preview', file(`${V}/d/${LONG}`)), 'utf8')]
    },
    async complete(result, w) {
      // Nothing is damaged, so nothing may be missing, not even with a message.
      expect(w.messages).toEqual([])
      expect(result).toEqual([['a.txt', 'd', 'empty'], ['b.txt', LONG], D[LONG]])
    },
    async safe() { expect(store.objects.size).toBe(full.size) },
  },
}

/** A request that is carried out after everything else can leave an emptied container, which is reported but holds nothing. */
const EMPTIED = /entry is incomplete|File not found|does not exist/i
let late = false

async function attempt(s: Scenario, plan?: Plan): Promise<{ failed: boolean; requests: number }> {
  store.arm()
  late = plan?.fault === 'late'
  store.objects = new Map(s.before())
  const w = await open(s.vault)
  store.arm(plan)
  let result: unknown, failed = false
  try { result = await s.run(w) } catch { failed = true }
  const { requests, log } = store
  store.arm()
  if (!failed) for (const path of s.reload ?? []) await w.call('browser.list', folder(path), { refresh: true })
  try { await (failed ? s.safe() : s.complete(result, w)) } catch (e) {
    const shown = log.slice(plan ? Math.max(0, plan.at - 4) : 0).slice(0, 14).map(l => '  ' + l.slice(0, 240)).join('\n')
    throw new Error(`${plan ? `${plan.fault} at request ${plan.at}, ${plan.count} in a row` : 'without a fault'}, ${failed ? 'failure reported' : 'success reported'}: ${(e as Error).message.slice(0, 700)}\n${shown}`)
  } finally { await w.close() }
  return { failed, requests }
}

describe.each(Object.keys(STORES))('a vault on an object store, %s', name => {
  it.each(Object.keys(SCENARIOS))('%s, or tells that it could not', async scenario => {
    limits = STORES[name]!
    const s = SCENARIOS[scenario]!, { failed, requests } = await attempt(s)
    expect(failed).toBe(false)
    const problems: string[] = []
    let recovered = 0, runs = 0
    const kinds = ALL ? KINDS[ALL]! : Object.values(KINDS).flat()
    const plans = Array.from({ length: requests }, (_, at) => kinds.map(kind => ({ at, ...kind }))).flat()
    // The step has no factor in common with the number of kinds, so that all of them take their turn.
    const divisor = (a: number, b: number): number => b ? divisor(b, a % b) : a
    let step = ALL ? 1 : Math.max(1, Math.floor(plans.length / SELECTED))
    while (divisor(step, kinds.length) > 1) step++
    for (let i = 0; i < plans.length; i += step) {
      const plan = plans[i]!
      runs++
      try { if (!(await attempt(s, plan)).failed) recovered++ } catch (e) { problems.push((e as Error).message) }
    }
    if (ALL) console.log(`${name} | ${scenario} | ${requests} requests, ${runs} runs, ${recovered} overcome, ${problems.length} problems`)
    expect(problems.slice(0, 6).join('\n\n')).toBe('')
  }, ALL ? 3_600_000 : 60_000)
})
