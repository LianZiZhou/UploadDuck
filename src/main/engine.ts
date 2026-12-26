import { MessageChannelMain, utilityProcess } from 'electron'
import type { MessagePortMain, UtilityProcess } from 'electron'
import type { AppPaths, Logger } from '../core/contracts/index.ts'
import type { SerializedError } from '../core/errors.ts'
import { BackendError } from '../core/errors.ts'
import type { ClientKind, EngineCommand, EngineReply, PlatformMethods } from '../engine/messages.ts'
import { reconnectingClient } from '../preload/reconnect.ts'
import type { EngineEvents, EngineMethods, RpcClient, WindowKind } from '../shared/api.ts'
import { serveRpc } from '../shared/rpc.ts'
import { mainPort } from './ports.ts'

const SHUTDOWN_TIMEOUT = 10_000
/** A process that ends this often within a minute has a permanent problem. */
const MAX_CRASHES = 3

export interface EngineProcess {
  /** Channel of the main process itself. Calls wait while the engine starts. */
  readonly client: RpcClient<EngineMethods, EngineEvents>
  /** Opens a channel for a window and returns the port for its page. Throws when the engine is gone for good. */
  connect(windowId: string, kind: WindowKind): MessagePortMain
  /** Lets the engine finish its work, then ends it. */
  stop(): Promise<void>
}
export interface EngineProcessOptions {
  module: string
  paths: AppPaths
  version: string
  locale: string
  platform: PlatformMethods
  log: Logger
  /** The process has ended unexpectedly. */
  onLost(error: SerializedError): void
  /** A new process has replaced the lost one; windows need new ports. */
  onRestarted(): void
  /** Resolves true to try once more. */
  onFailed(error: SerializedError): Promise<boolean>
}

export function startEngine(options: EngineProcessOptions): EngineProcess {
  const { log } = options
  const main = reconnectingClient<EngineMethods, EngineEvents>()
  const crashes: number[] = []
  let child: UtilityProcess | undefined
  let failure: SerializedError | undefined
  let stopping = false

  const post = (message: EngineCommand, port: MessagePortMain) => child!.postMessage(message, [port])
  const connect = (windowId: string, kind: ClientKind) => {
    const { port1, port2 } = new MessageChannelMain()
    post({ type: 'connect-window', windowId, kind }, port1)
    return port2
  }

  function start(): void {
    failure = undefined
    const process = child = utilityProcess.fork(options.module, [], { serviceName: 'UploadDuck Engine', stdio: 'pipe' })
    for (const stream of [process.stdout, process.stderr]) stream?.on('data', (data: Buffer) => log.warn(`engine: ${data.toString().trimEnd()}`))
    // The process stays alive after a failed start but serves nothing.
    process.on('message', (reply: EngineReply) => { if (reply.type === 'failed') { failure = reply.error; process.kill() } })
    process.once('exit', code => { if (child === process) ended(code) })
    const { port1, port2 } = new MessageChannelMain()
    serveRpc(mainPort(port2), options.platform)
    post({ type: 'init', paths: options.paths, version: options.version, locale: options.locale }, port1)
    main.attach(mainPort(connect('main', 'main')))
  }

  function ended(code: number): void {
    child = undefined
    main.detach()
    if (stopping) return
    const now = Date.now()
    crashes.push(now)
    log.error('Engine process ended', { code, reason: failure?.message })
    const error = failure ?? new BackendError('connection-lost', 'The background process stopped unexpectedly. Its connections are closed.').toJSON()
    // An engine that reports why it cannot start will not start the next time either.
    if (!failure && crashes.filter(t => now - t < 60_000).length < MAX_CRASHES) {
      options.onLost(error)
      start()
      options.onRestarted()
      return
    }
    failure = error
    main.fail(error)
    void options.onFailed(error).then(again => {
      if (!again || stopping) return
      crashes.length = 0
      start()
      options.onRestarted()
    })
  }

  start()
  return {
    client: main.client,
    connect(windowId, kind) {
      if (!child) throw BackendError.fromJSON(failure!)
      return connect(windowId, kind)
    },
    async stop() {
      stopping = true
      const process = child
      if (!process) return
      const exited = new Promise<void>(resolve => { process.once('exit', () => resolve()) })
      const timer = Promise.withResolvers<void>()
      const timeout = setTimeout(() => { log.warn('Engine did not finish in time'); timer.resolve() }, SHUTDOWN_TIMEOUT)
      await Promise.race([main.client.call('engine.shutdown').catch((e: Error) => log.warn('Engine shutdown failed', { message: e.message })), exited, timer.promise])
      clearTimeout(timeout)
      if (child) { process.kill(); await exited }
    },
  }
}
