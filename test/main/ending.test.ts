import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createEnding } from '../../src/main/ending.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

/** `app.quit()` as Electron does it: before-quit, then the windows close, then will-quit. */
function start(options: { active?: number; windowsStay?: boolean } = {}) {
  const log: string[] = []
  const state = { active: options.active ?? 0, windowsStay: options.windowsStay ?? false, answers: [] as ((yes: boolean) => void)[], stopped: Promise.withResolvers<void>() }
  const event = () => { const e = { prevented: false, preventDefault: () => { e.prevented = true } }; return e }
  const quit = () => {
    const before = event()
    ending.beforeQuit(before)
    if (before.prevented || state.windowsStay) return
    const will = event()
    ending.willQuit(will)
    if (!will.prevented) log.push('ended')
  }
  const ending = createEnding({
    quit, exit: () => { log.push('exit') }, restart: args => { log.push(`restart ${args.join(' ')}`) },
    active: () => state.active, ask: () => new Promise(resolve => { log.push('ask'); state.answers.push(resolve) }),
    stop: () => { log.push('stop'); return state.stopped.promise },
  })
  const settle = () => vi.advanceTimersByTimeAsync(0)
  return { ending, log, state, quit, settle, async finish() { state.stopped.resolve(); await settle() }, async answer(yes: boolean) { state.answers.shift()!(yes); await settle() } }
}

test('the engine is stopped once, however often the user quits', async () => {
  const a = start()
  a.quit(); a.quit(); a.quit()
  expect(a.log).toEqual(['stop'])
  await a.finish()
  expect(a.log).toEqual(['stop', 'ended'])
})

test('running transfers lead to one question', async () => {
  const a = start({ active: 1 })
  a.quit(); a.quit()
  expect(a.log).toEqual(['ask'])
  await a.answer(false)
  expect(a.log).toEqual(['ask'])
  a.quit()
  await a.answer(true)
  await a.finish()
  expect(a.log).toEqual(['ask', 'ask', 'stop', 'ended'])
})

test('an answer counts while windows still ask, but not for the next time', async () => {
  const a = start({ active: 1, windowsStay: true })
  a.quit()
  await a.answer(true)
  // The page of a window has kept it open, and the user agreed there as well.
  a.quit()
  expect(a.log).toEqual(['ask'])
  vi.advanceTimersByTime(3_600_000)
  a.quit()
  expect(a.log).toEqual(['ask', 'ask'])
})

test('a restart happens at the end, and not at all when the user stays', async () => {
  const a = start({ active: 1 })
  a.ending.endWith(() => { a.log.push('install'); return false })
  await a.answer(false)
  a.state.active = 0
  a.quit()
  await a.finish()
  expect(a.log).toEqual(['ask', 'stop', 'ended'])

  const b = start({ windowsStay: true })
  b.ending.endWith(() => { b.log.push('install'); return false })
  vi.advanceTimersByTime(3_600_000)
  b.state.windowsStay = false
  b.quit()
  await b.finish()
  expect(b.log).toEqual(['stop', 'ended'])

  const c = start()
  c.ending.endWith(() => { c.log.push('install'); return true })
  expect(c.log).toEqual(['stop'])
  await c.finish()
  // The installer ends the application itself.
  expect(c.log).toEqual(['stop', 'install'])
})

test('a second start during the end gets an application of its own', async () => {
  const a = start()
  expect(a.ending.startAgain(['a.txt'])).toBe(false)
  a.quit()
  expect(a.ending.startAgain(['b.txt'])).toBe(true)
  expect(a.ending.startAgain(['sftp://h/'])).toBe(true)
  await a.finish()
  expect(a.log).toEqual(['stop', 'restart b.txt sftp://h/', 'ended'])
})

test('a shutdown of the system does not wait for answers', async () => {
  const a = start({ active: 1 })
  a.ending.shutdown()
  a.ending.shutdown()
  expect(a.log).toEqual(['stop'])
  await a.finish()
  expect(a.log).toEqual(['stop', 'exit'])
})

test('an engine that fails to stop does not keep the application', async () => {
  const a = start()
  a.quit()
  a.state.stopped.reject(new Error('broken'))
  await a.settle()
  expect(a.log).toEqual(['stop', 'ended'])
})
