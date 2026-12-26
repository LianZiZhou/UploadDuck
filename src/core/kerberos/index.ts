import type { Logger } from '../contracts/context.ts'
import { BackendError } from '../errors.ts'
import { readCaches, USE_FILE } from './ccache.ts'
import type { CredentialCache } from './ccache.ts'
import { loadConfig, realmOfHost } from './config.ts'
import type { KerberosConfig } from './config.ts'
import { systemEnvironment } from './environment.ts'
import type { Call, Environment } from './environment.ts'
import { KerberosInitiator } from './gss.ts'
import type { Initiator } from './gss.ts'
import { formatPrincipal } from './messages.ts'
import { copyTicket } from './mit.ts'
import type { MitOptions } from './mit.ts'
import { SpnegoInitiator } from './spnego.ts'
import { cachedTicket, forwardedTicket, loginTicket, serviceTicket } from './tickets.ts'
import type { Service } from './tickets.ts'

/**
 * Kerberos 5 client that logs in to services with the ticket the user got from `kinit`. It never asks for a password and
 * never changes the credential cache. Tickets and keys are not logged.
 */
export type { Initiator } from './gss.ts'
export type { Environment } from './environment.ts'

export interface KerberosOptions {
  log?: Logger
  /** Credential cache selected by the user, like `KRB5CCNAME`. Never take it from a bookmark: whoever has made the file knows its keys. */
  cache?: string
  /** Use the tickets of MIT Kerberos for Windows, which its own programs have to copy. */
  mit?: MitOptions
  /** Realm of the server. By default it comes from the configuration, the KDC or DNS. */
  realm?: string
  /** Wrap the tokens in SPNEGO, as HTTP `Negotiate` requires. */
  spnego?: boolean
  /** Let the server act on behalf of the user. The login goes on without when the ticket does not permit it or the KDC or DNS changed the name of the server. */
  delegate?: boolean
  signal?: AbortSignal
  /** Milliseconds to wait for each answer of a KDC, 10 seconds by default. */
  timeout?: number
  /** Replaces settings of the computer in tests. */
  environment?: Partial<Environment>
}

export interface TicketStatus {
  /** There is a valid ticket, so that a login is worth trying. */
  usable: boolean
  /** Owner of the ticket, e.g. `duck@EXAMPLE.NET`. */
  user?: string
  /** Why no ticket can be used. */
  reason?: string
}

/** Whether the user has a ticket to log in to a service, given as `host@files.example.net`. Uses no network and never rejects. */
export async function ticketStatus(service: string, options: KerberosOptions): Promise<TicketStatus> {
  try {
    const target = parseService(service, options.realm)
    const call = createCall(options)
    const { cache } = await selectCache(target, call, options)
    const user = formatPrincipal(cache.principal)
    if (cachedTicket(cache, target, target.host, call)) return { usable: true, user }
    const login = loginTicket(cache, call)
    return 'reason' in login ? { usable: false, user, reason: login.reason } : { usable: true, user }
  } catch (e) {
    return { usable: false, reason: (e as Error).message }
  }
}

/** Prepares the login to a service, given as `host@files.example.net` or `HTTP@www.example.net`. May ask the KDC for a ticket. */
export async function createInitiator(service: string, options: KerberosOptions): Promise<Initiator> {
  const target = parseService(service, options.realm)
  const call = createCall(options)
  const { cache, config } = await selectCache(target, call, options)
  const { credential, clock, renamed } = await serviceTicket(cache, target, config, call)
  const forwarded = options.delegate && !renamed ? await forwardedTicket(cache, clock, config, call) : undefined
  if (options.delegate && !forwarded) call.log.warn('The Kerberos ticket cannot be delegated')
  const kerberos = new KerberosInitiator(credential, { now: call.environment.now() + clock.offset, ...(forwarded && { forwarded }) })
  return options.spnego ? new SpnegoInitiator(kerberos) : kerberos
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
function createCall({ log = silent, signal, timeout = 10_000, environment }: KerberosOptions): Call {
  return { log, timeout, environment: { ...systemEnvironment(), ...environment }, ...(signal && { signal }) }
}

function parseService(text: string, realm?: string): Service {
  const at = text.indexOf('@')
  const service = text.slice(0, at), host = text.slice(at + 1).toLowerCase().replace(/\.$/, '')
  if (at < 1 || !host || /[/@\s]/.test(host) || /[/:@\s\x00-\x1f\x7f]/.test(realm ?? '')) throw new BackendError('invalid-argument', `${text} is not the name of a service`)
  return { service, host, ...(realm && { realm }) }
}

/** Where `kinit` or the system itself keeps tickets by default, only native libraries can read them. */
const NO_TICKET: Partial<Record<NodeJS.Platform, string>> = {
  darwin: `No file with Kerberos tickets was found, and those in the memory of macOS are not supported. ${USE_FILE}`,
  win32: `No file with Kerberos tickets was found, and those of the Windows logon session are not supported. ${USE_FILE}`,
}

/** Of several caches the one with a user in the realm of the service. */
async function selectCache(target: Service, call: Call, { cache: selected, mit }: KerberosOptions): Promise<{ cache: CredentialCache; config: KerberosConfig }> {
  const config = await loadConfig(call.environment)
  const caches = await readCaches(config, call.environment, selected, mit && (name => copyTicket(mit, call, name)))
  const realm = target.realm ?? realmOfHost(config, target.host)
  const usable = caches.filter(c => !('reason' in loginTicket(c, call)))
  const cache = usable.find(c => c.principal.realm === realm) ?? usable[0] ?? caches[0]
  if (!cache) throw new BackendError('login-failure', NO_TICKET[call.environment.platform] ?? 'No Kerberos ticket was found. Get one with kinit.')
  return { cache, config }
}
