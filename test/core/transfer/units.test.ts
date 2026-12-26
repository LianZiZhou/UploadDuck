import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { parsePlist } from '../../../src/core/plist/index.ts'
import { compareTime, sameVersion } from '../../../src/core/transfer/compare.ts'
import { DigestSet, Journal } from '../../../src/core/transfer/journal.ts'
import { originUrl, whereFroms, zoneIdentifier } from '../../../src/core/transfer/marks.ts'
import { numbered, renamed, sanitizeLocalName, temporaryName } from '../../../src/core/transfer/names.ts'
import { Progress, SpeedMeter } from '../../../src/core/transfer/progress.ts'
import { Slots } from '../../../src/core/transfer/slots.ts'
import { Spool } from '../../../src/core/transfer/spool.ts'
import { meter } from '../../../src/core/transfer/streams.ts'
import { Targets } from '../../../src/core/transfer/targets.ts'
import { Throttle } from '../../../src/core/transfer/throttle.ts'
import { relativeLink } from '../../../src/core/transfer/walk.ts'
import { testHost } from '../../support/context.ts'
import { memoryDescriptor } from '../../support/memory.ts'
import { memoryPreferences } from './support.ts'
import { readSettings } from '../../../src/core/transfer/settings.ts'

const log = { debug() {}, info() {}, warn() {}, error() {} }
const temporary = (name: string) => join(resolve('.tmp/transfer'), name)

describe('names', () => {
  it('makes names valid for each system', () => {
    const names = ['a:b*?.txt', 'CON', 'com1.log', 'nul .txt', 'end. ', '..', '.', '', 'a/b', 'tab\t', 'ok name.txt']
    expect(names.map(n => sanitizeLocalName(n, 'win32'))).toEqual(['a_b__.txt', '_CON', '_com1.log', '_nul .txt', 'end__', '__', '_', '_', 'a_b', 'tab_', 'ok name.txt'])
    expect(names.map(n => sanitizeLocalName(n, 'linux'))).toEqual(['a:b*?.txt', 'CON', 'com1.log', 'nul .txt', 'end. ', '__', '_', '_', 'a_b', 'tab\t', 'ok name.txt'])
    expect(sanitizeLocalName('a/b', 'darwin')).toBe('a:b')
  })
  it('shortens long names but keeps the extension', () => {
    expect(sanitizeLocalName('x'.repeat(300) + '.jpeg', 'win32')).toBe('x'.repeat(250) + '.jpeg')
    const linux = sanitizeLocalName('ü'.repeat(200) + '.txt', 'linux')
    expect(linux).toBe('ü'.repeat(125) + '.txt')
    expect(sanitizeLocalName('😀'.repeat(200), 'win32')).toBe('😀'.repeat(127))
  })
  it('applies the formats', () => {
    const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime()
    expect(renamed('a.tar.gz', '{0} ({1}){2}', stamp)).toBe('a.tar (2026-01-02 03-04-05).gz')
    expect(renamed('.profile', '{0}-{1}{2}', stamp, 2)).toBe('.profile-2026-01-02 03-04-05 2')
    expect(renamed('a', 'broken', stamp)).toBe('a (2026-01-02 03-04-05)')
    expect([numbered('a.b', 2), temporaryName('$&.txt', "'{0}-{1}'", 'id')]).toEqual(['a (2).b', '$&.txt-id'])
  })
  it('builds relative links', () => {
    expect([relativeLink('/a/b/link', '/a/c/d'), relativeLink('/a/link', '/a'), relativeLink('/link', '/x')]).toEqual(['../c/d', '.', 'x'])
  })
})

describe('origin of downloads', () => {
  it('contains no user name', () => {
    const url = originUrl(testHost(memoryDescriptor, { username: 'me', port: 99 }), memoryDescriptor, '/a b/ü')
    expect(url).toBe('memory://127.0.0.1:99/a%20b/%C3%BC')
    expect(zoneIdentifier(undefined)).toBe('[ZoneTransfer]\r\nZoneId=3\r\n')
  })
  it('writes a binary property list that can be parsed', () => {
    for (const urls of [['https://a/b'], ['x'.repeat(14), 'y'.repeat(15), 'z'.repeat(300)], ['ünï']]) expect(parsePlist(whereFroms(urls))).toEqual(urls)
  })
})

describe('spool', () => {
  it('keeps the order across memory and disk and removes its file', () => {
    const path = temporary('spool-test'), spool = new Spool<{ n: number }>(path, 10)
    const out: number[] = []
    let next = 0
    for (const [push, shift] of [[95, 30], [3, 60], [200, 100], [1, 109]] as const) {
      for (let i = 0; i < push; i++) spool.push({ n: next++ })
      for (let i = 0; i < shift; i++) out.push(spool.shift()!.n)
    }
    expect(spool.length).toBe(0)
    expect(spool.shift()).toBeUndefined()
    expect(out).toEqual(Array.from({ length: next }, (_, i) => i))
    expect(existsSync(path)).toBe(true)
    spool.close()
    expect(existsSync(path)).toBe(false)
  })
})

describe('journal', () => {
  it('remembers keys compactly', () => {
    const set = new DigestSet()
    for (let i = 0; i < 20_000; i++) expect(set.add(`k${i}`)).toBe(true)
    expect(set.add('k77')).toBe(false)
    expect([set.size, set.has('k19999'), set.has('other')]).toEqual([20_000, true, false])
  })
  it('survives in a file unless it is discarded', async () => {
    const path = temporary('journal-test')
    const first = new Journal(path, log)
    await first.open(false)
    for (let i = 0; i < 3000; i++) first.add(`k${i}`)
    await first.flush()
    const second = new Journal(path, log)
    await second.open(true)
    expect([second.has('k0'), second.has('k2999'), second.has('k3000')]).toEqual([true, true, false])
    const third = new Journal(path, log)
    await third.open(false)
    expect(third.has('k0')).toBe(false)
    expect(existsSync(path)).toBe(false)
  })
  it('begins entries at once and drops one that a crash has cut off', async () => {
    const path = temporary('journal-cut'), first = new Journal(path, log)
    await first.open(false)
    await Promise.all(['a', 'b', 'c'].map(k => first.begin(k)))
    expect(readFileSync(path)).toHaveLength(24)
    appendFileSync(path, Buffer.alloc(3, 1))
    const second = new Journal(path, log)
    await second.open(true)
    await second.begin('d')
    const third = new Journal(path, log)
    await third.open(true)
    expect(['a', 'b', 'c', 'd', 'e'].map(k => third.has(k))).toEqual([true, true, true, true, false])
  })
})

it('lets writers of one target wait for each other, but not for others', async () => {
  const targets = new Targets(), signal = new AbortController().signal, order: string[] = []
  let release: () => void = () => undefined
  const first = targets.use('x', signal, async waited => { order.push(`1 ${waited}`); await new Promise<void>(r => { release = r }) })
  const abort = new AbortController(), stopped = targets.use('x', abort.signal, async () => { order.push('stopped') })
  const second = targets.use('x', signal, async waited => { order.push(`2 ${waited}`) })
  await targets.use('y', signal, async waited => { order.push(`y ${waited}`) })
  abort.abort()
  await expect(stopped).rejects.toMatchObject({ code: 'canceled' })
  release()
  await Promise.all([first, second])
  await targets.use('x', signal, async waited => { order.push(`3 ${waited}`) })
  expect(order).toEqual(['1 false', 'y false', '2 true', '3 false'])
})

describe('throttle', () => {
  it('shares the rate between callers and wakes them when it is lifted', async () => {
    const throttle = new Throttle(200_000), from = performance.now()
    let bytes = 0
    const caller = async () => { while (performance.now() - from < 600) { const n = throttle.piece === Infinity ? 1000 : throttle.piece; await throttle.take(n); bytes += n } }
    await Promise.all([caller(), caller(), caller()])
    const rate = bytes / (performance.now() - from) * 1000
    expect(rate).toBeGreaterThan(130_000); expect(rate).toBeLessThan(420_000)
    throttle.setRate(10)
    throttle.take(1000)
    const waiting = throttle.take(1000)!, change = performance.now()
    throttle.setRate(undefined)
    await waiting
    expect(performance.now() - change).toBeLessThan(50)
    expect(throttle.take(1e9)).toBeUndefined()
  })
})

it('does not collect listeners while an upload waits for a slow server', async () => {
  const progress = new Progress(), signal = new AbortController().signal, throttle = new Throttle()
  const source = Readable.from((function* () { for (let i = 0; i < 200; i++) yield Buffer.alloc(300_000) })(), { objectMode: false })
  const data = meter(source, progress.begin('x'), { signal, throttle: () => throttle })
  await data.ready()
  let most = 0, bytes = 0
  for await (const chunk of data.stream as AsyncIterable<Buffer>) { bytes += chunk.length; most = Math.max(most, data.stream.listenerCount('close') + data.stream.listenerCount('drain')) }
  expect([bytes, progress.transferred]).toEqual([60_000_000, 60_000_000])
  expect(most).toBeLessThan(8)
  data.close()
})

it('hands out slots in order, also after the limit and waiting callers change', async () => {
  const slots = new Slots(1), signal = new AbortController().signal, order: number[] = []
  let release: () => void = () => undefined
  const first = slots.use(signal, () => new Promise<void>(r => { release = r }))
  await Promise.resolve()
  const abort = new AbortController()
  const canceled = slots.use(abort.signal, async () => { order.push(0) })
  const others = [1, 2].map(n => slots.use(signal, async () => { order.push(n) }))
  abort.abort()
  await expect(canceled).rejects.toMatchObject({ code: 'canceled' })
  expect(slots.full).toBe(true)
  slots.limit = 2
  await Promise.all(others)
  release()
  await first
  expect(order).toEqual([1, 2])
  expect(slots.full).toBe(false)
})

it('averages the speed over the last seconds', () => {
  const meter = new SpeedMeter()
  expect(meter.rate(1000)).toBe(0)
  for (let t = 1000; t < 11_000; t += 100) meter.add(1000, t)
  expect(meter.rate(11_000)).toBeGreaterThan(9000); expect(meter.rate(11_000)).toBeLessThan(11_000)
  expect(meter.rate(14_000)).toBeLessThan(6000)
  expect(meter.rate(30_000)).toBe(0)
})

it('compares dates within the precision of the coarser one', () => {
  const t = Date.UTC(2024, 0, 1, 10, 20, 30)
  expect([compareTime(t, t + 1500), compareTime(t, t + 2500), compareTime(t, t - 2500), compareTime(t, undefined)]).toEqual([0, -1, 1, undefined])
  expect([compareTime(t, t - 30_000), compareTime(t - 30_000, t + 40_000)]).toEqual([0, -1])
})

it('reads filters and ignores invalid expressions', () => {
  const settings = (values: Record<string, string>) => readSettings(memoryPreferences(values), 'download', log)
  const defaults = settings({})
  expect(['CVS', '.svn', '.DS_Store', 'a~.txt', 'CVS2', 'x.svn', 'b.duckpart'].map(n => defaults.accept(n, false))).toEqual([false, false, false, false, true, true, false])
  expect(settings({ 'queue.download.skip.regex': '(' }).accept('a', false)).toBe(true)
  expect(settings({ 'queue.download.skip.enable': 'false' }).accept('CVS', true)).toBe(true)
  expect(settings({ 'queue.download.permissions.default': 'true', 'queue.download.permissions.file.default': '640' }).permissions).toEqual({ file: 0o640, folder: 0o755, preserve: false })
})

it('recognises the same version of a file in a listing and in its attributes', () => {
  const t = Date.UTC(2024, 0, 1, 10, 20, 30), minute = Date.UTC(2024, 0, 1, 10, 20), file = { folder: false, size: 1, modified: t }
  const same = (b: object, a: object = {}) => sameVersion({ ...file, ...a }, { ...file, ...b })
  expect([same({}), same({ size: 2 }), same({ modified: t + 1000 }), same({ modified: t + 5000 }), same({ folder: true })]).toEqual([true, false, true, false, false])
  // Listings of S3 show another date than the file, but the same ETag.
  expect([same({ etag: 'a', modified: 0 }, { etag: 'a' }), same({ etag: 'b' }, { etag: 'a' }), same({ etag: 'a' })]).toEqual([true, false, true])
  // Listings of FTP servers have minutes, and perhaps the time zone of the server.
  expect([same({ modified: minute }), same({ modified: minute + 2 * 3_600_000 }), same({ modified: minute + 7 * 60_000 }), same({ modified: t + 30 * 86_400_000 })]).toEqual([true, true, false, false])
})

it('takes a date without seconds for the beginning of its minute', () => {
  const minute = Date.UTC(2024, 0, 1, 10, 20)
  expect([compareTime(minute, minute + 59_000), compareTime(minute + 59_000, minute), compareTime(minute, minute - 30_000), compareTime(minute, minute + 61_000)]).toEqual([0, 0, 1, -1])
})
