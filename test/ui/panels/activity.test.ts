import { expect, test } from 'vitest'
import { createActivityStore } from '../../../src/ui/windows/activity/store.ts'
import type { ActivityInfo } from '../../../src/shared/api.ts'
import { fakeEngine } from './engine.ts'

const task = (id: string, state: ActivityInfo['state'], startedAt: number): ActivityInfo => ({ id, title: id, state, startedAt })
const settle = (ms = 15) => new Promise(r => setTimeout(r, ms))

test('running tasks come first and short tasks never appear', async () => {
  const engine = fakeEngine({ 'activities.list': async () => [task('w', 'waiting', 1), task('r', 'running', 3)] })
  const store = createActivityStore(engine, 5)
  const seen = new Set<string>()
  store.subscribe(() => { for (const a of store.list()) seen.add(a.id) })
  await settle()
  expect(store.list().map(a => a.id)).toEqual(['r', 'w'])
  engine.emit('activity.changed', task('short', 'running', 4))
  engine.emit('activity.removed', { id: 'short' })
  engine.emit('activity.changed', task('w', 'running', 1))
  await settle()
  expect(store.list().map(a => a.id)).toEqual(['w', 'r'])
  expect(seen.has('short')).toBe(false)
  store.close()
  expect(engine.listening()).toBe(0)
})

test('forgets the tasks of an engine process that has ended', async () => {
  let list = [task('dead', 'running', 1)]
  const engine = fakeEngine({ 'activities.list': async () => list })
  const store = createActivityStore(engine, 1)
  await settle()
  expect(store.list()).toHaveLength(1)
  list = []
  engine.emit('engine.restarted', null)
  await settle()
  expect(store.list()).toEqual([])
  store.close()
})

test('tasks that end while the list is loading stay away', async () => {
  const engine = fakeEngine({ 'activities.list': async () => { await settle(5); return [task('done', 'running', 1), task('open', 'running', 2)] } })
  const store = createActivityStore(engine, 1)
  engine.emit('activity.removed', { id: 'done' })
  await settle(30)
  expect(store.list().map(a => a.id)).toEqual(['open'])
  store.close()
})
