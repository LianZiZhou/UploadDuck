import type { MessagePortMain, ParentPort } from 'electron'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { BackendError } from '../../../src/core/errors.ts'
import type { EngineCommand, EngineReply, PlatformMethods } from '../../../src/engine/messages.ts'
import type { EngineEvents, EngineMethods } from '../../../src/shared/api.ts'
import { createRpcClient, serveRpc } from '../../../src/shared/rpc.ts'
import type { PortLike, RpcServer } from '../../../src/shared/rpc.ts'

/** Stand-in for the engine. `browser.command` doubles as a remote control for the tests. */
const { parentPort } = process as unknown as { parentPort: ParentPort }
const servers = new Map<string, RpcServer<EngineEvents>>()
const calls: unknown[][] = []
let platform: ReturnType<typeof createRpcClient<PlatformMethods, object>>
let init: Extract<EngineCommand, { type: 'init' }>

const portLike = (port: MessagePortMain): PortLike => ({
  post: m => port.postMessage(m),
  onMessage: l => { port.on('message', e => l(e.data)); port.start() },
  onClose: l => { port.on('close', l) },
})
const host = (hostname: string) => ({ uuid: `uuid-${hostname}`, protocol: 'sftp', hostname, port: 22 })

const methods = (windowId: string) => ({
  'browser.state': async () => undefined,
  'browser.connect': async (browser: string, h: ReturnType<typeof host>) => {
    const state = { id: browser, host: h } as unknown as EngineEvents['browser.state']
    servers.get(windowId)!.emit('browser.state', state)
    return state
  },
  'browser.list': async (_browser: string, directory: { path: string }) => {
    throw new BackendError('quota-exceeded', '552 Quota exceeded', { path: directory.path, status: 552, retryAfter: 1500 })
  },
  'browser.search': () => new Promise(() => {}),
  'browser.command': async (_browser: string, command: string) => {
    const [name, ...args] = JSON.parse(command) as [string, ...unknown[]]
    if (name === 'crash') setTimeout(() => process.exit(7), 20)
    else if (name === 'emit') for (const s of servers.values()) s.emit(args[0] as 'log', args[1] as never)
    else if (name === 'platform') return (platform.call as (...a: unknown[]) => Promise<unknown>)(...args)
    else if (name === 'calls') return calls
    else if (name === 'execute') (await import('node:child_process')).execFileSync(args[0] as string, args[1] as string[])
    else if (name === 'init') return init
  },
  'host.parse': async (url: string) => host(new URL(url).hostname || decodeURIComponent(url.split('/').pop()!)),
  'oauth.callback': async (url: string) => { calls.push(['oauth.callback', url]) },
  'prefs.set': async (key: string, value?: string) => { for (const s of servers.values()) s.emit('prefs.changed', { key, ...(value !== undefined && { value }) }) },
  'bookmarks.list': async () => [],
  'engine.shutdown': async () => { writeFileSync(`${init.paths.support}/shutdown.txt`, windowId) },
}) as unknown as EngineMethods

parentPort.on('message', ({ data, ports }) => {
  const command = data as EngineCommand
  if (command.type === 'init') {
    init = command
    platform = createRpcClient(portLike(ports[0]!))
    const file = `${command.paths.support}/fail-once.txt`
    if (existsSync(file)) {
      rmSync(file)
      parentPort.postMessage({ type: 'failed', error: new BackendError('local-access-denied', 'Folder is locked').toJSON() } satisfies EngineReply)
    }
  }
  if (command.type === 'connect-window') servers.set(command.windowId, serveRpc(portLike(ports[0]!), methods(command.windowId)))
})
