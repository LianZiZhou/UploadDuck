import { BackendError } from '../errors.ts'
import { application, context, DerReader, fields, flags, generalizedTime, generalString, integer, invalid, octets, only, readFlags, readInteger, readOctets, readString, readTime, sequence, sequenceOf, Tag, tlv } from './der.ts'
import { checksum, checksumType, decrypt, encrypt } from './enctypes.ts'
import type { EncryptionKey } from './enctypes.ts'

/** The messages of RFC 4120 that a client with a ticket exchanges. */
export interface Principal { type: number; realm: string; name: string[] }
/** A ticket with everything that is needed to use it. Times are seconds since 1970. */
export interface Credential {
  client: Principal
  server: Principal
  key: EncryptionKey
  flags: number
  authTime: number
  startTime: number
  endTime: number
  renewTill: number
  /** DER as issued by the KDC. */
  ticket: Buffer
}

export const NameType = { PRINCIPAL: 1, SERVICE: 2, HOST_SERVICE: 3 } as const
/** KDCOptions and TicketFlags share these bits. */
export const Flag = { FORWARDABLE: 0x40000000, FORWARDED: 0x20000000, CANONICALIZE: 0x00010000 } as const
export const ErrorCode = { UNKNOWN_SERVICE: 7, SERVICE_UNAVAILABLE: 29, SKEW: 37, TOO_BIG: 52 } as const
const Usage = { REQUEST_CHECKSUM: 6, REQUEST_AUTHENTICATOR: 7, REPLY: 8, AUTHENTICATOR: 11, SERVICE_REPLY: 12, CREDENTIALS: 14 } as const
const Message = { AUTHENTICATOR: 2, TGS_REQUEST: 12, TGS_REPLY: 13, AP_REQUEST: 14, AP_REPLY: 15, CREDENTIALS: 22, AS_REPLY_PART: 25, TGS_REPLY_PART: 26, AP_REPLY_PART: 27, CREDENTIALS_PART: 29, ERROR: 30 } as const
const VERSION = 5
const PA_TGS_REQ = 1
/** `ap-options`: the service has to prove its identity, too. */
const MUTUAL_REQUIRED = 0x20000000

export const formatPrincipal = (p: Principal): string => `${p.name.join('/')}@${p.realm}`
export const samePrincipal = (a: Principal, b: Principal): boolean => a.realm === b.realm && a.name.length === b.name.length && a.name.every((part, i) => part === b.name[i])
export const ticketGranting = (realm: string, issuer = realm): Principal => ({ type: NameType.SERVICE, realm: issuer, name: ['krbtgt', realm] })
/** The realm whose KDC accepts this ticket, or undefined when it is for another service. */
export const grantingRealm = (c: Credential): string | undefined => c.server.name.length === 2 && c.server.name[0] === 'krbtgt' ? c.server.name[1] : undefined

// ---- common parts
const encodeName = (p: Principal): Buffer => fields({ 0: integer(p.type), 1: tlv(Tag.SEQUENCE, ...p.name.map(generalString)) })
const encodeKey = (key: EncryptionKey): Buffer => fields({ 0: integer(key.type), 1: octets(key.value) })
const encodeEncrypted = (key: EncryptionKey, usage: number, data: Buffer): Buffer => fields({ 0: integer(key.type), 2: octets(encrypt(key, usage, data)) })

function readName(data: Buffer): { type: number; name: string[] } {
  return sequence(data, f => {
    const type = readInteger(f.read(context(0)))
    return { type, name: sequenceOf(f.read(context(1)), e => e.read(Tag.STRING).toString('utf8')) }
  })
}
function readKey(data: Buffer): EncryptionKey {
  // Copied, so that the key does not keep the message alive.
  return sequence(data, f => ({ type: readInteger(f.read(context(0))), value: Buffer.from(readOctets(f.read(context(1)))) }))
}
function readEncrypted(data: Buffer, key: EncryptionKey, usage: number): Buffer {
  return sequence(data, f => {
    const type = readInteger(f.read(context(0)))
    f.optional(context(1))
    const cipher = readOctets(f.read(context(2)))
    if (type !== key.type) throw invalid('unexpected encryption type')
    return decrypt(key, usage, cipher)
  })
}
function readHeader(f: DerReader, first: number, type: number): void {
  if (readInteger(f.read(context(first))) !== VERSION || readInteger(f.read(context(first + 1))) !== type) throw invalid('wrong message type')
}
/** Service that a ticket is for. */
function readTicket(data: Buffer): Principal {
  return sequence(only(data, application(1)), f => {
    if (readInteger(f.read(context(0))) !== VERSION) throw invalid('wrong ticket version')
    const realm = readString(f.read(context(1)))
    const name = readName(f.read(context(2)))
    f.read(context(3))
    return { realm, ...name }
  })
}

// ---- clock
export interface Timestamp { seconds: number; microseconds: number }
export function timestamp(milliseconds: number): Timestamp {
  const seconds = Math.floor(milliseconds / 1000)
  // Finer than the clock, so that two requests in the same millisecond are not taken for a replay.
  return { seconds, microseconds: Math.floor(milliseconds % 1000) * 1000 + Math.floor(Math.random() * 1000) }
}

// ---- AP exchange
interface AuthenticatorFields { time: Timestamp; checksum: { type: number; value: Buffer }; subkey?: EncryptionKey; sequenceNumber?: number }
function encodeApRequest(credential: Credential, usage: number, options: number, a: AuthenticatorFields): Buffer {
  const authenticator = tlv(application(Message.AUTHENTICATOR), fields({
    0: integer(VERSION), 1: generalString(credential.client.realm), 2: encodeName(credential.client),
    3: fields({ 0: integer(a.checksum.type), 1: octets(a.checksum.value) }), 4: integer(a.time.microseconds), 5: generalizedTime(a.time.seconds),
    6: a.subkey && encodeKey(a.subkey), 7: a.sequenceNumber === undefined ? undefined : integer(a.sequenceNumber),
  }))
  return tlv(application(Message.AP_REQUEST), fields({
    0: integer(VERSION), 1: integer(Message.AP_REQUEST), 2: flags(options), 3: credential.ticket, 4: encodeEncrypted(credential.key, usage, authenticator),
  }))
}
export const apRequest = (credential: Credential, authenticator: AuthenticatorFields): Buffer => encodeApRequest(credential, Usage.AUTHENTICATOR, MUTUAL_REQUIRED, authenticator)

/** Verifies that the service could read the ticket. */
export function readApReply(data: Buffer, key: EncryptionKey, sent: Timestamp): { subkey?: EncryptionKey } {
  const part = sequence(only(data, application(Message.AP_REPLY)), f => {
    readHeader(f, 0, Message.AP_REPLY)
    return readEncrypted(f.read(context(2)), key, Usage.SERVICE_REPLY)
  })
  return sequence(only(part, application(Message.AP_REPLY_PART)), f => {
    const seconds = readTime(f.read(context(0)))
    const microseconds = readInteger(f.read(context(1)))
    const subkey = f.optional(context(2))
    f.optional(context(3))
    if (seconds !== sent.seconds || microseconds !== sent.microseconds) throw invalid('the service answered another request')
    return subkey ? { subkey: readKey(subkey) } : {}
  })
}

// ---- TGS exchange
export interface TicketRequest { server: Principal; options: number; enctypes: readonly number[]; nonce: number; time: Timestamp }

export function tgsRequest(granting: Credential, request: TicketRequest): Buffer {
  const { server, options, enctypes, nonce, time } = request
  const body = fields({
    0: flags(options), 2: generalString(server.realm), 3: encodeName(server), 5: generalizedTime(granting.endTime), 7: integer(nonce),
    8: tlv(Tag.SEQUENCE, ...enctypes.map(integer)),
  })
  const authentication = encodeApRequest(granting, Usage.REQUEST_AUTHENTICATOR, 0, {
    time, checksum: { type: checksumType(granting.key), value: checksum(granting.key, Usage.REQUEST_CHECKSUM, body) },
  })
  return tlv(application(Message.TGS_REQUEST), fields({
    1: integer(VERSION), 2: integer(Message.TGS_REQUEST), 3: tlv(Tag.SEQUENCE, fields({ 1: integer(PA_TGS_REQ), 2: octets(authentication) })), 4: body,
  }))
}

/** Decrypts and verifies the answer; it may be a ticket for the KDC of another realm. */
export function readTgsReply(data: Buffer, granting: Credential, request: TicketRequest): Credential {
  const reply = sequence(only(data, application(Message.TGS_REPLY)), f => {
    readHeader(f, 0, Message.TGS_REPLY)
    f.optional(context(2))
    const realm = readString(f.read(context(3)))
    const client: Principal = { realm, ...readName(f.read(context(4))) }
    // Copied, because tickets outlive the message.
    const ticket = Buffer.from(f.read(context(5)))
    return { client, ticket, part: readEncrypted(f.read(context(6)), granting.key, Usage.REPLY) }
  })
  if (!samePrincipal(reply.client, granting.client)) throw invalid('the ticket is for another user')
  // Some KDCs use the tag of the initial login.
  const tag = reply.part[0] === application(Message.AS_REPLY_PART) ? Message.AS_REPLY_PART : Message.TGS_REPLY_PART
  const credential = sequence(only(reply.part, application(tag)), f => {
    const key = readKey(f.read(context(0)))
    f.read(context(1))
    if (readInteger(f.read(context(2))) !== request.nonce) throw invalid('the answer belongs to another request')
    f.optional(context(3))
    const ticketFlags = readFlags(f.read(context(4)))
    const authTime = readTime(f.read(context(5)))
    const start = f.optional(context(6))
    const endTime = readTime(f.read(context(7)))
    const renew = f.optional(context(8))
    const server: Principal = { realm: readString(f.read(context(9))), ...readName(f.read(context(10))) }
    f.optional(context(11))
    f.optional(context(12))
    return { client: granting.client, server, key, flags: ticketFlags, authTime, startTime: start ? readTime(start) : authTime, endTime, renewTill: renew ? readTime(renew) : 0, ticket: reply.ticket }
  })
  if (!samePrincipal(readTicket(reply.ticket), credential.server)) throw invalid('the ticket is for another service')
  if (!samePrincipal(credential.server, request.server) && !(request.options & Flag.CANONICALIZE)) throw invalid('the ticket is for another service')
  return credential
}

// ---- delegation
/** KRB-CRED: hands a forwarded ticket to the service that `service` is for. */
export function credentialsMessage(service: Credential, forwarded: Credential, time: Timestamp): Buffer {
  const { client, server } = forwarded
  const info = fields({
    0: encodeKey(forwarded.key), 1: generalString(client.realm), 2: encodeName(client), 3: flags(forwarded.flags), 4: generalizedTime(forwarded.authTime), 5: generalizedTime(forwarded.startTime),
    6: generalizedTime(forwarded.endTime), 7: forwarded.renewTill ? generalizedTime(forwarded.renewTill) : undefined, 8: generalString(server.realm), 9: encodeName(server),
  })
  const part = tlv(application(Message.CREDENTIALS_PART), fields({ 0: tlv(Tag.SEQUENCE, info), 2: generalizedTime(time.seconds), 3: integer(time.microseconds) }))
  return tlv(application(Message.CREDENTIALS), fields({
    0: integer(VERSION), 1: integer(Message.CREDENTIALS), 2: tlv(Tag.SEQUENCE, forwarded.ticket), 3: encodeEncrypted(service.key, Usage.CREDENTIALS, part),
  }))
}

// ---- errors
export interface KerberosFailure { code: number; /** Clock of the KDC or service in milliseconds. */ time: number }
/** Reads a KRB-ERROR, or returns undefined for other messages. These are not authenticated. */
export function readError(data: Buffer): KerberosFailure | undefined {
  if (data[0] !== application(Message.ERROR)) return undefined
  return sequence(only(data, application(Message.ERROR)), f => {
    readHeader(f, 0, Message.ERROR)
    f.optional(context(2))
    f.optional(context(3))
    const seconds = readTime(f.read(context(4)))
    const microseconds = readInteger(f.read(context(5)))
    const code = readInteger(f.read(context(6)))
    // Names, text, data and the checksum of RFC 1510.
    for (let n = 7; n <= 13; n++) f.optional(context(n))
    return { code, time: seconds * 1000 + microseconds / 1000 }
  })
}

const REASONS: Record<number, string> = {
  6: 'the user is not known', 7: 'the service is not known', 12: 'a policy forbids the login', 13: 'the request is not allowed', 14: 'no common encryption type', 18: 'the account is disabled or locked', 20: 'the ticket was revoked',
  23: 'the password has expired', 29: 'the service is not available', 31: 'the ticket cannot be decrypted, the key of the service may have changed', 32: 'the ticket has expired', 33: 'the ticket is not valid yet', 34: 'the request was taken for a replay',
  35: 'the ticket is for another service', 37: 'the clocks differ too much', 41: 'the message was modified', 44: 'the key of the service has changed', 45: 'the service has no key', 60: 'an internal error occurred', 68: 'the realm is wrong',
}
/** `who` refused the login. The numeric code becomes the status. */
export function refusal(who: string, failure: KerberosFailure): BackendError {
  return new BackendError('login-failure', `${who} refused the Kerberos login: ${REASONS[failure.code] ?? `error ${failure.code}`}`, { status: failure.code })
}
