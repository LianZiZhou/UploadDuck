import { describe, expect, it, vi } from 'vitest'
import { BackendError } from '../../src/core/errors.ts'
import { runOnce } from '../../src/core/util/async.ts'

describe('runOnce', () => {
  const fails = (...codes: (ConstructorParameters<typeof BackendError>[0] | undefined)[]) => vi.fn(async () => { const c = codes.shift(); if (c) throw new BackendError(c); return 'sent' })
  const options = { retries: 2, delay: 1 }
  it('finds the outcome after a lost answer instead of sending again', async () => {
    const run = fails('connection-lost')
    expect(await runOnce(run, async () => 'found', options)).toBe('found')
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('explains the conflict that the first attempt has caused', async () => {
    const check = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('found')
    expect(await runOnce(fails('connection-lost', 'conflict'), check, options)).toBe('found')
  })
  it('passes on failures that are certain', async () => {
    const check = vi.fn(async () => 'found')
    await expect(runOnce(fails('conflict'), check, options)).rejects.toMatchObject({ code: 'conflict' })
    expect(check).not.toHaveBeenCalled()
    await expect(runOnce(fails('connection-lost', 'conflict'), async () => undefined, options)).rejects.toMatchObject({ code: 'conflict' })
    await expect(runOnce(fails('connection-lost'), async () => { throw new Error('offline') }, { retries: 0 })).rejects.toMatchObject({ code: 'connection-lost' })
  })
  it('stops when cancelled', async () => {
    const controller = new AbortController()
    const run = fails('connection-lost')
    await expect(runOnce(run, async () => { controller.abort(); return undefined }, { ...options, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    expect(run).toHaveBeenCalledTimes(1)
  })
})
