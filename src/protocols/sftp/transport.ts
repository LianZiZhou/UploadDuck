import type { Duplex } from 'node:stream'
import ssh2 from 'ssh2'
import type { Algorithms, Client, ClientChannel, ServerHostKeyAlgorithm } from 'ssh2'
import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { keyType } from './keys.ts'
import { UserAuth } from './userauth.ts'
import { printable } from './wire.ts'

export interface TransportOptions {
  /** Name and port under which the host key is known. */
  server: { hostname: string; port: number }
  context: SessionContext
  /** Offer outdated algorithms, after all others. */
  legacy: boolean
  compression: boolean
  /** Types of host keys that are already known. */
  knownTypes: string[]
  signal?: AbortSignal
}
/** An encrypted connection, ready for authentication. */
export interface Transport {
  readonly client: Client
  readonly auth: UserAuth
  /** Reason why the connection ended, or undefined while it is alive. */
  readonly failure: BackendError | undefined
  onClose(listener: (reason: BackendError) => void): void
  /** Resolves when the socket is closed. */
  close(): Promise<void>
}

/** `status` of the error raised when only outdated algorithms are left. */
export const NO_COMMON_ALGORITHM = 'no-common-algorithm'
const CLOSE_TIMEOUT = 1000
const KEEPALIVE_ATTEMPTS = 3

export async function openTransport(socket: Duplex, options: TransportOptions): Promise<Transport> {
  const { context, server, signal } = options
  const client = new ssh2.Client()
  const listeners: ((reason: BackendError) => void)[] = []
  let failure: BackendError | undefined
  let ended = false
  let rejected: BackendError | undefined
  let asked = false
  let accepted: Buffer | undefined
  let ready = () => {}
  let closing: NodeJS.Timeout | undefined
  /** For servers that do not close their side. */
  const closeSoon = () => { closing ??= setTimeout(() => socket.destroy(), CLOSE_TIMEOUT) }

  client.on('error', (e: Error & { level?: string; code?: unknown }) => { failure ??= rejected ?? describe(e); if (!ended) closeSoon() })
  client.on('greeting', message => transcribe(context, message))
  client.on('banner', message => transcribe(context, message))
  client.on('handshake', n => {
    const { kex, serverHostKey, cs } = n as unknown as { kex: string; serverHostKey: string; cs: { cipher: string; mac: string } }
    context.transcript('info', `Key exchange ${kex}, host key ${serverHostKey}, cipher ${cs.cipher}${cs.mac ? `, MAC ${cs.mac}` : ''}`)
  })
  client.connect({
    sock: socket as never, username: '', ident: context.userAgent.split(' ')[0]!.replace(/[^\w.]/g, '_'), algorithms: selectAlgorithms(options),
    readyTimeout: 0, keepaliveInterval: context.options.getNumber('connection.keepalive.seconds', 60) * 1000, keepaliveCountMax: KEEPALIVE_ATTEMPTS,
    // Undefined makes ssh2 wait: `UserAuth` takes over from here.
    authHandler: (() => { ready() }) as never,
    hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
      // The server proves its key again when the session keys are renewed.
      if (asked) return verify(accepted?.equals(key) ?? false)
      asked = true
      deadline.pause()
      context.hostKeys.verify(server, { type: keyType(key), blob: key }).then(ok => {
        if (!ended) deadline.resume()
        if (ok) accepted = Buffer.from(key)
        else rejected = new BackendError('host-key-rejected', `The host key of ${server.hostname} was not accepted`)
        verify(ok)
      }, e => { rejected = toBackendError(e, { fallback: 'host-key-rejected' }); verify(false) }).catch(e => { failure ??= toBackendError(e, { fallback: 'connection-lost' }) })
    },
  })
  const auth = new UserAuth(client)
  client.on('close', () => {
    ended = true
    clearTimeout(closing)
    failure ??= new BackendError('connection-lost', 'The server closed the connection')
    auth.fail(failure)
    for (const listener of listeners) listener(failure)
  })

  const close = () => new Promise<void>(resolve => {
    if (ended) return resolve()
    client.once('close', () => resolve())
    closeSoon()
    // Throws when ssh2 has given up the connection after an error.
    try { client.end() } catch { socket.destroy() }
  })
  const deadline = createDeadline(context.options.getNumber('connection.timeout.seconds', 30) * 1000, () => {
    failure ??= new BackendError('connection-timeout', `No answer from ${server.hostname} during the key exchange`)
    socket.destroy()
  })
  const onAbort = () => { failure ??= new BackendError('canceled'); socket.destroy() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (signal?.aborted) onAbort()
    await new Promise<void>((resolve, reject) => { ready = resolve; listeners.push(reject) })
  } catch (e) {
    await close()
    throw e
  } finally {
    deadline.pause()
    signal?.removeEventListener('abort', onAbort)
  }
  return {
    client, auth, close,
    get failure() { return failure },
    onClose: listener => { if (ended && failure) listener(failure); else listeners.push(listener) },
  }
}

function createDeadline(milliseconds: number, expired: () => void) {
  let timer = setTimeout(expired, milliseconds)
  return { pause: () => clearTimeout(timer), resume: () => { timer = setTimeout(expired, milliseconds) } }
}

const HOST_KEY_ALGORITHMS: Record<string, string[]> = { 'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256'] }
/** Everything that ssh2 implements; the lists of ssh2 are ordered by strength. */
const ALL = { append: /./ }

function selectAlgorithms(options: TransportOptions): Algorithms {
  const known = options.knownTypes.flatMap(t => HOST_KEY_ALGORITHMS[t] ?? [t]).filter(a => /^(ssh-ed25519|ecdsa-sha2-nistp\d+|rsa-sha2-\d+)$/.test(a)) as ServerHostKeyAlgorithm[]
  // A type that is already known comes first, so that the user is not asked about another key of the same server.
  // `ssh-rsa` stands for signatures with SHA-1, which ssh2 would accept without being asked.
  const serverHostKey = { remove: ['ssh-rsa', ...known] as ServerHostKeyAlgorithm[], prepend: known, ...options.legacy && ALL }
  return {
    serverHostKey, ...options.legacy && { kex: ALL, cipher: ALL, hmac: ALL },
    ...options.compression && { compress: ['zlib@openssh.com', 'zlib', 'none'] },
  } as unknown as Algorithms // whose types demand all operations
}

function transcribe(context: SessionContext, message: string): void {
  for (const line of message.trimEnd().split(/\r?\n/)) context.transcript('response', printable(line))
}

function describe(e: Error & { level?: string; code?: unknown }): BackendError {
  if (e instanceof BackendError) return e
  if (e.level === 'client-socket') return toBackendError(e, { fallback: 'connection-lost' })
  if (e.level === 'client-timeout') return new BackendError('connection-timeout', 'The server does not answer any more', { cause: e })
  if (/no matching (?!compression)/.test(e.message)) return new BackendError('interoperability', e.message.replace('Handshake failed: ', 'The server supports '), { status: NO_COMMON_ALGORITHM, cause: e })
  // Reason given by the server (RFC 4253, section 11.1).
  if (typeof e.code === 'number') return new BackendError(/authentication failures|auth fail/i.test(e.message) ? 'login-failure' : 'connection-lost', printable(e.message), { status: e.code, cause: e })
  if (/before handshake/.test(e.message)) return new BackendError('connection-lost', 'The server closed the connection without answering', { cause: e })
  return new BackendError('interoperability', e.message, { cause: e })
}

/** Turns the callback of ssh2 that delivers a channel into a promise. */
export function openChannel(transport: Transport, open: (client: Client, callback: (e: Error | undefined, channel: ClientChannel) => void) => void, signal?: AbortSignal): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('canceled'))
    if (transport.failure) return reject(transport.failure)
    let done = false
    const fail = (e: BackendError) => { done = true; signal?.removeEventListener('abort', onAbort); reject(e) }
    const onAbort = () => fail(new BackendError('canceled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    // The callback is also called when the connection ends.
    try {
      open(transport.client, (e, channel) => {
        if (done) return void channel?.close()
        if (e) return fail(transport.failure ?? new BackendError('unsupported', e.message, { cause: e }))
        done = true
        signal?.removeEventListener('abort', onAbort)
        resolve(channel)
      })
    } catch (e) { fail(transport.failure ?? new BackendError('connection-lost', undefined, { cause: e })) }
  })
}
