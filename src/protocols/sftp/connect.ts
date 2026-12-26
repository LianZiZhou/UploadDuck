import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Duplex } from 'node:stream'
import type { Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { resolveHostConfig } from './config.ts'
import type { SshHostConfig } from './config.ts'
import { login } from './login.ts'
import { NO_COMMON_ALGORITHM, openChannel, openTransport } from './transport.ts'
import type { Transport } from './transport.ts'

/** Opens the stream to the server: directly, through other SSH servers, or through a command. */
interface Route {
  open(): Promise<Duplex>
  close(): Promise<void>
}

const MAX_JUMPS = 8
/** Servers for which the user has accepted outdated algorithms, so that further connections do not ask again. */
const acceptedLegacy = new Set<string>()

/** Connects and logs in according to the bookmark and `~/.ssh/config`. */
export async function connectSsh(host: Host, descriptor: ProtocolDescriptor, context: SessionContext, signal?: AbortSignal, via?: string[], depth = 0): Promise<Transport> {
  const file = context.options.get('ssh.config.file')
  const config = await resolveHostConfig(host.hostname, {
    ...(file && { file }), ...(host.username && { user: host.username }), ...(host.port !== descriptor.defaultPort && { port: host.port }),
  })
  const server = { hostname: config.hostname, port: config.port ?? host.port }
  const route = createRoute(config, server, { host, descriptor, context, depth, ...(signal && { signal }), ...(via && { via }) })
  try {
    const transport = await login({ host, descriptor, context, config, open: () => open(route, config, server, context, signal), ...(signal && { signal }) })
    transport.onClose(() => void route.close())
    return transport
  } catch (e) {
    await route.close()
    throw e
  }
}

async function open(route: Route, config: SshHostConfig, server: { hostname: string; port: number }, context: SessionContext, signal?: AbortSignal): Promise<Transport> {
  const name = `${server.hostname}:${server.port}`
  const known = { ...server, hostname: config.hostKeyAlias ?? server.hostname }
  const knownTypes = await context.hostKeys.knownTypes?.(known) ?? []
  const compression = config.compression || context.options.getBoolean('ssh.compression.enable', false)
  const start = async (legacy: boolean) => openTransport(await route.open(), { server: known, context, legacy, compression, knownTypes, ...(signal && { signal }) })
  const legacy = acceptedLegacy.has(name) || context.options.getBoolean('ssh.algorithms.legacy.enable', false)
  try {
    return await start(legacy)
  } catch (e) {
    if (legacy || (e as BackendError).status !== NO_COMMON_ALGORITHM) throw e
    const accepted = await context.login.confirm('Outdated encryption', `${server.hostname} only supports outdated algorithms, which may allow others to read or modify the transferred data. Connect anyway?`, { ok: 'Connect' })
    if (!accepted) throw e
    const transport = await start(true)
    acceptedLegacy.add(name)
    return transport
  }
}

interface RouteOptions { host: Host; descriptor: ProtocolDescriptor; context: SessionContext; signal?: AbortSignal; via?: string[]; depth: number }

function createRoute(config: SshHostConfig, server: { hostname: string; port: number }, o: RouteOptions): Route {
  const { context, signal } = o
  // `via` holds the remaining hosts of a list; the first one uses its own configuration.
  const jumps = o.via?.length ? o.via : config.proxyJump?.split(',').map(s => s.trim()).filter(Boolean) ?? []
  if (jumps.length) {
    const last = parseJump(jumps.at(-1)!)
    let connection: Promise<Transport> | undefined
    return {
      async open() {
        if (o.depth >= MAX_JUMPS) throw new BackendError('invalid-argument', `Too many jump hosts for ${server.hostname}. Check ProxyJump in the SSH configuration.`)
        context.transcript('info', `Connecting through ${last.hostname}`)
        if (connection && (await connection).failure) connection = undefined
        const jump = await (connection ??= connectSsh({ uuid: o.host.uuid, protocol: o.host.protocol, port: o.descriptor.defaultPort, ...last }, o.descriptor, context, signal, jumps.slice(0, -1), o.depth + 1))
        try {
          return await openChannel(jump, (client, callback) => client.forwardOut('127.0.0.1', 0, server.hostname, server.port, callback), signal)
        } catch (e) {
          const error = toBackendError(e)
          throw error.code === 'unsupported' ? new BackendError('connection-refused', `${last.hostname} cannot connect to ${server.hostname}:${server.port}: ${error.message}`, { cause: e }) : error
        }
      },
      async close() { await connection?.then(c => c.close(), () => undefined) },
    }
  }
  if (config.proxyCommand !== undefined) return { open: async () => runProxyCommand(config.proxyCommand!, context), close: async () => {} }
  return { open: () => context.connector.connect({ host: server.hostname, port: server.port, ...(signal && { signal }) }), close: async () => {} }
}

/** `[user@]host[:port]` or `ssh://[user@]host[:port]`. */
export function parseJump(text: string): { hostname: string; port?: number; username?: string } {
  const [, user, bracketed, plain, port] = /^(?:ssh:\/\/)?(?:(.+)@)?(?:\[([^\]]+)\]|([^:/]+))(?::(\d+))?\/?$/.exec(text) ?? []
  const hostname = bracketed ?? plain
  if (!hostname) throw new BackendError('invalid-argument', `Invalid jump host ${text} in the SSH configuration`)
  return { hostname, ...(user && { username: user }), ...(port && { port: Number(port) }) }
}

function runProxyCommand(command: string, context: SessionContext): Duplex {
  context.transcript('info', `Connecting with the command ${command}`)
  // `exec` lets the command replace the shell, so that it receives the signal.
  const child = spawn(process.platform === 'win32' ? command : `exec ${command}`, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  createInterface(child.stderr).on('line', line => context.transcript('response', line))
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin } as unknown as AsyncIterable<Buffer>)
  child.on('error', e => stream.destroy(e))
  stream.on('close', () => child.kill())
  return stream
}
