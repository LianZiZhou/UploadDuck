import { randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import net from 'node:net'
import { application, context, fields, flags, generalizedTime, generalString, integer, octets, only, readFlags, readInteger, readOctets, readString, sequence, sequenceOf, Tag, tlv } from '../../../src/core/kerberos/der.ts'
import type { DerReader } from '../../../src/core/kerberos/der.ts'
import { checksum, checksumType, decrypt, encrypt } from '../../../src/core/kerberos/enctypes.ts'
import type { EncryptionKey } from '../../../src/core/kerberos/enctypes.ts'
import type { Principal } from '../../../src/core/kerberos/messages.ts'

/**
 * Small KDC for what Apache Kerby cannot do: encryption types with SHA-2, referrals, wrong clocks and damaged answers. The tickets
 * are verified by the JDK in `jdk.test.ts`.
 */
export interface Key { type: number; value: Buffer }
export const newKey = (type: number): Key => ({ type, value: randomBytes(type === 17 || type === 19 ? 16 : 32) })

export interface KdcOptions {
  realm: string
  /** Keys by name, e.g. `host/files.quack.test` and `krbtgt/POND.TEST`. */
  keys: Record<string, Key>
  /** Realms to refer to, by the name of the service. */
  referrals?: Record<string, string>
  /** Other names of services. */
  aliases?: Record<string, string>
  /** Milliseconds that the clock is ahead. */
  offset?: number
  /** Longest answer over UDP. */
  udpLimit?: number
  /** Changes the answer. */
  tamper?: (reply: Buffer, parts: ReplyParts) => Buffer
}
export interface ReplyParts { client: Principal; server: Principal; sessionKey: Key; key: Key; nonce: number; ticket: Buffer; endTime: number }
export interface TestKdc {
  port: number
  /** `<transport> <service>` for each request that was understood. */
  requests: string[]
  /** Requests that were not valid. */
  errors: unknown[]
  options: KdcOptions
  close(): Promise<void>
}

const encodeName = (name: string[], type = 1): Buffer => fields({ 0: integer(type), 1: tlv(Tag.SEQUENCE, ...name.map(generalString)) })
const encodeKey = (key: EncryptionKey): Buffer => fields({ 0: integer(key.type), 1: octets(key.value) })
const seal = (key: EncryptionKey, usage: number, data: Buffer): Buffer => fields({ 0: integer(key.type), 2: octets(encrypt(key, usage, data)) })
const now = () => Math.floor(Date.now() / 1000)
const FORWARDABLE = 0x40000000

export function issueTicket(serviceKey: Key, server: Principal, client: Principal, sessionKey: Key, endTime: number, ticketFlags = FORWARDABLE): Buffer {
  const part = tlv(application(3), fields({
    0: flags(ticketFlags), 1: encodeKey(sessionKey), 2: generalString(client.realm), 3: encodeName(client.name), 4: fields({ 0: integer(1), 1: octets(Buffer.alloc(0)) }),
    5: generalizedTime(now()), 7: generalizedTime(endTime),
  }))
  return tlv(application(1), fields({ 0: integer(5), 1: generalString(server.realm), 2: encodeName(server.name, 2), 3: seal(serviceKey, 2, part) }))
}

const readNames = (f: DerReader): string[] => sequence(f.read(context(2)), n => { n.read(context(0)); return sequenceOf(n.read(context(1)), e => e.read(Tag.STRING).toString()) })
function unseal(data: Buffer, key: EncryptionKey, usage: number): Buffer {
  return sequence(data, f => {
    if (readInteger(f.read(context(0))) !== key.type) throw new Error('Wrong encryption type')
    f.optional(context(1))
    return decrypt(key, usage, readOctets(f.read(context(2))))
  })
}

function answer(request: Buffer, o: KdcOptions, log: (service: string) => void): Buffer {
  const clock = now() + (o.offset ?? 0) / 1000
  const { padata, body } = sequence(only(request, application(12)), f => {
    if (readInteger(f.read(context(1))) !== 5 || readInteger(f.read(context(2))) !== 12) throw new Error('Wrong header')
    const [padata] = sequenceOf(f.read(context(3)), e => sequence(e.raw(Tag.SEQUENCE), p => { if (readInteger(p.read(context(1))) !== 1) throw new Error('Not PA-TGS-REQ'); return readOctets(p.read(context(2))) }))
    return { padata: padata!, body: f.read(context(4)) }
  })
  const wanted = sequence(body, f => {
    const options = readFlags(f.read(context(0)))
    const realm = readString(f.read(context(2)))
    const name = sequence(f.read(context(3)), n => { n.read(context(0)); return sequenceOf(n.read(context(1)), e => e.read(Tag.STRING).toString()) })
    f.read(context(5))
    const nonce = readInteger(f.read(context(7)))
    return { options, realm, name, nonce, enctypes: sequenceOf(f.read(context(8)), e => readInteger(e.raw(Tag.INTEGER))) }
  })
  if (wanted.realm !== o.realm) throw new Error(`Wrong realm ${wanted.realm}`)
  const { ticket, authenticator } = sequence(only(padata, application(14)), f => {
    f.read(context(0)); f.read(context(1)); f.read(context(2))
    return { ticket: f.read(context(3)), authenticator: f.read(context(4)) }
  })
  // The ticket was issued by this KDC, or by one that refers to it.
  const part = sequence(only(ticket, application(1)), f => {
    f.read(context(0))
    const issuer = readString(f.read(context(1)))
    const name = readNames(f)
    const granting = o.keys[issuer === o.realm ? name.join('/') : `${name.join('/')}@${issuer}`]
    if (!granting) throw new Error(`No key for ${name.join('/')}@${issuer}`)
    return only(unseal(f.read(context(3)), granting, 2), application(3))
  })
  const session = sequence(part, f => {
    f.read(context(0))
    const key = sequence(f.read(context(1)), k => ({ type: readInteger(k.read(context(0))), value: readOctets(k.read(context(1))) }))
    const realm = readString(f.read(context(2)))
    const name = sequence(f.read(context(3)), n => { n.read(context(0)); return sequenceOf(n.read(context(1)), e => e.read(Tag.STRING).toString()) })
    f.read(context(4)); f.read(context(5)); f.read(context(7))
    return { key, client: { type: 1, realm, name } satisfies Principal }
  })
  const sent = sequence(only(unseal(authenticator, session.key, 7), application(2)), f => {
    f.read(context(0))
    if (readString(f.read(context(1))) !== session.client.realm || readNames(f).join('/') !== session.client.name.join('/')) throw new Error('Wrong user')
    const sum = sequence(f.read(context(3)), c => ({ type: readInteger(c.read(context(0))), value: readOctets(c.read(context(1))) }))
    if (sum.type !== checksumType(session.key) || !sum.value.equals(checksum(session.key, 6, body))) throw new Error('Wrong checksum of the body')
    f.read(context(4))
    return Date.parse(only(f.read(context(5)), Tag.TIME).toString().replace(/^(....)(..)(..)(..)(..)(..)Z$/, '$1-$2-$3T$4:$5:$6Z')) / 1000
  })
  if (Math.abs(sent - clock) > 300) return error(37, o, clock)
  const service = wanted.name.join('/')
  log(service)
  const referral = wanted.options & 0x10000 && o.referrals?.[service]
  const server: Principal = { type: 2, realm: o.realm, name: referral ? ['krbtgt', referral] : o.aliases?.[service]?.split('/') ?? wanted.name }
  const key = o.keys[server.name.join('/')]
  if (!key) return error(7, o, clock)
  const type = wanted.enctypes.find(t => t === key.type) ?? wanted.enctypes[0]!
  const sessionKey = newKey(type)
  const endTime = Math.floor(clock) + 3600
  const issued = issueTicket(key, server, session.client, sessionKey, endTime)
  const reply = tgsReply({ client: session.client, server, sessionKey, key: session.key, nonce: wanted.nonce, ticket: issued, endTime })
  return o.tamper?.(reply, { client: session.client, server, sessionKey, key: session.key, nonce: wanted.nonce, ticket: issued, endTime }) ?? reply
}

export function tgsReply(p: ReplyParts): Buffer {
  const part = tlv(application(26), fields({
    0: encodeKey(p.sessionKey), 1: tlv(Tag.SEQUENCE, fields({ 0: integer(0), 1: generalizedTime(now()) })), 2: integer(p.nonce), 4: flags(FORWARDABLE), 5: generalizedTime(now()),
    7: generalizedTime(p.endTime), 9: generalString(p.server.realm), 10: encodeName(p.server.name, 2),
  }))
  return tlv(application(13), fields({ 0: integer(5), 1: integer(13), 3: generalString(p.client.realm), 4: encodeName(p.client.name), 5: p.ticket, 6: seal(p.key, 8, part) }))
}
export function error(code: number, o: Pick<KdcOptions, 'realm'>, clock = now()): Buffer {
  return tlv(application(30), fields({
    0: integer(5), 1: integer(30), 4: generalizedTime(clock), 5: integer(0), 6: integer(code), 9: generalString(o.realm), 10: encodeName(['krbtgt', o.realm], 2), 11: generalString('invented reason'),
  }))
}

export async function startKdc(options: KdcOptions): Promise<TestKdc> {
  const requests: string[] = [], errors: unknown[] = []
  const handle = (request: Buffer, transport: string): Buffer | undefined => {
    try { return answer(request, options, service => requests.push(`${transport} ${service}`)) } catch (e) { errors.push(e); console.error('KDC:', e); return error(60, options) }
  }
  const tcp = net.createServer(socket => {
    let data = Buffer.alloc(0)
    socket.on('error', () => {})
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk as Buffer])
      if (data.length < 4 || data.length < 4 + data.readUInt32BE(0)) return
      const reply = handle(data.subarray(4), 'tcp')!
      const length = Buffer.alloc(4)
      length.writeUInt32BE(reply.length)
      // In two pieces, as a slow network would deliver it.
      socket.write(Buffer.concat([length, reply.subarray(0, 10)]))
      setTimeout(() => socket.end(reply.subarray(10)), 5)
    })
  })
  const { port, udp } = await listen(tcp)
  udp.on('message', (data, from) => {
    const reply = handle(data, 'udp')!
    udp.send(reply.length > (options.udpLimit ?? 65000) ? error(52, options) : reply, from.port, from.address)
  })
  return { port, requests, errors, options, close: async () => { udp.close(); await new Promise(done => tcp.close(done)) } }
}

/** Listens on a port that is free for TCP and UDP: other programs use the same numbers. */
async function listen(tcp: net.Server): Promise<{ port: number; udp: dgram.Socket }> {
  for (let attempt = 0; ; attempt++) {
    await new Promise<void>(done => tcp.listen(0, '127.0.0.1', done))
    const { port } = tcp.address() as net.AddressInfo
    const udp = dgram.createSocket('udp4')
    const failure = await new Promise<Error | undefined>(done => udp.once('error', done).bind(port, '127.0.0.1', () => done(undefined)))
    if (!failure) return { port, udp }
    udp.close()
    await new Promise(done => tcp.close(done))
    if (attempt === 10) throw failure
  }
}

// ---- files
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b }
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }
const data32 = (d: Uint8Array | string) => { const b = Buffer.from(d as string); return Buffer.concat([u32(b.length), b]) }
const data16 = (d: string | Buffer) => { const b = Buffer.from(d as string); return Buffer.concat([u16(b.length), b]) }

export interface CacheEntry { client: Principal; server: Principal; key: Key; endTime: number; ticket: Buffer; authTime?: number; flags?: number }
/** Credential cache as MIT Kerberos writes it. */
export function cacheFile(principal: Principal, entries: CacheEntry[], { version = 4, offset, settings = false }: { version?: number; offset?: number; settings?: boolean } = {}): Buffer {
  const name = (p: Principal) => Buffer.concat([u32(p.type), u32(p.name.length), data32(p.realm), ...p.name.map(n => data32(n))])
  const entry = (e: CacheEntry) => Buffer.concat([
    name(e.client), name(e.server), u16(e.key.type), ...version === 3 ? [u16(e.key.type)] : [], data32(e.key.value), u32(e.authTime ?? now()), u32(0), u32(e.endTime), u32(0), Buffer.from([0]), u32(e.flags ?? FORWARDABLE),
    u32(1), u16(2), data32(Buffer.from([127, 0, 0, 1])), u32(1), u16(1), data32('data'), data32(e.ticket), data32(''),
  ])
  const header = version === 4 ? data16(offset === undefined ? '' : Buffer.concat([u16(1), u16(8), u32(Math.trunc(offset / 1000)), u32(offset % 1000 * 1000)])) : Buffer.alloc(0)
  const setting = entry({ client: principal, server: { type: 0, realm: 'X-CACHECONF:', name: ['krb5_ccache_conf_data', 'fast_avail'] }, key: { type: 0, value: Buffer.alloc(0) }, endTime: 0, authTime: 0, ticket: Buffer.from('yes') })
  return Buffer.concat([Buffer.from([5, version]), header, name(principal), ...settings ? [setting] : [], ...entries.map(entry)])
}
export function keytabFile(entries: { principal: Principal; key: Key }[]): Buffer {
  return Buffer.concat([Buffer.from([5, 2]), ...entries.map(({ principal: p, key }) => {
    const entry = Buffer.concat([u16(p.name.length), data16(p.realm), ...p.name.map(n => data16(n)), u32(p.type), u32(now()), Buffer.from([1]), u16(key.type), data16(key.value), u32(1)])
    return Buffer.concat([u32(entry.length), entry])
  })])
}
