/** The logic of a browser window at the real engine: what it still holds of a vault that is locked or unlocked meanwhile. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PathRef } from '../../../src/core/contracts/index.ts'
import type { EngineEvents, EngineMethods } from '../../../src/shared/api.ts'
import { createRpcClient, portPair } from '../../../src/shared/rpc.ts'
import { directoryRef } from '../../../src/ui/windows/browser/items.ts'
import { folder, startEngine, testHost } from '../../engine/support.ts'
import type { Harness, TestServer } from '../../engine/support.ts'
import { testController } from './support.ts'

type T = Awaited<ReturnType<typeof testController>>
const EVENTS: (keyof EngineEvents)[] = ['browser.state', 'browser.reload', 'browser.closed', 'browser.error', 'browser.message', 'list.chunk', 'search.chunk']
let h: Harness, s: TestServer, t: T, local: string
/** Calls the engine for the same window without its logic, like another program part would. */
let call: <M extends keyof EngineMethods>(method: M, ...args: Parameters<EngineMethods[M]>) => ReturnType<EngineMethods[M]>
let passphrase: string | undefined

beforeEach(async () => {
  h = await startEngine(); s = h.server()
  const owner = await h.connect()
  await owner.call('files.mkvault', owner.id, folder('/'), 'v', { passphrase: 'correct' })
  await owner.call('files.mkdir', owner.id, folder('/v'), 'd')
  await owner.call('files.touch', owner.id, folder('/v/d'), 'mine.txt')
  // As long as another window has the vault open, transfers go through that one.
  await owner.call('browser.disconnect', owner.id)
  local = join(h.support, 'secret.txt')
  await writeFile(local, 'clear text')

  const [here, there] = portPair()
  h.engine.connectWindow(there, 'ui', 'browser')
  const client = createRpcClient<EngineMethods, EngineEvents>(here)
  call = client.call as typeof call
  passphrase = 'correct'
  client.on('prompt', p => { void client.call('prompt.respond', p.id, (passphrase === undefined ? null : { value: passphrase, save: false }) as never) })
  const methods = Object.fromEntries(Object.keys(h.engine.methods).filter(m => /^(browser|files|transfers)\./.test(m)).map(m => [m, (...args: unknown[]) => (client.call as (...a: unknown[]) => Promise<unknown>)(m, ...args)]))
  t = await testController({ id: 'ui', engine: methods as Partial<EngineMethods>, shell: { 'fs.stat': async () => ({ exists: true, directory: false, size: 10, modified: 0 }) } })
  for (const event of EVENTS) client.on(event, payload => t.duck.engine.emit(event, payload as never))
  await t.controller.connect(testHost())
})
afterEach(async () => { t.controller.dispose(); await h.dispose() })

const clear = () => [...s.nodes.values()].some(n => n.data.includes('clear text')) || s.paths().some(p => p.includes('secret.txt'))
const lock = () => call('files.lockVault', 'ui', folder('/v'))
const outdated = { code: 'vault-failure' }

describe('an upload into a folder of a vault that was locked meanwhile', () => {
  const targets: Record<string, () => Promise<PathRef>> = {
    'the vault itself, open in the window': async () => { await t.session.navigate(folder('/v')); return t.session.store.get().workdir! },
    'the vault itself, in the list': async () => { await t.session.navigate(folder('/v')); await t.session.navigate(folder('/')); return directoryRef(t.session.known('/v')!) },
    'a folder in the vault, open in the window': async () => { await t.session.navigate(folder('/v')); await t.session.navigate(t.session.known('/v/d')!); return t.session.store.get().workdir! },
    'a folder in the vault, in the list': async () => { await t.session.navigate(folder('/v')); return directoryRef(t.session.known('/v/d')!) },
  }
  it.each(Object.entries(targets))('%s', async (name, find) => {
    const directory = await find()
    await lock()
    const refused = await t.controller.operations.upload([local], directory).then(() => undefined, (e: unknown) => e)
    // A vault has no mark of its own: such an upload is refused by the transfer, before anything is stored.
    if (name.startsWith('a folder')) expect(refused).toMatchObject(outdated)
    else await vi.waitFor(async () => expect((await call('transfers.list')).map(x => x.state)).toEqual(['failed']), 5000)
    expect(clear()).toBe(false)
  })
})

it('names in a vault are not shown anymore after it was locked', async () => {
  passphrase = 'correct'
  await t.session.navigate(folder('/v'))
  await t.session.navigate(t.session.known('/v/d')!)
  expect(t.names()).toEqual(['mine.txt'])
  await t.session.go(-1)
  passphrase = undefined
  await lock()
  await vi.waitFor(() => expect(t.names()).toContain('vault.cryptomator'))
  await t.session.go(1)
  expect(t.names()).not.toContain('mine.txt')
})

it('neither in an unfolded folder nor in search results', async () => {
  await t.session.navigate(folder('/v'))
  await t.session.navigate(folder('/'))
  await t.session.toggle(t.session.known('/v')!, true)
  await t.session.toggle(t.session.known('/v/d')!, true)
  expect(t.names()).toEqual(['v', 'd', 'mine.txt'])
  await t.session.find('mine')
  await vi.waitFor(() => expect(t.names()).toContain('mine.txt'))
  passphrase = undefined
  await lock()
  await vi.waitFor(() => expect(t.names()).not.toContain('mine.txt'))
  t.session.setFilter('')
  await vi.waitFor(() => expect(t.names()).toContain('vault.cryptomator'))
  expect(t.names()).not.toContain('mine.txt')
})

it('a folder that was visited encrypted is usable after unlocking', async () => {
  passphrase = undefined
  await lock()
  await t.session.navigate(folder('/v'))
  await t.session.navigate(t.session.known('/v/d')!)
  await t.session.go(-1)
  passphrase = 'correct'
  await call('files.unlockVault', 'ui', folder('/v'))
  await vi.waitFor(() => expect(t.names()).toEqual(['d']))
  expect(t.session.folder('/v/d')).toMatchObject({ vault: { path: '/v', unlocked: true } })
  await t.controller.operations.upload([local], t.session.folder('/v/d'))
  await vi.waitFor(async () => expect((await call('browser.list', 'ui', folder('/v/d'), { refresh: true })).map(i => i.name)).toContain('secret.txt'), 5000)
  expect(clear()).toBe(false)
})
