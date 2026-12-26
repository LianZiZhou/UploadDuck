import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { hmac } from '@noble/hashes/hmac.js'
import { md5 } from '@noble/hashes/legacy.js'
import { BackendError } from '../../core/errors.ts'
import { equal, Rc4 } from './crypto.ts'
import { md4 } from './md4.ts'
import { slice, toFileTime, utf16 } from './wire.ts'

export interface Identity {
  /** Empty for an anonymous login. */
  user: string
  domain: string
  password: string
}

const Flag = {
  UNICODE: 0x1, REQUEST_TARGET: 0x4, SIGN: 0x10, SEAL: 0x20, NTLM: 0x200, ANONYMOUS: 0x800, ALWAYS_SIGN: 0x8000,
  EXTENDED_SECURITY: 0x80000, TARGET_INFO: 0x800000, VERSION: 0x2000000, KEY_128: 0x20000000, KEY_EXCHANGE: 0x40000000, KEY_56: 0x80000000,
} as const
const OFFERED = Object.values(Flag).reduce((a, b) => a | b, 0) & ~Flag.ANONYMOUS
const Av = { EOL: 0, COMPUTER: 1, FLAGS: 6, TIMESTAMP: 7, TARGET_NAME: 9, CHANNEL_BINDINGS: 10 } as const
const MIC_PROVIDED = 2
const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1')
/** Windows 10, NTLMSSP revision 15. */
const VERSION = Buffer.from([10, 0, 0, 0, 0, 0, 0, 15])
const EMPTY = Buffer.alloc(0)

export function hmacMd5(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
  const mac = hmac.create(md5, key)
  for (const p of parts) mac.update(p)
  return Buffer.from(mac.digest())
}

/** NTOWFv2: the key of all NTLMv2 computations. */
export function passwordKey({ user, domain, password }: Identity): Buffer {
  // Windows maps single characters, so that the length never changes.
  const upper = [...user].map(c => { const u = c.toUpperCase(); return u.length === c.length ? u : c }).join('')
  return hmacMd5(md4(utf16(password)), utf16(upper + domain))
}

export function clientBlob(time: bigint, clientChallenge: Uint8Array, targetInfo: Uint8Array): Buffer {
  const head = Buffer.alloc(28)
  head[0] = head[1] = 1
  head.writeBigUInt64LE(time, 8)
  head.set(clientChallenge, 16)
  return Buffer.concat([head, targetInfo, Buffer.alloc(4)])
}

/** NTProofStr */
export function proof(key: Uint8Array, serverChallenge: Uint8Array, blob: Uint8Array): Buffer {
  return hmacMd5(key, serverChallenge, blob)
}

/** Integrity check over the three messages; `authenticate` has a zeroed MIC field. */
export function messageIntegrity(sessionKey: Uint8Array, negotiate: Uint8Array, challenge: Uint8Array, authenticate: Uint8Array): Buffer {
  return hmacMd5(sessionKey, negotiate, challenge, authenticate)
}

export interface Challenge { flags: number; challenge: Buffer; targetInfo: Map<number, Buffer> }

export function parseChallenge(message: Buffer): Challenge {
  if (message.length < 48 || !message.subarray(0, 8).equals(SIGNATURE) || message.readUInt32LE(8) !== 2) throw new BackendError('interoperability', 'Invalid NTLM challenge')
  const info = slice(message, message.readUInt32LE(44), message.readUInt16LE(40))
  const targetInfo = new Map<number, Buffer>()
  for (let i = 0; i + 4 <= info.length;) {
    const id = info.readUInt16LE(i), length = info.readUInt16LE(i + 2)
    if (id === Av.EOL) break
    targetInfo.set(id, slice(info, i + 4, length))
    i += 4 + length
  }
  return { flags: message.readUInt32LE(20), challenge: message.subarray(24, 32), targetInfo }
}

function encodeTargetInfo(pairs: Map<number, Buffer>): Buffer {
  const parts: Buffer[] = []
  for (const [id, value] of pairs) {
    const head = Buffer.alloc(4)
    head.writeUInt16LE(id, 0); head.writeUInt16LE(value.length, 2)
    parts.push(head, value)
  }
  return Buffer.concat([...parts, Buffer.alloc(4)])
}

/** Client side of one NTLMv2 authentication ([MS-NLMP] 3.1.5). */
export class NtlmClient {
  readonly #identity: Identity
  readonly #server: string
  readonly #negotiate: Buffer
  #flags = 0
  #sessionKey: Buffer = EMPTY
  #signer: MessageSigner | undefined
  #verifier: MessageSigner | undefined

  /** `server` is the name the user connects to; it becomes part of the authenticated target name. */
  constructor(identity: Identity, server: string) {
    this.#identity = identity
    this.#server = server
    this.#negotiate = Buffer.alloc(40)
    SIGNATURE.copy(this.#negotiate)
    this.#negotiate.writeUInt32LE(1, 8)
    this.#negotiate.writeUInt32LE(OFFERED >>> 0, 12)
    VERSION.copy(this.#negotiate, 32)
  }

  /** Exported session key, valid after `authenticate`. */
  get sessionKey(): Buffer { return this.#sessionKey }
  negotiate(): Buffer { return this.#negotiate }

  authenticate(message: Buffer): Buffer {
    const { flags, challenge, targetInfo } = parseChallenge(message)
    if (!(flags & Flag.UNICODE)) throw new BackendError('interoperability', 'The server does not support Unicode NTLM messages')
    const anonymous = this.#identity.user === ''
    this.#flags = flags & OFFERED | (anonymous ? Flag.ANONYMOUS : 0)
    let domain = this.#identity.domain
    // `.\user` means a local account of the server.
    if (domain === '.') domain = targetInfo.get(Av.COMPUTER)?.toString('utf16le') ?? ''

    let nt: Buffer = EMPTY, lm: Buffer = Buffer.alloc(1), key: Buffer = Buffer.alloc(16)
    const time = targetInfo.get(Av.TIMESTAMP)
    if (!anonymous) {
      const responseKey = passwordKey({ ...this.#identity, domain })
      const clientChallenge = randomBytes(8)
      if (time) {
        const flagsPair = Buffer.alloc(4)
        flagsPair.writeUInt32LE((targetInfo.get(Av.FLAGS)?.readUInt32LE() ?? 0) | MIC_PROVIDED)
        targetInfo.set(Av.FLAGS, flagsPair)
      }
      targetInfo.set(Av.CHANNEL_BINDINGS, Buffer.alloc(16))
      targetInfo.set(Av.TARGET_NAME, utf16(`cifs/${this.#server}`))
      const blob = clientBlob(time?.readBigUInt64LE() ?? toFileTime(Date.now()), clientChallenge, encodeTargetInfo(targetInfo))
      const proofString = proof(responseKey, challenge, blob)
      nt = Buffer.concat([proofString, blob])
      lm = time ? Buffer.alloc(24) : Buffer.concat([hmacMd5(responseKey, challenge, clientChallenge), clientChallenge])
      key = hmacMd5(responseKey, proofString)
    }
    let encryptedKey: Buffer = EMPTY
    this.#sessionKey = key
    if (this.#flags & Flag.KEY_EXCHANGE) {
      this.#sessionKey = randomBytes(16)
      encryptedKey = new Rc4(key).update(this.#sessionKey)
    }

    const head = Buffer.alloc(88)
    SIGNATURE.copy(head)
    head.writeUInt32LE(3, 8)
    // Order of the fields; Windows places the strings first in the payload.
    const fields = [lm, nt, utf16(anonymous ? '' : domain), utf16(this.#identity.user), utf16(workstation()), encryptedKey]
    let offset = head.length
    for (const i of [2, 3, 4, 0, 1, 5]) {
      const at = 12 + i * 8, length = fields[i]!.length
      head.writeUInt16LE(length, at); head.writeUInt16LE(length, at + 2); head.writeUInt32LE(offset, at + 4)
      offset += length
    }
    head.writeUInt32LE(this.#flags >>> 0, 60)
    VERSION.copy(head, 64)
    const out = Buffer.concat([head, ...[2, 3, 4, 0, 1, 5].map(i => fields[i]!)])
    if (time && !anonymous) messageIntegrity(this.#sessionKey, this.#negotiate, message, out).copy(out, 72)
    this.#signer = new MessageSigner(this.#sessionKey, 'client-to-server', this.#flags)
    this.#verifier = new MessageSigner(this.#sessionKey, 'server-to-client', this.#flags)
    return out
  }

  /** Signs the SPNEGO mechanism list. */
  sign(message: Uint8Array): Buffer { return this.#signer!.sign(message) }
  verify(message: Uint8Array, signature: Uint8Array): boolean { return equal(this.#verifier!.sign(message), signature) }
}

/** GSS_GetMIC with extended session security ([MS-NLMP] 3.4.4.2). */
export class MessageSigner {
  readonly #key: Uint8Array
  readonly #cipher: Rc4 | undefined
  #sequence = 0
  constructor(sessionKey: Uint8Array, direction: 'client-to-server' | 'server-to-client', flags: number) {
    const magic = (purpose: string) => Buffer.from(`session key to ${direction} ${purpose} key magic constant\0`, 'latin1')
    const sealing = flags & Flag.KEY_128 ? sessionKey : sessionKey.subarray(0, flags & Flag.KEY_56 ? 7 : 5)
    this.#key = md5(Buffer.concat([sessionKey, magic('signing')]))
    if (flags & Flag.KEY_EXCHANGE) this.#cipher = new Rc4(md5(Buffer.concat([sealing, magic('sealing')])))
  }
  sign(message: Uint8Array): Buffer {
    const out = Buffer.alloc(16)
    out[0] = 1
    out.writeUInt32LE(this.#sequence++, 12)
    const checksum = hmacMd5(this.#key, out.subarray(12), message).subarray(0, 8)
    out.set(this.#cipher?.update(checksum) ?? checksum, 4)
    return out
  }
}

/** Accounts can be restricted to workstations by this name. */
function workstation(): string {
  return hostname().split('.')[0]!.slice(0, 15).toUpperCase()
}
