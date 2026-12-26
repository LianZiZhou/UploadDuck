import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Connector } from '../../../src/core/contracts/index.ts'
import { createAppPaths } from '../../../src/core/preferences/index.ts'
import { createEngine } from '../../../src/engine/engine.ts'
import type { Engine } from '../../../src/engine/engine.ts'
import { createServices } from '../../../src/engine/services.ts'
import { protocol } from '../../../src/protocols/b2/index.ts'
import type { EngineEvents, EngineMethods } from '../../../src/shared/api.ts'
import { createRpcClient, portPair } from '../../../src/shared/rpc.ts'
import { FakeCredentials } from '../../engine/support.ts'
import { file } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { B2Server, MASTER } from './server.ts'

/** The browser window on top of the real session. */
const descriptor = protocol.descriptors[0]!
let server: B2Server, root: string, engine: Engine
beforeEach(async () => {
  server = await new B2Server().start()
  await mkdir(resolve('.tmp/b2'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/b2/engine-'))
  const sub = (name: string) => join(root, name)
  const paths = createAppPaths({ support: root, bookmarks: sub('Bookmarks'), history: sub('History'), profiles: sub('Profiles'), sessions: sub('Sessions'), transfers: sub('Transfers'), logs: sub('Logs'), temp: sub('Temp'), downloads: sub('Downloads') })
  const services = await createServices(paths, { openExternal: async () => {}, notify() {}, resolveSystemProxy: async () => 'DIRECT', setProgress() {} })
  await services.preferences.set('rendezvous.enable', 'false')
  // The host name of B2 is fixed. Whatever it is, it leads to the test server, which names its other addresses itself.
  const { connector } = createTestContext()
  const local: Connector = { ...connector, connect: o => connector.connect(o.host === '127.0.0.1' ? o : { ...o, host: '127.0.0.1', port: server.port }) }
  const module = { ...protocol, createSession: (...[host, d, context]: Parameters<typeof protocol.createSession>) => protocol.createSession(host, d, { ...context, connector: local }) }
  const profiles = Object.assign(Object.create(services.profiles) as typeof services.profiles, { find: () => descriptor, module: async () => module })
  engine = await createEngine({ ...services, profiles, credentials: new FakeCredentials() })
})
afterEach(async () => {
  await engine.shutdown()
  await server.stop()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('b2 in the browser', () => {
  it('shows unfinished uploads with hidden files and deletes only them', async () => {
    const bucket = server.bucket('some-bucket')
    server.put(bucket, 'big.bin', 'finished')
    const { features } = await (async () => { const s = protocol.createSession(testHost(descriptor, { port: server.port }), descriptor, createTestContext({ credentials: { username: MASTER.id, password: MASTER.key } })); await s.connect(); return s })()
    await features.multipart!.create(file('/some-bucket/big.bin'), {})
    const [local, remote] = portPair()
    engine.connectWindow(remote, 'w', 'browser')
    const client = createRpcClient<EngineMethods, EngineEvents>(local)
    const prompts: string[] = []
    client.on('prompt', p => { prompts.push(p.kind); void client.call('prompt.respond', p.id, { ok: false } as never) })
    await client.call('browser.connect', 'w', { uuid: 'w', protocol: descriptor.id, hostname: '127.0.0.1', port: server.port, username: MASTER.id }, { username: MASTER.id, password: MASTER.key })
    const list = (versions: boolean) => client.call('browser.list', 'w', { path: '/some-bucket', type: 'volume' }, { refresh: true, versions })
    expect((await list(false)).map(i => [i.name, i.attributes.incompleteUpload])).toEqual([['big.bin', undefined]])
    const unfinished = (await list(true)).filter(i => i.attributes.incompleteUpload)
    expect(unfinished).toHaveLength(1)
    await client.call('files.delete', 'w', unfinished)
    expect(server.versions(bucket).map(v => v.action)).toEqual(['upload'])
    expect(prompts).toEqual([])
  })
})
