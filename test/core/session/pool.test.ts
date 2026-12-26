import { afterEach, describe, expect, it } from 'vitest'
import type { Session, SessionFactory, SessionPool } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createSessionPool } from '../../../src/core/session/pool.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { memoryDescriptor as descriptor, MemoryServer, MemorySession } from '../../support/memory.ts'
import { testLogger, testPreferences } from '../auth/support.ts'

/** One connection of the test server: `concurrent`, health and connect behaviour are up to the test. */
class TestSession extends MemorySession {
  pings = 0
  dead = false
  readonly #o: { concurrent: boolean; connecting?: (signal?: AbortSignal) => Promise<void>; onPing?: (s: TestSession) => void | Promise<void> }
  constructor(server: MemoryServer, o: { concurrent: boolean; connecting?: (signal?: AbortSignal) => Promise<void>; onPing?: (s: TestSession) => void | Promise<void> }) {
    super(server, host, descriptor, createTestContext())
    this.#o = o
  }
  override get concurrent(): boolean { return this.#o.concurrent }
  protected override async open(signal?: AbortSignal): Promise<void> { await this.#o.connecting?.(signal); await super.open() }
  async ping(): Promise<void> { this.pings++; await this.#o.onPing?.(this); if (this.dead) throw new BackendError('connection-lost') }
  /** The transport died and the session knows it. */
  drop(): void { this.markDisconnected() }
}

const host = testHost(descriptor)
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const pools: SessionPool[] = []
afterEach(async () => { for (const p of pools.splice(0)) await p.close() })

function setup(o: { size?: number; concurrent?: boolean; connecting?: (n: number, signal?: AbortSignal) => Promise<void>; onPing?: (s: TestSession) => void | Promise<void>; options?: Record<string, string> } = {}) {
  const server = new MemoryServer()
  server.put('/a.txt', 'content')
  const sessions: TestSession[] = []
  const factory: SessionFactory = async () => {
    const n = sessions.length
    const session = new TestSession(server, { concurrent: o.concurrent ?? false, ...(o.connecting && { connecting: signal => o.connecting!(n, signal) }), ...(o.onPing && { onPing: o.onPing }) })
    sessions.push(session)
    return session
  }
  /** Number of open connections. */
  const live = () => sessions.filter(s => s.connected).length
  const log = testLogger()
  const pool = createSessionPool({ host, descriptor, factory, size: o.size ?? 3, preferences: testPreferences({ 'connection.keepalive.seconds': '0', ...o.options }), log })
  pools.push(pool)
  return { live, sessions, pool, log }
}
const read = (s: Session) => s.features.read({ path: '/a.txt', type: 'file' }).then(readAll).then(b => b.toString())

describe('leases', () => {
  it('opens connections lazily, up to the limit, and never shares exclusive sessions', async () => {
    const { pool, live, sessions } = setup({ size: 3 })
    expect(live()).toBe(0)
    const busy = new Set<Session>()
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => pool.use(async s => {
      expect(busy.has(s)).toBe(false)
      busy.add(s)
      expect(await read(s)).toBe('content')
      await sleep(5)
      busy.delete(s)
      return i
    })))
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(sessions).toHaveLength(3)
    await pool.use(read)
    expect(sessions).toHaveLength(3)
    await pool.close()
    expect(live()).toBe(0)
  })
  it('shares one concurrent session', async () => {
    const { pool, sessions } = setup({ concurrent: true, connecting: () => sleep(10) })
    let parallel = 0, most = 0
    await Promise.all(Array.from({ length: 8 }, () => pool.use(async () => { most = Math.max(most, ++parallel); await sleep(10); parallel-- })))
    expect(most).toBe(8)
    expect(sessions).toHaveLength(1)
  })
  it('logs in once before it opens more connections', async () => {
    let connecting = 0, most = 0, prompted = 0, known = false
    const { pool, sessions } = setup({ connecting: async () => {
      most = Math.max(most, ++connecting)
      if (!known) { prompted++; await sleep(20); known = true }
      connecting--
    } })
    await Promise.all([1, 2, 3].map(() => pool.use(() => sleep(20))))
    expect(prompted).toBe(1)
    expect(sessions).toHaveLength(3)
    expect(most).toBeLessThanOrEqual(2)
  })
  it('cancels all callers when the login is dismissed', async () => {
    const { pool, sessions } = setup({ connecting: async () => { await sleep(5); throw new BackendError('login-canceled') } })
    const results = await Promise.allSettled([1, 2, 3].map(() => pool.use(read)))
    expect(results.map(r => r.status === 'rejected' && r.reason.code)).toEqual(Array(3).fill('login-canceled'))
    expect(sessions).toHaveLength(1)
  })
  it('makes do with fewer connections when the server refuses more', async () => {
    const { pool, sessions, live, log } = setup({ size: 4, connecting: async n => { if (n > 0) throw new BackendError('login-failure', 'Too many connections') } })
    await pool.use(read)
    expect(await Promise.all(Array.from({ length: 6 }, () => pool.use(async s => { await sleep(5); return read(s) })))).toHaveLength(6)
    expect(live()).toBe(1)
    expect(sessions.length).toBeLessThanOrEqual(4)
    expect(log.text()).toContain('Too many connections')
  })
})

describe('failures', () => {
  it('replaces a lost session and repeats', async () => {
    const { pool, sessions } = setup()
    let calls = 0
    expect(await pool.use(async s => { if (calls++ === 0) { (s as TestSession).drop(); throw new BackendError('connection-lost') } return read(s) })).toBe('content')
    expect(sessions).toHaveLength(2)
    // Dead before the call: replaced without using up a retry.
    sessions[1]!.drop()
    expect(await pool.use(read, { retries: 0 })).toBe('content')
    expect(sessions).toHaveLength(3)
  })
  it('limits retries and does not repeat other errors', async () => {
    const { pool } = setup({ options: { 'connection.retry': '2', 'connection.retry.max': '0.02' } })
    let calls = 0
    await expect(pool.use(async () => { calls++; throw new BackendError('retriable') })).rejects.toMatchObject({ code: 'retriable' })
    expect(calls).toBe(3)
    calls = 0
    await expect(pool.use(async () => { calls++; throw new BackendError('retriable') }, { retries: 0 })).rejects.toMatchObject({ code: 'retriable' })
    expect(calls).toBe(1)
    await expect(pool.use(async () => { calls++; throw new BackendError('not-found') })).rejects.toMatchObject({ code: 'not-found' })
    expect(calls).toBe(2)
    await expect(pool.use(async () => { throw new TypeError('bug') })).rejects.toBeInstanceOf(BackendError)
  })
  it('repeats failed connects with the delay the server asks for', async () => {
    const { pool, sessions } = setup({ connecting: async n => { if (n === 0) throw new BackendError('retriable', 'busy', { retryAfter: 60 }) } })
    const start = Date.now()
    expect(await pool.use(read)).toBe('content')
    expect(Date.now() - start).toBeGreaterThanOrEqual(55)
    expect(sessions).toHaveLength(2)
    const never = setup({ connecting: async () => { throw new BackendError('login-failure') } })
    await expect(never.pool.use(read)).rejects.toMatchObject({ code: 'login-failure' })
    expect(never.sessions).toHaveLength(1)
  })
  it('keeps a shared session after one failed request but checks it', async () => {
    const { pool, sessions } = setup({ concurrent: true })
    const other = pool.use(async s => { await sleep(30); return read(s) })
    let calls = 0
    await pool.use(async () => { if (calls++ === 0) throw new BackendError('connection-timeout') })
    expect(await other).toBe('content')
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.pings).toBe(1)
  })
  it('logs in again when the session has expired, after running operations are done', async () => {
    const { pool, sessions, live } = setup({ concurrent: true })
    const other = pool.use(async s => { await sleep(30); return read(s) })
    let calls = 0
    await pool.use(async () => { if (calls++ === 0) throw new BackendError('expired-token') })
    expect(sessions).toHaveLength(2)
    expect(await other).toBe('content')
    await expect.poll(live).toBe(1)
  })
})

describe('cancellation', () => {
  it('leaves the queue and aborts a connect nobody waits for', async () => {
    const aborted: boolean[] = []
    const { pool, sessions, live } = setup({ connecting: (n, signal) => n > 0 ? Promise.resolve() : new Promise((_, reject) => signal!.addEventListener('abort', () => { aborted.push(true); reject(new BackendError('canceled')) })) })
    const [a, b] = [new AbortController(), new AbortController()]
    const results = Promise.allSettled([pool.use(read, { signal: a.signal }), pool.use(read, { signal: b.signal })])
    await sleep(10)
    a.abort()
    await sleep(10)
    expect(aborted).toEqual([])
    b.abort()
    expect((await results).map(r => r.status === 'rejected' && r.reason.code)).toEqual(['canceled', 'canceled'])
    expect(aborted).toEqual([true])
    expect(await pool.use(read)).toBe('content')
    expect(sessions).toHaveLength(2)
    expect(live()).toBe(1)
    await expect(pool.use(read, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'canceled' })
  })
  it('closes a session that connects after everybody has left', async () => {
    const { pool, live, sessions } = setup({ connecting: () => sleep(40) })
    await expect(pool.use(read, { signal: AbortSignal.timeout(10) })).rejects.toMatchObject({ code: 'canceled' })
    await sleep(60)
    expect(sessions).toHaveLength(1)
    expect(live()).toBe(0)
  })
  it('stops waiting between retries', async () => {
    const { pool } = setup({ options: { 'connection.retry': '5', 'connection.retry.delay': '10' } })
    const start = Date.now()
    await expect(pool.use(async () => { throw new BackendError('retriable') }, { signal: AbortSignal.timeout(20) })).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - start).toBeLessThan(1000)
  })
  it('waits when the server asks for more time than a timer can hold', async () => {
    const { pool } = setup()
    let calls = 0
    await expect(pool.use(async () => { calls++; throw new BackendError('retriable', 'busy', { retryAfter: 2 ** 32 }) }, { signal: AbortSignal.timeout(80) })).rejects.toMatchObject({ code: 'canceled' })
    expect(calls).toBe(1)
  })
  it('closes while a connection is being checked', async () => {
    const { pool } = setup({ onPing: () => new Promise(() => undefined) })
    await expect(pool.use(async () => { throw new BackendError('canceled') })).rejects.toMatchObject({ code: 'canceled' })
    const waiting = pool.use(read).catch((e: BackendError) => e.code)
    await sleep(10)
    const start = Date.now()
    await pool.close()
    expect(await waiting).toBe('canceled')
    expect(Date.now() - start).toBeLessThan(1000)
  })
  it('ends everything on close', async () => {
    const { pool, live } = setup({ size: 1 })
    const running = pool.use(() => new Promise(() => undefined))
    const queued = pool.use(read)
    await sleep(5)
    const results = Promise.allSettled([running, queued])
    await pool.close()
    expect((await results).map(r => r.status === 'rejected' && r.reason.code)).toEqual(['canceled', 'canceled'])
    expect(live()).toBe(0)
    await expect(pool.use(read)).rejects.toMatchObject({ code: 'canceled' })
  })
})

describe('maintenance', () => {
  it('closes idle connections except one', async () => {
    const { pool, live } = setup({ options: { 'connection.pool.idle.seconds': '0.03' } })
    await Promise.all([1, 2, 3].map(() => pool.use(() => sleep(10))))
    expect(live()).toBe(3)
    await expect.poll(live).toBe(1)
    await sleep(80)
    expect(live()).toBe(1)
  })
  it('keeps the idle connection alive without lending it out meanwhile', async () => {
    let pinging = false
    const { pool, sessions } = setup({ size: 1, options: { 'connection.keepalive.seconds': '0.03' }, onPing: async () => { pinging = true; await sleep(15); pinging = false } })
    await pool.use(read)
    await expect.poll(() => sessions[0]!.pings, { interval: 2 }).toBe(2)
    await pool.use(async () => { expect(pinging).toBe(false) })
    expect(sessions).toHaveLength(1)
  })
  it('drops a dead idle connection and opens a new one for the next call', async () => {
    const { pool, sessions } = setup({ options: { 'connection.keepalive.seconds': '0.03' } })
    await pool.use(read)
    sessions[0]!.dead = true
    await expect.poll(() => sessions[0]!.connected).toBe(false)
    expect(sessions).toHaveLength(1)
    expect(await pool.use(read, { retries: 0 })).toBe('content')
    expect(sessions).toHaveLength(2)
  })
  it('checks a session that was silent for long, e.g. while the computer slept', async () => {
    const { pool, sessions } = setup({ options: { 'connection.keepalive.seconds': '0.02', 'connection.pool.idle.seconds': '0' }, onPing: s => { if (s.pings > 1) s.dead = true } })
    await pool.use(read)
    // Block the event loop: timers are late, like after a resume.
    const until = Date.now() + 60
    while (Date.now() < until) { /* busy */ }
    expect(await pool.use(read, { retries: 0 })).toBe('content')
    expect(sessions[0]!.pings).toBe(1)
    expect(sessions).toHaveLength(1)
  })
})
