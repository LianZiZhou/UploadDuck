import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { bandwidthItems, bandwidthLabel, parseBandwidths } from '../../../src/ui/windows/transfers/bandwidth.ts'
import { isTyping, keyLabel, matchesKey } from '../../../src/ui/windows/transfers/keys.ts'
import { canOpen, canShow, filterTransfers, progressText, progressValue, statusText, summary, transferIcon } from '../../../src/ui/windows/transfers/model.ts'
import { createTransferStore } from '../../../src/ui/windows/transfers/store.ts'
import { fakeEngine, transfer } from './engine.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const flush = () => vi.advanceTimersByTimeAsync(100)

describe('transfer store', () => {
  test('shows the newest transfer first and keeps unchanged entries identical', async () => {
    const engine = fakeEngine({ 'transfers.list': async () => [transfer('a'), transfer('b')] })
    const store = createTransferStore(engine)
    await flush()
    const [b, a] = store.list()
    expect([b!.id, a!.id]).toEqual(['b', 'a'])
    engine.emit('transfer.changed', transfer('a', { transferred: 5 }))
    engine.emit('transfer.changed', transfer('c'))
    await flush()
    expect(store.list().map(x => x.id)).toEqual(['c', 'b', 'a'])
    expect(store.list()[1]).toBe(b)
    expect(store.list()[2]!.transferred).toBe(5)
  })

  test('publishes many updates at once', async () => {
    const engine = fakeEngine({ 'transfers.list': async () => Array.from({ length: 1000 }, (_, i) => transfer(`t${i}`)) })
    const store = createTransferStore(engine)
    await flush()
    const listener = vi.fn()
    store.subscribe(listener)
    for (let round = 1; round <= 20; round++) for (let i = 0; i < 1000; i++) engine.emit('transfer.changed', transfer(`t${i}`, { transferred: round }))
    expect(listener).not.toHaveBeenCalled()
    await flush()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.list()).toHaveLength(1000)
    expect(store.list().every(x => x.transferred === 20)).toBe(true)
  })

  test('events that arrive before the list win over it', async () => {
    let answer!: (list: ReturnType<typeof transfer>[]) => void
    const engine = fakeEngine({ 'transfers.list': () => new Promise(r => { answer = r }) })
    const store = createTransferStore(engine)
    engine.emit('transfer.changed', transfer('a', { state: 'complete' }))
    engine.emit('transfer.changed', transfer('new'))
    engine.emit('transfer.removed', { id: 'b' })
    answer([transfer('a'), transfer('b')])
    await flush()
    expect(store.list().map(x => [x.id, x.state])).toEqual([['new', 'running'], ['a', 'complete']])
  })

  test('starts again with a new engine process', async () => {
    let round = 0
    const pending: { answer: (list: ReturnType<typeof transfer>[]) => void; fail: (e: Error) => void }[] = []
    const engine = fakeEngine({ 'transfers.list': () => round++ ? new Promise((answer, fail) => { pending.push({ answer, fail }) }) : Promise.resolve([transfer('a'), transfer('b')]) })
    const errors = vi.fn()
    const store = createTransferStore(engine, 100, errors)
    await flush()
    engine.emit('transfer.removed', { id: 'b' })
    engine.emit('engine.restarted', null)
    // This process ended as well before it could answer.
    engine.emit('engine.restarted', null)
    engine.emit('transfer.changed', transfer('a', { state: 'stopped' }))
    pending[0]!.answer([transfer('a'), transfer('old')])
    await flush()
    // The old list stays until the new one is there; the late answer never counts.
    expect(store.list().map(x => x.id)).not.toContain('old')
    pending[1]!.answer([transfer('a', { state: 'stopped' }), transfer('b', { state: 'stopped' })])
    await flush()
    expect(store.list().map(x => [x.id, x.state])).toEqual([['b', 'stopped'], ['a', 'stopped']])
    engine.emit('engine.restarted', null)
    pending[2]!.fail(new Error('gone'))
    await flush()
    expect(store.list()).toEqual([])
    expect(errors).not.toHaveBeenCalled()
  })

  test('stops listening when closed', async () => {
    const engine = fakeEngine({ 'transfers.list': async () => [] })
    const store = createTransferStore(engine)
    await flush()
    engine.emit('transfer.changed', transfer('a'))
    store.close()
    expect(engine.listening()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('transfer rows', () => {
  test('status and progress of a running transfer', () => {
    const x = transfer('a', { message: 'Downloading {0}', currentFile: 'photo-07.jpg', transferred: 1_830_112, size: 5_120_400, speed: 412_300, remaining: 8, files: { done: 6, failed: 0, skipped: 0, total: 24 } })
    expect(statusText(x)).toBe('Downloading photo-07.jpg, 6 of 24 files')
    expect(progressText(x)).toBe('1.7 MB of 4.9 MB (35%), 402.6 KB/sec, 8 seconds remaining')
    expect(progressValue(x)).toBeCloseTo(0.357, 3)
  })
  test('failures name the reason', () => {
    const x = transfer('a', { state: 'failed', transferred: 1, size: 2, error: { name: 'BackendError', code: 'quota-exceeded', title: 'Insufficient disk space', message: '552 Quota exceeded' } })
    expect(statusText(x)).toBe('Transfer incomplete. Insufficient disk space: 552 Quota exceeded')
    expect(progressText(x)).toBe('1 B of 2 B (50%)')
    expect(transferIcon(x)).toEqual({ name: 'download', badge: 'error' })
  })
  test('the bar is a marquee until the size is known and hidden when there is nothing to show', () => {
    expect(progressValue(transfer('a', { state: 'preparing', size: 10 }))).toBeUndefined()
    expect(progressValue(transfer('a'))).toBeUndefined()
    expect(progressValue(transfer('a', { state: 'queued' }))).toBeNull()
    expect(progressValue(transfer('a', { state: 'complete', size: 1 }))).toBeNull()
    expect(progressValue(transfer('a', { size: 0 }))).toBe(1)
    expect(progressText(transfer('a', { state: 'queued' }))).toBe('')
    expect(statusText(transfer('a', { state: 'preparing', files: { done: 0, failed: 0, skipped: 0, total: 9 } }))).toBe('Preparing...')
  })
  test('opens only files that are there', () => {
    expect(canOpen(transfer('a'))).toBe(false)
    expect(canShow(transfer('a', { transferred: 1 }))).toBe(true)
    expect(canOpen(transfer('a', { state: 'complete' }))).toBe(true)
    expect(canOpen(transfer('a', { kind: 'upload', state: 'failed' }))).toBe(true)
    expect(canShow(transfer('a', { kind: 'copy', state: 'complete' }))).toBe(false)
  })
  test('filters by state, kind and words', () => {
    const list = [transfer('a'), transfer('b', { kind: 'upload', state: 'failed' }), transfer('c', { state: 'complete', host: { uuid: 'x', protocol: 'ftp', hostname: 'mirror.example.org', port: 21, nickname: 'Public Mirror' } })]
    const ids = (...args: [Parameters<typeof filterTransfers>[1], string]) => filterTransfers(list, ...args).map(x => x.id)
    expect(filterTransfers(list, 'all', ' ')).toBe(list)
    expect(ids('active', '')).toEqual(['a'])
    expect(ids('incomplete', '')).toEqual(['b'])
    expect(ids('upload', '')).toEqual(['b'])
    expect(ids('all', 'MIRROR public')).toEqual(['c'])
    expect(ids('all', 'downloads b.bin')).toEqual(['b'])
    expect(ids('complete', 'www')).toEqual([])
  })
  test('totals', () => {
    expect(summary([transfer('a', { speed: 10 }), transfer('b', { speed: 5 }), transfer('c', { state: 'queued', speed: 99 }), transfer('d', { state: 'stopped', speed: 7 })])).toEqual({ active: 3, speed: 15 })
  })
})

describe('bandwidth', () => {
  test('parses the preference leniently', () => {
    expect(parseBandwidths('102400, 5120,x,,-1,5120')).toEqual([5120, 102400])
  })
  test('labels', () => {
    expect([-1, 5120, 1_048_576, 1500].map(bandwidthLabel)).toEqual(['Unlimited Bandwidth', '5 KB/sec', '1 MB/sec', '1.5 KB/sec'])
  })
  test('adds the current limit when it is not in the list', () => {
    expect(bandwidthItems([5120, 10240], 7168).map(x => x.value)).toEqual(['-1', '5120', '7168', '10240'])
    expect(bandwidthItems([5120], -1).map(x => x.value)).toEqual(['-1', '5120'])
  })
})

describe('keyboard', () => {
  const press = (key: string, x = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...x })
  test('matches modifiers exactly', () => {
    expect(matchesKey('CmdOrCtrl+Shift+R', press('R', { ctrlKey: true, shiftKey: true }), false)).toBe(true)
    expect(matchesKey('CmdOrCtrl+R', press('R', { ctrlKey: true, shiftKey: true }), false)).toBe(false)
    expect(matchesKey('CmdOrCtrl+R', press('r', { metaKey: true }), true)).toBe(true)
    expect(matchesKey('CmdOrCtrl+R', press('r', { ctrlKey: true }), true)).toBe(false)
    expect(matchesKey('Delete', press('Delete'), false)).toBe(true)
  })
  test('labels', () => {
    expect(keyLabel('CmdOrCtrl+Shift+Delete', false)).toBe('Ctrl+Shift+Del')
    expect(keyLabel('CmdOrCtrl+R', true)).toBe('⌘R')
  })
  test('text boxes keep their keys', () => {
    expect(isTyping(press('Delete', { target: { tagName: 'INPUT' } }))).toBe(true)
    expect(isTyping(press('f', { ctrlKey: true, target: { tagName: 'INPUT' } }))).toBe(false)
    expect(isTyping(press('Delete', { target: { tagName: 'DIV' } }))).toBe(false)
  })
})
