import type { PlatformServices } from '../core/contracts/index.ts'
import { toBackendError } from '../core/errors.ts'
import { createRpcClient } from '../shared/rpc.ts'
import type { PortLike } from '../shared/rpc.ts'
import { createEngine } from './engine.ts'
import type { Engine } from './engine.ts'
import type { EngineCommand, EngineReply, PlatformMethods } from './messages.ts'
import { createServices } from './services.ts'

/** The parts of Electron's `MessagePortMain` and `ParentPort` that are used here. */
interface MessagePortMain {
  postMessage(message: unknown): void
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  start(): void
}
interface ParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (e: { data: unknown; ports: MessagePortMain[] }) => void): unknown
}

function adapt(port: MessagePortMain): PortLike {
  return {
    post: message => port.postMessage(message),
    onMessage: listener => { port.on('message', e => listener(e.data)); port.start() },
    onClose: listener => { port.on('close', listener) },
  }
}

function platformServices(port: MessagePortMain): PlatformServices {
  const main = createRpcClient<PlatformMethods, Record<string, never>>(adapt(port))
  // Nobody waits for these; the main process is only gone when the application ends.
  const ignore = (result: Promise<void>) => { result.catch(() => undefined) }
  return {
    openExternal: url => main.call('openExternal', url),
    notify: (title, body, options) => ignore(main.call('notify', title, body, options)),
    resolveSystemProxy: url => main.call('resolveSystemProxy', url),
    setProgress: (fraction, active) => ignore(main.call('setProgress', fraction, active)),
    trash: path => main.call('trash', path),
    encrypt: plain => main.call('encrypt', plain),
    decrypt: cipher => main.call('decrypt', cipher),
  }
}

function serve(parent: ParentPort): void {
  let engine: Promise<Engine> | undefined
  /** Windows that connect before the engine is told to start. */
  const waiting: ((engine: Engine) => void)[] = []
  const reply = (message: EngineReply) => parent.postMessage(message)
  const run = (fn: (engine: Engine) => void) => { if (engine) engine.then(fn, () => undefined); else waiting.push(fn) }

  const start = async (command: Extract<EngineCommand, { type: 'init' }>, port: MessagePortMain): Promise<Engine> => {
    const services = await createServices(command.paths, platformServices(port))
    const { log } = services
    // A defect in one operation must not take down all windows and transfers.
    process.on('uncaughtException', e => log.error('Uncaught exception', { error: e.stack ?? String(e) }))
    process.on('unhandledRejection', e => log.error('Unhandled rejection', { error: e instanceof Error ? e.stack ?? String(e) : String(e) }))
    log.info('Engine started', { version: command.version, node: process.version, platform: `${process.platform} ${process.arch}` })
    return createEngine(services)
  }

  parent.on('message', ({ data, ports }) => {
    const command = data as EngineCommand
    const port = ports[0]
    if (command.type === 'init' && port && !engine) {
      engine = start(command, port)
      engine.then(() => reply({ type: 'ready' }), e => reply({ type: 'failed', error: toBackendError(e).toJSON() }))
      for (const fn of waiting.splice(0)) run(fn)
    } else if (command.type === 'connect-window' && port) run(e => e.connectWindow(adapt(port), command.windowId, command.kind))
    else if (command.type === 'disconnect-window') run(e => e.disconnectWindow(command.windowId))
  })
}

const { parentPort } = process as unknown as { parentPort?: ParentPort }
if (parentPort) serve(parentPort)
