import { createHash, randomInt } from 'node:crypto'
import { lookup, lookupService } from 'node:dns/promises'
import { BackendError } from '../errors.ts'
import { throwIfAborted } from '../util/async.ts'
import type { CredentialCache } from './ccache.ts'
import { realmOfHost } from './config.ts'
import type { KerberosConfig } from './config.ts'
import { enctypeName, SUPPORTED } from './enctypes.ts'
import type { Call } from './environment.ts'
import { invalid } from './der.ts'
import { askKdc, createResolver, optional } from './kdc.ts'
import { ErrorCode, Flag, formatPrincipal, grantingRealm, NameType, readError, readTgsReply, refusal, samePrincipal, tgsRequest, ticketGranting, timestamp } from './messages.ts'
import type { Credential, Principal, TicketRequest } from './messages.ts'

/** A service on a host, e.g. `HTTP` on `www.example.net`. */
export interface Service { service: string; host: string; /** Realm of the server, if the user has set one. */ realm?: string }
/** Milliseconds that the clock of the KDC is ahead. */
interface Clock { offset: number }
/** A ticket for a service with the clock that its KDC accepted. */
export interface ServiceTicket { credential: Credential; clock: Clock; /** The name of the service is not the one that was asked for. */ renamed: boolean }

/** Referrals between realms; Active Directory forests need three or four. */
const MAX_HOPS = 10
/** Obtained tickets, because the cache of the user is never written. */
const obtained = new Map<string, ServiceTicket>()
const MAX_OBTAINED = 200
/** KDCs that did not answer, so that connections opened together do not wait one after the other, e.g. outside of the company network. */
const failed = new Map<string, { error: unknown; until: number }>()
const FAILURE_TIME = 10_000
const UNREACHABLE = new Set(['connection-timeout', 'connection-refused', 'connection-lost', 'resolve-failed'])

const isValid = (c: Credential, offset: number, call: Call): boolean => c.endTime * 1000 > call.environment.now() + offset
const canUse = (c: Credential): boolean => SUPPORTED.includes(c.key.type)

/** The ticket that the user got by logging in, or why there is none that can be used. */
export function loginTicket(cache: CredentialCache, call: Call): { credential: Credential } | { reason: string } {
  const { realm } = cache.principal
  const all = cache.credentials.filter(c => samePrincipal(c.server, ticketGranting(realm)) && samePrincipal(c.client, cache.principal)).sort((a, b) => b.endTime - a.endTime)
  const user = formatPrincipal(cache.principal)
  if (!all.length) return { reason: `${cache.name} contains no Kerberos ticket to log in as ${user}.` }
  const valid = all.filter(c => isValid(c, cache.offset, call))
  if (!valid.length) return { reason: `The Kerberos ticket of ${user} has expired. Get a new one with kinit.` }
  const credential = valid.find(canUse)
  return credential ? { credential } : { reason: `The Kerberos ticket of ${user} uses the encryption type ${enctypeName(valid[0]!.key.type)}, which is not supported.` }
}
/** A ticket for the service that is already in the cache. */
export function cachedTicket(cache: CredentialCache, s: Service, host: string, call: Call): Credential | undefined {
  return cache.credentials.find(c => c.server.name.length === 2 && c.server.name[0] === s.service && c.server.name[1]!.toLowerCase() === host
    && (!s.realm || c.server.realm === s.realm) && samePrincipal(c.client, cache.principal) && isValid(c, cache.offset, call) && canUse(c))
}

/** Finds or obtains a ticket for the service. */
export async function serviceTicket(cache: CredentialCache, s: Service, config: KerberosConfig, call: Call): Promise<ServiceTicket> {
  const login = loginTicket(cache, call)
  const clock: Clock = { offset: cache.offset }
  const names = config.canonicalize === 'always' ? [await canonicalName(s.host, config, call)] : [s.host]
  let unknown: unknown
  for (let i = 0; i < names.length; i++) {
    const host = names[i]!
    const cached = cachedTicket(cache, s, host, call)
    const fromDns = host !== s.host
    if (fromDns) call.log.info('Using the host name from DNS for Kerberos', { entered: s.host, canonical: host })
    if (cached) return { credential: cached, clock, renamed: fromDns }
    if ('reason' in login) { unknown = new BackendError('login-failure', login.reason); continue }
    const key = createHash('sha256').update(login.credential.ticket).update(JSON.stringify([s.service, host, s.realm, fromDns])).digest('hex')
    const earlier = obtained.get(key)
    if (earlier && isValid(earlier.credential, earlier.clock.offset, call)) return earlier
    const failure = failed.get(key)
    if (failure && failure.until > Date.now()) throw failure.error
    try {
      const credential = await obtain(login.credential, [s.service, host], s.realm, clock, config, call)
      // KDCs may know an alias; their answer is encrypted for us, so that nobody else can choose the name.
      const renamed = fromDns || credential.server.name.join('/') !== `${s.service}/${host}`
      const ticket = { credential, clock, renamed }
      for (const [k, t] of obtained) if (obtained.size >= MAX_OBTAINED || !isValid(t.credential, t.clock.offset, call)) obtained.delete(k)
      obtained.set(key, ticket)
      return ticket
    } catch (e) {
      if (!isUnknownService(e)) {
        for (const [k, f] of failed) if (failed.size >= MAX_OBTAINED || f.until <= Date.now()) failed.delete(k)
        if (e instanceof BackendError && UNREACHABLE.has(e.code)) failed.set(key, { error: e, until: Date.now() + FAILURE_TIME })
        throw e
      }
      unknown ??= e
      if (config.canonicalize === 'fallback' && i === 0) {
        const canonical = await canonicalName(host, config, call)
        if (canonical !== host) names.push(canonical)
      }
    }
  }
  throw unknown
}
const isUnknownService = (e: unknown): boolean => e instanceof BackendError && e.status === ErrorCode.UNKNOWN_SERVICE

/** A copy of the login ticket for the server, or undefined when the KDC did not make it forwardable. */
export async function forwardedTicket(cache: CredentialCache, clock: Clock, config: KerberosConfig, call: Call): Promise<Credential | undefined> {
  const login = loginTicket(cache, call)
  if ('reason' in login || !(login.credential.flags & Flag.FORWARDABLE)) return undefined
  return request(login.credential, ticketGranting(cache.principal.realm), Flag.FORWARDABLE | Flag.FORWARDED, clock, config, call)
}

async function obtain(login: Credential, name: string[], explicit: string | undefined, clock: Clock, config: KerberosConfig, call: Call): Promise<Credential> {
  const host = name[1]!
  const home = login.client.realm
  const realm = explicit ?? realmOfHost(config, host) ?? await realmFromDns(host, config, call)
  if (realm) return follow(login, name, realm, clock, config, call)
  try {
    // Without other information it is the realm of the user, whose KDC may know better.
    return await follow(login, name, home, clock, config, call)
  } catch (e) {
    if (!isUnknownService(e)) throw e
    const domain = host.replace(/^[^.]*\.?/, '').toUpperCase()
    for (const other of new Set([config.defaultRealm, domain])) {
      if (!other || other === home) continue
      const ticket = await follow(login, name, other, clock, config, call).catch((e2: unknown) => { throwIfAborted(call.signal); call.log.debug('No Kerberos ticket from another realm', { realm: other, reason: String(e2) }) })
      if (ticket) return ticket
    }
    throw e
  }
}

/** Goes from the realm of the user to the realm of the service, and on to where the KDCs refer to. */
async function follow(login: Credential, name: string[], target: string, clock: Clock, config: KerberosConfig, call: Call): Promise<Credential> {
  let granting = login
  let destination: string | undefined = target
  const visited = new Set<string>()
  while (visited.size < MAX_HOPS) {
    const realm = grantingRealm(granting)!
    if (visited.has(realm)) break
    visited.add(realm)
    if (realm === destination) destination = undefined
    const server: Principal = destination === undefined ? { type: NameType.HOST_SERVICE, realm, name } : ticketGranting(destination, realm)
    const ticket = await request(granting, server, Flag.CANONICALIZE | granting.flags & Flag.FORWARDABLE, clock, config, call)
    if (!canUse(ticket)) throw new BackendError('unsupported', `The Kerberos ticket for ${formatPrincipal(ticket.server)} uses the encryption type ${enctypeName(ticket.key.type)}, which is not supported`)
    if (grantingRealm(ticket) === undefined) {
      if (destination !== undefined) throw invalid('a ticket for another realm was expected')
      return ticket
    }
    granting = ticket
  }
  throw new BackendError('login-failure', `The Kerberos servers refer to each other for ${name.join('/')}`)
}

async function request(granting: Credential, server: Principal, options: number, clock: Clock, config: KerberosConfig, call: Call): Promise<Credential> {
  const realm = grantingRealm(granting)!
  if (!config.enctypes.length) throw new BackendError('unsupported', 'The Kerberos configuration permits only encryption types that are not supported')
  for (let adjusted = false; ; adjusted = true) {
    throwIfAborted(call.signal)
    const now = call.environment.now()
    const request: TicketRequest = { server, options, enctypes: config.enctypes, nonce: randomInt(1, 0x7fffffff), time: timestamp(now + clock.offset) }
    const reply = await askKdc(realm, tgsRequest(granting, request), config, call)
    const failure = readError(reply)
    if (!failure) {
      const ticket = readTgsReply(reply, granting, request)
      if (!isValid(ticket, clock.offset, call)) throw invalid('the ticket has already expired')
      call.log.debug('Obtained a Kerberos ticket', { service: formatPrincipal(ticket.server), realm, encryption: enctypeName(ticket.key.type) })
      return ticket
    }
    // Nobody has signed this time, but a wrong one only makes the KDC refuse the next request, too.
    if (failure.code === ErrorCode.SKEW && !adjusted) {
      clock.offset = failure.time - now
      call.log.info('The clock differs from the one of the Kerberos server', { seconds: Math.round(clock.offset / 1000) })
      continue
    }
    throw failure.code === ErrorCode.UNKNOWN_SERVICE
      ? new BackendError('login-failure', `The Kerberos server does not know the service ${formatPrincipal(server)}`, { status: failure.code })
      : refusal(`The Kerberos server of ${realm}`, failure)
  }
}

// ---- names
async function canonicalName(host: string, config: KerberosConfig, call: Call): Promise<string> {
  const resolver = createResolver(call)
  let name = host
  for (let i = 0; i < 8; i++) {
    const [alias] = await optional(resolver.resolveCname(name))
    if (!alias) break
    name = alias.toLowerCase()
  }
  if (config.reverseLookup) {
    const found = await lookup(name).then(a => lookupService(a.address, 0)).then(r => r.hostname.toLowerCase(), () => undefined)
    // Without a name the address comes back, or a local name of the own computer.
    if (found?.includes('.') && !/^[\d.]+$/.test(found)) name = found
  }
  throwIfAborted(call.signal)
  return name.replace(/\.$/, '')
}
async function realmFromDns(host: string, config: KerberosConfig, call: Call): Promise<string | undefined> {
  if (!config.dnsLookupRealm) return undefined
  const resolver = createResolver(call)
  for (let name = host; name.includes('.'); name = name.slice(name.indexOf('.') + 1)) {
    const [record] = await optional(resolver.resolveTxt(`_kerberos.${name}`))
    throwIfAborted(call.signal)
    if (record) return record.join('').replace(/\.$/, '')
  }
  return undefined
}
