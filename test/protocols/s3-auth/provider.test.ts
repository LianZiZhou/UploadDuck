import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { BackendError } from '../../../src/core/errors.ts'
import { clearSharedProviders, sharedProvider, staticProvider } from '../../../src/protocols/s3/auth/provider.ts'
import type { Load } from '../../../src/protocols/s3/auth/provider.ts'

const HOUR = 3_600_000
const issue = (n: number, lifetime = HOUR) => ({ credentials: { accessKeyId: `ASIA${n}`, secretAccessKey: 's', sessionToken: `t${n}`, expiresAt: Date.now() + lifetime } })

describe('shared credentials', () => {
  beforeEach(() => { vi.useFakeTimers(); clearSharedProviders() })
  afterEach(() => { vi.useRealTimers() })

  test('parallel sessions share one attempt and its result', async () => {
    const load = vi.fn<Load>(async () => { await new Promise(r => setTimeout(r, 100)); return { ...issue(1), region: 'eu-west-1' } })
    const a = sharedProvider(() => ['x'], load)
    const b = sharedProvider(() => ['x'], load)
    const all = Promise.all([a.get(), b.get(), a.get()])
    await vi.advanceTimersByTimeAsync(100)
    expect(new Set((await all).map(c => c.accessKeyId))).toEqual(new Set(['ASIA1']))
    expect(load).toHaveBeenCalledTimes(1)
    expect(b.region).toBe('eu-west-1')
    await sharedProvider(() => ['y'], load).get.bind(null, AbortSignal.abort())().catch(() => undefined)
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('renews before expiry and keeps working when an early renewal fails', async () => {
    let n = 0
    let broken = false
    const p = sharedProvider(() => ['refresh'], async () => { if (broken) throw new BackendError('connection-lost'); return issue(++n) })
    expect((await p.get()).accessKeyId).toBe('ASIA1')
    vi.advanceTimersByTime(HOUR - 6 * 60_000)
    expect((await p.get()).accessKeyId).toBe('ASIA1')
    vi.advanceTimersByTime(2 * 60_000)
    broken = true
    expect((await p.get()).accessKeyId).toBe('ASIA1')
    broken = false
    // Not retried with every request.
    expect((await p.get()).accessKeyId).toBe('ASIA1')
    vi.advanceTimersByTime(61_000)
    expect((await p.get()).accessKeyId).toBe('ASIA2')
    broken = true
    vi.advanceTimersByTime(2 * HOUR)
    await expect(p.get()).rejects.toMatchObject({ code: 'connection-lost' })
  })

  test('a dismissed prompt is not repeated while the credentials are valid', async () => {
    let calls = 0
    const p = sharedProvider(() => ['prompt'], async () => { if (++calls > 1) throw new BackendError('login-canceled'); return issue(calls) })
    await p.get()
    vi.advanceTimersByTime(HOUR - 4 * 60_000)
    for (let i = 0; i < 3; i++) { await p.get(); vi.advanceTimersByTime(60_000) }
    expect(calls).toBe(2)
    vi.advanceTimersByTime(HOUR)
    await expect(p.get()).rejects.toMatchObject({ code: 'login-canceled' })
  })

  test('a late rejection of old credentials does not discard new ones', async () => {
    let n = 0
    const p = sharedProvider(() => ['invalidate'], async () => issue(++n))
    const old = await p.get()
    p.invalidate!(old)
    expect((await p.get()).accessKeyId).toBe('ASIA2')
    p.invalidate!(old)
    expect((await p.get()).accessKeyId).toBe('ASIA2')
  })

  test('cancels the attempt only when nobody waits any more', async () => {
    let aborted = false
    const load: Load = signal => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new BackendError('canceled')) })
      setTimeout(() => resolve(issue(1)), 1000)
    })
    const p = sharedProvider(() => ['abort'], load)
    const [first, second] = [new AbortController(), new AbortController()]
    const a = p.get(first.signal)
    const b = p.get(second.signal)
    first.abort()
    await expect(a).rejects.toMatchObject({ code: 'canceled' })
    expect(aborted).toBe(false)
    second.abort()
    await expect(b).rejects.toMatchObject({ code: 'canceled' })
    expect(aborted).toBe(true)
    // The next caller starts afresh.
    const c = p.get()
    await vi.advanceTimersByTimeAsync(1000)
    expect((await c).accessKeyId).toBe('ASIA1')
  })

  test('credentials that look expired on arrival are used until the server rejects them', async () => {
    let n = 0
    const p = sharedProvider(() => ['clock'], async () => issue(++n, -HOUR))
    for (let i = 0; i < 3; i++) expect((await p.get()).accessKeyId).toBe('ASIA1')
    p.invalidate!(await p.get())
    expect((await p.get()).accessKeyId).toBe('ASIA2')
  })

  test('is found again after answers became part of the bookmark', async () => {
    let role: string | undefined
    const load = vi.fn<Load>(async () => { role = 'admin'; return issue(1) })
    await sharedProvider(() => ['answers', role], load).get()
    await sharedProvider(() => ['answers', role], load).get()
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('static session tokens cannot be renewed', async () => {
    const keys = { accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't' }
    const p = staticProvider(keys)
    p.invalidate!(await p.get())
    await expect(p.get()).rejects.toMatchObject({ code: 'login-failure' })
    const long = staticProvider({ accessKeyId: 'AKIA', secretAccessKey: 's' })
    long.invalidate!(await long.get())
    expect((await long.get()).accessKeyId).toBe('AKIA')
  })
})
