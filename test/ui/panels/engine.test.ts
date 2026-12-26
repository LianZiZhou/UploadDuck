import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createAppPaths } from '../../../src/core/preferences/index.ts'
import { createEngine } from '../../../src/engine/engine.ts'
import type { Engine } from '../../../src/engine/engine.ts'
import { createServices } from '../../../src/engine/services.ts'
import type { EngineEvents, EngineMethods, RpcClient } from '../../../src/shared/api.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import { createRpcClient, portPair } from '../../../src/shared/rpc.ts'
import { createActivityStore } from '../../../src/ui/windows/activity/store.ts'
import { oauthProviders, registrationFor } from '../../../src/ui/windows/preferences/oauth.ts'
import { loadPrefStore } from '../../../src/ui/windows/preferences/store.ts'
import { isActive, statusText } from '../../../src/ui/windows/transfers/model.ts'
import { createTransferStore } from '../../../src/ui/windows/transfers/store.ts'

/** The stores of the windows connected to the real engine through the wire protocol; the local disk is the server. */
let root: string, engine: Engine
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 10 })

beforeEach(async () => {
  await mkdir(resolve('.tmp/ui-panels'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/ui-panels/engine-'))
  const sub = (name: string) => join(root, 'support', name)
  const paths = createAppPaths({ support: join(root, 'support'), bookmarks: sub('Bookmarks'), history: sub('History'), profiles: sub('Profiles'), sessions: sub('Sessions'), transfers: sub('Transfers'), logs: sub('Logs'), temp: sub('Temp'), downloads: sub('Downloads') })
  const services = await createServices(paths, { openExternal: async () => {}, notify() {}, resolveSystemProxy: async () => 'DIRECT', setProgress() {} })
  await services.preferences.set('rendezvous.enable', 'false')
  // Never touch the credential store of the computer that runs the test.
  const credentials = { load: async () => ({}), save: async () => {}, delete: async () => {}, loadTokens: async () => undefined, saveTokens: async () => {}, getSecret: async () => undefined, setSecret: async () => {} }
  engine = await createEngine({ ...services, credentials })
})
afterEach(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

function connect(id: string, kind: 'transfers' | 'preferences' | 'activity'): RpcClient<EngineMethods, EngineEvents> {
  const [local, remote] = portPair()
  engine.connectWindow(remote, id, kind)
  return createRpcClient<EngineMethods, EngineEvents>(local)
}
const fail = (e: unknown) => { throw e }

test('preferences are saved, reset and shown in other windows', async () => {
  const a = await loadPrefStore(connect('a', 'preferences'), fail)
  const b = await loadPrefStore(connect('b', 'transfers'), fail)
  a.set('connection.retry', '7')
  a.set('my.hidden.option', 'yes')
  await until(() => { expect([b.get('connection.retry'), b.get('my.hidden.option')]).toEqual(['7', 'yes']) })
  expect((await loadPrefStore(connect('c', 'preferences'), fail)).keys()).toContain('my.hidden.option')
  a.reset(['connection.retry', 'my.hidden.option'])
  await until(() => { expect(b.modified('connection.retry')).toBe(false) })
  expect(b.get('connection.retry')).toBe(DEFAULTS['connection.retry'])
  expect(b.keys()).not.toContain('my.hidden.option')
})

test('OAuth clients of the user stay editable, those of connection profiles do not', async () => {
  const client = connect('o', 'preferences')
  const store = await loadPrefStore(client, fail)
  const load = async () => oauthProviders((await client.call('profiles.list')).map(e => e.descriptor), store.get)
  const general = registrationFor({ id: 'unknown' })
  for (const p of await load()) expect([p.fixed, registrationFor(p.descriptor) === general], p.key).toEqual([false, false])
  expect((await load()).map(p => p.clientId)).toEqual(expect.arrayContaining(['azure-entra.oauth.clientid', 's3-s3-oidc-entra.oauth.clientid', 's3-s3-oidc-google.oauth.clientid']))

  // The engine puts the client of the user into the descriptors.
  await client.call('prefs.set', 'azure-entra.oauth.clientid', 'mine')
  await client.call('prefs.set', 'owncloud.oauth.clientid', 'shared')
  await until(async () => { expect((await load()).find(p => p.key === 'azure/entra')!.descriptor.oauth!.clientId).toBe('mine') })
  expect((await load()).filter(p => p.fixed)).toEqual([])

  const file = join(root, 'team.cyberduckprofile')
  await writeFile(file, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Protocol</key><string>onedrive</string><key>Vendor</key><string>team</string><key>Description</key><string>OneDrive (Team)</string><key>OAuth Client ID</key><string>from-profile</string></dict></plist>')
  await client.call('profiles.install', file)
  expect((await load()).filter(p => p.fixed).map(p => p.key)).toEqual(['onedrive/team'])
})

test('a real download runs through the transfer list', async () => {
  await mkdir(join(root, 'disk'))
  await mkdir(join(root, 'support', 'Downloads'), { recursive: true })
  await writeFile(join(root, 'disk', 'a.txt'), 'content')
  const client = connect('t', 'transfers')
  const store = createTransferStore(client, 10, fail)
  const host = await client.call('host.create', 'file')
  const path = (process.platform === 'win32' ? '/' : '') + join(root, 'disk', 'a.txt').replaceAll('\\', '/')
  const { id } = await client.call('transfers.add', { kind: 'download', host, roots: [{ remote: { path, type: 'file' } }] })
  const row = () => store.list().find(x => x.id === id)
  await until(() => { expect(row() && !isActive(row()!)).toBe(true) })
  expect([row()!.state, statusText(row()!), row()!.transferred]).toEqual(['complete', 'Transfer complete', 7])
  expect(await readFile(row()!.roots[0]!.local!, 'utf8')).toBe('content')
  await client.call('transfers.removeCompleted')
  await until(() => { expect(store.list()).toEqual([]) })
  store.close()
})

test('the activity list ends empty when the work is done', async () => {
  const client = connect('act', 'activity')
  const store = createActivityStore(client, 1, fail)
  const host = await client.call('host.create', 'file')
  const seen: string[] = []
  client.on('activity.changed', a => { seen.push(a.title) })
  await client.call('browser.connect', 'act', { ...host, defaultPath: (process.platform === 'win32' ? '/' : '') + root.replaceAll('\\', '/') })
  await until(() => { expect(seen.length).toBeGreaterThan(0); expect(store.list()).toEqual([]) })
  store.close()
})
