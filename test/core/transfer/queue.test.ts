import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BulkFile, SessionFeatures } from '../../../src/core/contracts/index.ts'
import type { BackendErrorCode } from '../../../src/core/errors.ts'
import { BackendError } from '../../../src/core/errors.ts'
import type { Harness, HarnessOptions } from './support.ts'
import { harness, put, remoteTree, tree, until } from './support.ts'

const MiB = 1024 * 1024
const open: Harness[] = []
const start = (o?: HarnessOptions) => { const h = harness(o); open.push(h); return h }
afterEach(async () => { for (const h of open.splice(0)) await h.close() })
const site = (h: Harness, extra: object = {}) => ({ kind: 'download' as const, roots: [{ remote: { path: '/site', type: 'directory' as const }, local: h.local('site') }], ...extra })
const file = (h: Harness, name: string, extra: object = {}) => ({ kind: 'download' as const, host: h.host(), roots: [{ remote: { path: '/' + name, type: 'file' as const }, local: h.local(name) }], ...extra })
const fill = (h: Harness, n = 5) => { for (let i = 0; i < n; i++) h.server.put(`/site/${i}.txt`, `file ${i}`) }
const failing = (h: Harness, name: string, code: BackendErrorCode, times = Infinity) => { h.server.before = (op, path) => { if (op === 'read' && path.endsWith(name) && times-- > 0) throw new BackendError(code) } }

describe('error policy', () => {
  it('repeats temporary failures with increasing delay', async () => {
    const h = start({ preferences: { 'connection.retry': '3', 'connection.retry.delay': '0.02' } })
    fill(h, 1)
    failing(h, '0.txt', 'connection-lost', 3)
    const from = Date.now()
    expect((await h.run(site(h))).state).toBe('complete')
    expect(Date.now() - from).toBeGreaterThanOrEqual(135)
    expect(h.failures).toHaveLength(0)
  })

  it('lets the user continue, and transfers only the rest when resumed', async () => {
    const h = start()
    fill(h)
    failing(h, '3.txt', 'access-denied')
    const t = await h.run(site(h))
    expect(t).toMatchObject({ state: 'failed', message: 'Transfer incomplete', error: { code: 'access-denied' }, files: { done: 4, failed: 1, total: 5 } })
    expect(h.failures.map(f => f.file)).toEqual(['/site/3.txt'])
    const reads: string[] = []
    h.server.before = (op, path) => { if (op === 'read') reads.push(path) }
    await h.queue.restart(t.id, 'resume')
    const again = await h.queue.wait(t.id)
    expect(again).toMatchObject({ state: 'complete', files: { done: 5, failed: 0, total: 5 } })
    expect(again.transferred).toBe(again.size)
    expect(again.error).toBeUndefined()
    expect(reads).toEqual(['/site/3.txt'])
  })

  it('lets the user retry or cancel', async () => {
    const answers = ['retry', 'retry', 'cancel'] as const
    let n = 0
    const h = start({ size: 1, prompter: { failed: async () => answers[n++]! } })
    fill(h)
    failing(h, '1.txt', 'access-denied')
    expect(await h.run(site(h))).toMatchObject({ state: 'failed', error: { code: 'access-denied' }, files: { done: 1 } })
    expect(n).toBe(3)
  })

  it('asks one question at a time', async () => {
    let asking = 0, most = 0
    const h = start({ prompter: { failed: async () => { most = Math.max(most, ++asking); await new Promise(r => setTimeout(r, 5)); asking--; return 'continue' } } })
    fill(h, 8)
    failing(h, '.txt', 'access-denied')
    expect((await h.run(site(h))).files.failed).toBe(8)
    expect(most).toBe(1)
  })

  for (const code of ['login-failure', 'quota-exceeded', 'certificate-rejected', 'connection-refused'] as const) {
    it(`stops the transfer without a question after ${code}`, async () => {
      const h = start()
      fill(h, 20)
      failing(h, '.txt', code)
      expect(await h.run(site(h))).toMatchObject({ state: 'failed', error: { code } })
      expect(h.failures).toHaveLength(0)
    })
  }

  it('treats a dismissed login as a stop, and reports a failed connection', async () => {
    for (const code of ['login-canceled', 'login-failure'] as const) {
      const h = start()
      fill(h)
      h.server.before = op => { if (op === 'connect') throw new BackendError(code) }
      expect((await h.run(site(h))).state).toBe(code === 'login-canceled' ? 'stopped' : 'failed')
    }
  })

  it('goes on when a folder cannot be listed', async () => {
    const h = start()
    fill(h, 2); h.server.put('/site/private/x', '')
    h.server.before = (op, path) => { if (op === 'list' && path === '/site/private') throw new BackendError('access-denied') }
    expect(await h.run(site(h))).toMatchObject({ state: 'failed', files: { done: 2, failed: 1 } })
  })
})

describe('queue', () => {
  it('limits parallel transfers and shares connections per server', async () => {
    const h = start({ size: 3, preferences: { 'queue.maxtransfers': '2' } })
    h.server.latency = 3
    const ids: string[] = []
    for (let i = 0; i < 6; i++) { h.server.put(`/${i}`, randomBytes(300_000)); ids.push((await h.queue.add(file(h, String(i)))).id) }
    let most = 0
    h.queue.onChange(() => { most = Math.max(most, h.queue.list().filter(t => t.state === 'running').length) })
    await until(() => h.queue.list().filter(t => t.state === 'running').length === 2)
    expect(h.queue.list().at(-1)).toMatchObject({ state: 'queued', message: 'Maximum allowed connections exceeded. Waiting…' })
    h.queue.setMaxTransfers(3)
    await until(() => h.queue.list().filter(t => t.state === 'running').length === 3)
    for (const id of ids) expect((await h.queue.wait(id)).state).toBe('complete')
    expect(most).toBe(3)
    expect(Math.max(...h.pools.map(p => p.busiest))).toBeLessThanOrEqual(3)
    expect(h.preferences.get('queue.maxtransfers')).toBe('3')
    expect(h.pools.every(p => p.closed)).toBe(true)
  })

  it('limits and changes the bandwidth of a running transfer', async () => {
    const h = start()
    h.server.put('/big', randomBytes(3 * MiB))
    const from = Date.now()
    const { id } = await h.queue.add(file(h, 'big', { bandwidth: MiB }))
    await until(() => h.queue.list()[0]!.transferred > MiB, 10_000)
    const speed = h.queue.list()[0]!.transferred / (Date.now() - from) * 1000
    expect(speed).toBeGreaterThan(0.7 * MiB); expect(speed).toBeLessThan(1.6 * MiB)
    const running = h.events.findLast(e => e.state === 'running' && e.speed > 0)!
    expect(running.remaining).toBeGreaterThan(0)
    h.queue.setBandwidth(id, -1)
    const change = Date.now()
    expect(await h.queue.wait(id)).toMatchObject({ state: 'complete', bandwidth: -1 })
    expect(Date.now() - change).toBeLessThan(800)
  })

  it('uses the limit of the preferences, also when it changes', async () => {
    const h = start({ preferences: { 'queue.download.bandwidth.bytes': String(MiB / 2) } })
    h.server.put('/big', randomBytes(3 * MiB))
    const { id } = await h.queue.add(file(h, 'big'))
    await new Promise(r => setTimeout(r, 700))
    expect(h.queue.list()[0]!.transferred).toBeLessThan(MiB)
    await h.preferences.set('queue.download.bandwidth.bytes', '-1')
    const change = Date.now()
    await h.queue.wait(id)
    expect(Date.now() - change).toBeLessThan(800)
  })

  it('sends about four events per second while running, with rising progress', async () => {
    const h = start({ size: 1 })
    for (let i = 0; i < 100; i++) h.server.put(`/site/${i}`, randomBytes(1000))
    h.server.latency = 3
    const from = Date.now()
    await h.run(site(h))
    const seconds = (Date.now() - from) / 1000
    expect(h.events.length).toBeLessThanOrEqual(Math.ceil(seconds * 4) + 6)
    const running = h.events.filter(e => e.state === 'running')
    expect(running.length).toBeGreaterThan(2)
    expect(running.every((e, i) => !i || e.transferred >= running[i - 1]!.transferred)).toBe(true)
    expect(running.some(e => e.currentFile && e.message === 'Downloading {0}')).toBe(true)
  })

  it('keeps the list and history across restarts', async () => {
    const h = start()
    h.server.put('/a', 'a')
    const done = await h.run(file(h, 'a', { bandwidth: 1000 }))
    await h.queue.close()
    writeFileSync(join(h.paths.transfers, 'broken.json'), '{')
    const stored = JSON.parse(readFileSync(join(h.paths.transfers, done.id + '.json'), 'utf8')) as Record<string, unknown>
    writeFileSync(join(h.paths.transfers, 'crashed.json'), JSON.stringify({ ...stored, id: 'crashed', state: 'running' }))
    const again = start({ root: h.root, servers: h.servers })
    await again.queue.load()
    expect(again.queue.list().map(t => [t.id, t.state]).sort()).toEqual([[done.id, 'complete'], ['crashed', 'stopped']].sort())
    const { speed: _, ...before } = done, { speed: __, ...after } = again.queue.list().find(t => t.id === done.id)!
    expect(after).toEqual(before)
    expect(await again.queue.wait(done.id)).toMatchObject({ state: 'complete' })
    await again.queue.removeCompleted()
    expect(again.queue.list().map(t => t.id)).toEqual(['crashed'])
    expect(again.removed).toEqual([done.id])
    expect(readdirSync(h.paths.transfers).filter(n => n.startsWith(done.id))).toEqual([])
  })

  it('reloads everything and looks for changes when a complete transfer is resumed', async () => {
    const h = start()
    fill(h, 3)
    const { id } = await h.run(site(h))
    const reads: string[] = []
    h.server.put('/site/4.txt', 'added')
    h.server.before = (op, path) => { if (op === 'read') reads.push(path) }
    await h.queue.restart(id, 'resume')
    expect(await h.queue.wait(id)).toMatchObject({ state: 'complete', files: { done: 1, skipped: 3 } })
    expect(reads).toEqual(['/site/4.txt'])
    await h.queue.restart(id, 'reload')
    expect(await h.queue.wait(id)).toMatchObject({ state: 'complete', files: { done: 4, skipped: 0 } })
    expect(h.prompts).toHaveLength(1)
  })

  it('removes a running transfer and its state, and completed ones by preference', async () => {
    const h = start({ preferences: { 'queue.removeItemWhenComplete': 'true' } })
    h.server.put('/big', randomBytes(8 * MiB)); h.server.put('/a', 'a')
    h.server.latency = 5
    const { id } = await h.queue.add(file(h, 'big'))
    await until(() => h.queue.list()[0]!.transferred > 0)
    await h.queue.remove([id])
    expect(h.queue.list()).toEqual([])
    expect(h.server.sessions).toBe(0)
    expect(await h.run(file(h, 'a'))).toMatchObject({ state: 'complete' })
    await until(() => h.queue.list().length === 0 && !readdirSync(h.paths.transfers).some(n => n.endsWith('.json')))
  })

  it('writes nothing to the shared list when it is not persistent, but can continue files', async () => {
    const h = start({ deps: { persistent: false }, preferences: { 'queue.download.segments': 'false' } })
    h.server.put('/big', randomBytes(6 * MiB))
    h.server.latency = 4
    await h.queue.add(file(h, 'big'))
    await until(() => h.queue.list()[0]!.transferred > 2 * MiB)
    await h.queue.close()
    expect(readdirSync(h.paths.transfers)).toEqual([])
    expect(readdirSync(h.paths.temp)).toEqual([])
    expect(existsSync(h.local('big.duckpart'))).toBe(true)
    const offsets: number[] = []
    const again = start({ root: h.root, servers: h.servers, deps: { persistent: false }, preferences: { 'queue.download.segments': 'false' }, features: f => ({ ...f, read: (p, o) => { if (o?.length === undefined) offsets.push(o?.offset ?? 0); return f.read(p, o) } }) })
    expect((await again.run(file(again, 'big'))).state).toBe('complete')
    expect(offsets).toHaveLength(1)
    expect(offsets[0]).toBeGreaterThan(MiB)
  })

  it('rejects invalid requests and unknown transfers', async () => {
    const h = start()
    await expect(h.queue.add({ kind: 'download', host: h.host(), roots: [] })).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(h.queue.add({ kind: 'upload', host: h.host(), roots: [{ remote: { path: '/a', type: 'file' } }] })).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(h.queue.stop('nothing')).rejects.toMatchObject({ code: 'invalid-argument' })
  })

  it('stops soon even when a session does not react', async () => {
    const h = start({ features: f => ({ ...f, list: async function* () { await new Promise(() => undefined); yield [] } }) })
    fill(h)
    const { id } = await h.queue.add({ host: h.host(), ...site(h) })
    await until(() => h.queue.list()[0]!.state === 'running')
    const from = Date.now()
    await h.queue.stop(id)
    expect(Date.now() - from).toBeLessThan(7000)
    expect(h.queue.list()[0]!.state).toBe('stopped')
  })
})

describe('lists of files for tape archives', () => {
  const fake = (log: string[], announced: BulkFile[][], prepare?: () => void) => (f: SessionFeatures): SessionFeatures => ({ ...f, bulk: {
    prepare: async (kind, files) => { log.push(`prepare ${kind}`); announced.push(files); prepare?.(); return { id: 'job', files: [...files].reverse() } },
    finish: async (_plan, o) => { log.push(`finish ${o?.signal?.aborted ?? false}`) },
  } })
  const reads = (h: Harness, log: string[], hook?: (path: string) => void) => { h.server.before = (op, path) => { if (op === 'read' || op === 'write') { log.push(path); hook?.(path) } } }

  it('announces exactly the files to transfer and follows the order of the server', async () => {
    const log: string[] = [], announced: BulkFile[][] = []
    const h = start({ size: 1, features: fake(log, announced) })
    fill(h, 4); h.server.put('/site/sub/x.txt', 'x'); h.server.put('/site/.svn/skip', '')
    put(h.local('site', '1.txt'), 'mine')
    reads(h, log)
    expect((await h.run(site(h, { exists: 'skip' }))).files).toMatchObject({ done: 4, skipped: 1 })
    expect(announced[0]!.map(f => [f.file.path, f.size])).toEqual([['/site/0.txt', 6], ['/site/2.txt', 6], ['/site/3.txt', 6], ['/site/sub/x.txt', 1]])
    expect(log).toEqual(['prepare download', '/site/sub/x.txt', '/site/3.txt', '/site/2.txt', '/site/0.txt', 'finish false'])
  })

  it('releases the list after a failure and a stop, and does without it when refused', async () => {
    const log: string[] = []
    const h = start({ size: 1, features: fake(log, []), prompter: { failed: async () => 'cancel' } })
    fill(h, 3)
    failing(h, '1.txt', 'access-denied')
    expect((await h.run(site(h))).state).toBe('failed')
    expect(log).toEqual(['prepare download', 'finish false'])

    const stopLog: string[] = [], stopped = start({ size: 1, features: fake(stopLog, []) })
    fill(stopped, 3)
    reads(stopped, stopLog, () => { void stopped.queue.stopAll() })
    expect((await stopped.run(site(stopped))).state).toBe('stopped')
    expect(stopLog.at(-1)).toBe('finish false')

    const refusedLog: string[] = [], refused = start({ features: fake(refusedLog, [], () => { throw new BackendError('unsupported') }) })
    fill(refused, 3)
    expect((await refused.run(site(refused))).state).toBe('complete')
    expect(refusedLog).toEqual(['prepare download'])
  })

  it('announces uploads with sizes, and not a single file', async () => {
    const log: string[] = [], announced: BulkFile[][] = []
    const h = start({ features: fake(log, announced), preferences: { 'queue.upload.file.temporary': 'true' } })
    put(h.local('www', 'a'), 'a'); put(h.local('www', 'b'), 'bb'); h.server.put('/www/b', 'old')
    await h.run({ kind: 'upload', exists: 'overwrite', roots: [{ remote: { path: '/www', type: 'directory' }, local: h.local('www') }] })
    expect(announced[0]).toEqual([{ file: { path: '/www/a', type: 'file' }, size: 1, exists: false }, { file: { path: '/www/b', type: 'file' }, size: 2, exists: true }])
    expect(remoteTree(h.server)).toEqual({ 'www/': '', 'www/a': 'a', 'www/b': 'bb' })
    fill(h, 1)
    log.length = 0
    await h.run(site(h))
    expect(log).toEqual([])
    expect(tree(h.local('site'))).toEqual({ '0.txt': 'file 0' })
  })
})
