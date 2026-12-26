import { createHmac, randomBytes } from 'node:crypto'

// NTLMv2 client messages, MS-NLMP. Key exchange (RC4) is not negotiated: HTTP does not sign or seal messages.

/** MD4 (RFC 1320). Neither BoringSSL nor OpenSSL 3 without its legacy provider has it. */
export function md4(data: Uint8Array): Buffer {
  const length = ((data.length + 8) >> 6) + 1
  const input = Buffer.alloc(length * 64)
  input.set(data)
  input[data.length] = 0x80
  input.writeUInt32LE((data.length * 8) >>> 0, input.length - 8)
  input.writeUInt32LE(Math.floor(data.length / 0x20000000), input.length - 4)
  let [a, b, c, d] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476] as [number, number, number, number]
  const rotate = (x: number, n: number) => (x << n) | (x >>> (32 - n))
  const rounds: { f: (x: number, y: number, z: number) => number; add: number; order: number[]; shifts: number[] }[] = [
    { f: (x, y, z) => (x & y) | (~x & z), add: 0, order: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], shifts: [3, 7, 11, 19] },
    { f: (x, y, z) => (x & y) | (x & z) | (y & z), add: 0x5a827999, order: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15], shifts: [3, 5, 9, 13] },
    { f: (x, y, z) => x ^ y ^ z, add: 0x6ed9eba1, order: [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15], shifts: [3, 9, 11, 15] },
  ]
  for (let block = 0; block < input.length; block += 64) {
    const before = [a, b, c, d] as const
    for (const { f, add, order, shifts } of rounds) {
      for (let i = 0; i < 16; i++) {
        const next = rotate((a + f(b, c, d) + input.readUInt32LE(block + order[i]! * 4) + add) | 0, shifts[i % 4]!)
        ;[a, b, c, d] = [d, next, b, c]
      }
    }
    a = (a + before[0]) | 0; b = (b + before[1]) | 0; c = (c + before[2]) | 0; d = (d + before[3]) | 0
  }
  const out = Buffer.alloc(16)
  ;[a, b, c, d].forEach((word, i) => out.writeInt32LE(word | 0, i * 4))
  return out
}

const hmac = (key: Uint8Array, ...parts: Uint8Array[]): Buffer => {
  const h = createHmac('md5', key)
  for (const p of parts) h.update(p)
  return h.digest()
}
const unicode = (text: string): Buffer => Buffer.from(text, 'utf16le')

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1')
const FLAG = {
  unicode: 0x1, oem: 0x2, requestTarget: 0x4, ntlm: 0x200, alwaysSign: 0x8000, extendedSecurity: 0x80000,
  targetInfo: 0x800000, version: 0x2000000, key128: 0x20000000, key56: 0x80000000,
} as const
const FLAGS = Object.values(FLAG).reduce((all, f) => (all | f) >>> 0, 0)
/** Windows 10, NTLMSSP revision 15. Only informative. */
const VERSION = Buffer.from([10, 0, 0, 0, 0, 0, 0, 15])
/** AV pair ids of the target information. */
const AV = { end: 0, flags: 6, timestamp: 7, targetName: 9 } as const

/** NEGOTIATE_MESSAGE. */
export function ntlmNegotiate(): Buffer {
  const message = Buffer.alloc(40)
  SIGNATURE.copy(message)
  message.writeUInt32LE(1, 8)
  message.writeUInt32LE(FLAGS, 12)
  message.writeUInt32LE(40, 20)
  message.writeUInt32LE(40, 28)
  VERSION.copy(message, 32)
  return message
}

export interface NtlmChallenge { flags: number; challenge: Buffer; targetInfo: Buffer }

/** Reads a CHALLENGE_MESSAGE; undefined when `message` is something else. */
export function parseNtlmChallenge(message: Buffer): NtlmChallenge | undefined {
  if (message.length < 32 || !message.subarray(0, 8).equals(SIGNATURE) || message.readUInt32LE(8) !== 2) return undefined
  const flags = message.readUInt32LE(20)
  let targetInfo = Buffer.alloc(0)
  if (message.length >= 48 && flags & FLAG.targetInfo) {
    const length = message.readUInt16LE(40)
    const offset = message.readUInt32LE(44)
    if (offset + length > message.length) return undefined
    targetInfo = Buffer.from(message.subarray(offset, offset + length))
  }
  return { flags, challenge: Buffer.from(message.subarray(24, 32)), targetInfo }
}

function readPairs(info: Buffer): Map<number, Buffer> {
  const pairs = new Map<number, Buffer>()
  for (let at = 0; at + 4 <= info.length;) {
    const id = info.readUInt16LE(at)
    if (id === AV.end) break
    const end = at + 4 + info.readUInt16LE(at + 2)
    pairs.set(id, info.subarray(at + 4, end))
    at = end
  }
  return pairs
}

function writePairs(pairs: Map<number, Buffer>): Buffer {
  const parts: Buffer[] = []
  for (const [id, value] of [...pairs, [AV.end, Buffer.alloc(0)] as const]) {
    const head = Buffer.alloc(4)
    head.writeUInt16LE(id, 0)
    head.writeUInt16LE(value.length, 2)
    parts.push(head, value)
  }
  return Buffer.concat(parts)
}

/** NTOWFv2: the key derived from the password. */
export function ntlmKey(username: string, domain: string, password: string): Buffer {
  return hmac(md4(unicode(password)), unicode(username.toUpperCase() + domain))
}

/** NTLMv2 response to a server challenge, together with the session key. */
export function ntlmv2Response(key: Buffer, serverChallenge: Uint8Array, clientChallenge: Uint8Array, time: Uint8Array, targetInfo: Uint8Array): { response: Buffer; sessionKey: Buffer } {
  const blob = Buffer.concat([Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), time, clientChallenge, Buffer.alloc(4), targetInfo, Buffer.alloc(4)])
  const proof = hmac(key, serverChallenge, blob)
  return { response: Buffer.concat([proof, blob]), sessionKey: hmac(key, proof) }
}

function fileTime(ms: number): Buffer {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE((BigInt(ms) + 11_644_473_600_000n) * 10_000n)
  return out
}

export interface NtlmLogin {
  username: string
  domain: string
  password: string
  workstation: string
  /** Service principal name, `HTTP/<host>`. */
  target?: string
}

/** AUTHENTICATE_MESSAGE answering the server's `challenge` message, or undefined when that is malformed. */
export function ntlmAuthenticate(login: NtlmLogin, negotiate: Buffer, challenge: Buffer): Buffer | undefined {
  const server = parseNtlmChallenge(challenge)
  if (!server) return undefined
  const pairs = readPairs(server.targetInfo)
  const timestamp = pairs.get(AV.timestamp)
  if (timestamp) {
    // Announces the message integrity code.
    const flags = Buffer.alloc(4)
    const known = pairs.get(AV.flags)
    if (known && known.length !== 4) return undefined
    flags.writeUInt32LE(((known?.readUInt32LE() ?? 0) | 2) >>> 0)
    pairs.set(AV.flags, flags)
    if (login.target) pairs.set(AV.targetName, unicode(login.target))
  }
  const key = ntlmKey(login.username, login.domain, login.password)
  const clientChallenge = randomBytes(8)
  const { response, sessionKey } = ntlmv2Response(key, server.challenge, clientChallenge, timestamp ?? fileTime(Date.now()), server.targetInfo.length ? writePairs(pairs) : Buffer.alloc(0))
  const lm = timestamp ? Buffer.alloc(24) : Buffer.concat([hmac(key, server.challenge, clientChallenge), clientChallenge])

  const head = Buffer.alloc(88)
  SIGNATURE.copy(head)
  head.writeUInt32LE(3, 8)
  const payload: Buffer[] = []
  let offset = head.length
  const field = (at: number, data: Buffer) => {
    head.writeUInt16LE(data.length, at)
    head.writeUInt16LE(data.length, at + 2)
    head.writeUInt32LE(offset, at + 4)
    payload.push(data)
    offset += data.length
  }
  field(28, unicode(login.domain))
  field(36, unicode(login.username))
  field(44, unicode(login.workstation))
  field(12, lm)
  field(20, response)
  field(52, Buffer.alloc(0))
  head.writeUInt32LE((server.flags & FLAGS & ~FLAG.oem) >>> 0, 60)
  VERSION.copy(head, 64)
  const message = Buffer.concat([head, ...payload])
  if (timestamp) hmac(sessionKey, negotiate, challenge, message).copy(message, 72)
  return message
}

/** Splits `DOMAIN\\user`. `user@domain` is sent as it is. */
export function splitDomain(username: string, defaultDomain: string): { username: string; domain: string } {
  const i = username.indexOf('\\')
  if (i >= 0) return { domain: username.slice(0, i), username: username.slice(i + 1) }
  return { domain: username.includes('@') ? '' : defaultDomain, username }
}
