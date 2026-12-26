import { randomInt, timingSafeEqual } from 'node:crypto'
import { BackendError } from '../errors.ts'
import { application, DerReader, invalid, only, Tag, tlv } from './der.ts'
import { checksum, randomKey } from './enctypes.ts'
import type { EncryptionKey } from './enctypes.ts'
import { apRequest, credentialsMessage, formatPrincipal, readApReply, readError, refusal, timestamp } from './messages.ts'
import type { Credential, Timestamp } from './messages.ts'

/** A GSS-API context with a service, seen from the client. */
export interface Initiator {
  /** User that the ticket belongs to, e.g. `duck@EXAMPLE.NET`. */
  readonly user: string
  /** Service that the ticket is for, e.g. `host/files.example.net@EXAMPLE.NET`. */
  readonly service: string
  /** The service has proved its identity. */
  readonly established: boolean
  /** Takes the last token of the service, none at first, and returns the next one to send, if any. */
  step(token?: Uint8Array): Buffer | undefined
  /** Signs data. Requires `established`. */
  mic(data: Uint8Array): Buffer
}

/** Kerberos 5, 1.2.840.113554.1.2.2. */
export const KERBEROS_OID = Buffer.from('2a864886f712010202', 'hex')

const Token = { REQUEST: 0x0100, REPLY: 0x0200, ERROR: 0x0300, MIC: 0x0404 } as const
const ContextFlag = { DELEGATE: 1, MUTUAL: 2, CONFIDENTIALITY: 16, INTEGRITY: 32 } as const
const CHECKSUM_TYPE = 0x8003
const Usage = { ACCEPTOR_SIGN: 23, INITIATOR_SIGN: 25 } as const
const SENT_BY_ACCEPTOR = 1, ACCEPTOR_SUBKEY = 4
const MIC_HEADER = 16

export interface ContextOptions {
  /** Current time of the KDC in milliseconds. */
  now: number
  /** Copy of the login ticket that the service may use on behalf of the user. */
  forwarded?: Credential
}

/** Kerberos V5 GSS-API mechanism (RFC 4121) with mutual authentication. */
export class KerberosInitiator implements Initiator {
  readonly user: string
  readonly service: string
  readonly #credential: Credential
  readonly #options: ContextOptions
  readonly #time: Timestamp
  readonly #subkey: EncryptionKey
  #acceptorSubkey: EncryptionKey | undefined
  /** At most 30 bits, because some implementations take larger numbers for negative ones. */
  #sequence = randomInt(0, 0x3fffffff)
  #state: 'new' | 'waiting' | 'established' | 'failed' = 'new'

  constructor(credential: Credential, options: ContextOptions) {
    this.#credential = credential
    this.#options = options
    this.#time = timestamp(options.now)
    this.#subkey = randomKey(credential.key)
    this.user = formatPrincipal(credential.client)
    this.service = formatPrincipal(credential.server)
  }

  get established(): boolean { return this.#state === 'established' }

  step(token?: Uint8Array): Buffer | undefined {
    if (this.#state === 'new' && !token?.length) {
      this.#state = 'waiting'
      return this.#request()
    }
    if (this.#state !== 'waiting' || !token) throw invalid('unexpected token')
    this.#state = 'failed'
    const { type, message } = readToken(Buffer.from(token))
    if (type === Token.ERROR) {
      const failure = readError(message)
      throw failure ? refusal(this.service, failure) : invalid('bad error token')
    }
    if (type !== Token.REPLY) throw invalid('unexpected token type')
    this.#acceptorSubkey = readApReply(message, this.#credential.key, this.#time).subkey
    this.#state = 'established'
    return undefined
  }

  #request(): Buffer {
    const { forwarded } = this.#options
    const delegation = forwarded && credentialsMessage(this.#credential, forwarded, this.#time)
    // The first 16 bytes after the length are for channel bindings, which are not used.
    const value = Buffer.alloc(24)
    value.writeUInt32LE(16, 0)
    value.writeUInt32LE(ContextFlag.MUTUAL | ContextFlag.CONFIDENTIALITY | ContextFlag.INTEGRITY | (delegation ? ContextFlag.DELEGATE : 0), 20)
    const parts: Buffer[] = [value]
    if (delegation) {
      const header = Buffer.alloc(4)
      header.writeUInt16LE(1, 0)
      header.writeUInt16LE(delegation.length, 2)
      parts.push(header, delegation)
    }
    const message = apRequest(this.#credential, { time: this.#time, checksum: { type: CHECKSUM_TYPE, value: Buffer.concat(parts) }, subkey: this.#subkey, sequenceNumber: this.#sequence })
    return tlv(application(0), tlv(Tag.OID, KERBEROS_OID), Buffer.from([Token.REQUEST >> 8, 0]), message)
  }

  mic(data: Uint8Array): Buffer {
    if (!this.established) throw new BackendError('login-failure', 'The Kerberos login is not complete')
    const header = micHeader(this.#acceptorSubkey ? ACCEPTOR_SUBKEY : 0, this.#sequence++)
    return Buffer.concat([header, checksum(this.#acceptorSubkey ?? this.#subkey, Usage.INITIATOR_SIGN, data, header)])
  }
  /** Whether the service has signed `data`. */
  verifyMic(data: Uint8Array, token: Buffer): boolean {
    const key = this.#acceptorSubkey ?? this.#subkey
    const header = token.subarray(0, MIC_HEADER)
    const flags = SENT_BY_ACCEPTOR | (this.#acceptorSubkey ? ACCEPTOR_SUBKEY : 0)
    if (!this.established || token.length < MIC_HEADER || !header.subarray(0, 8).equals(micHeader(flags, 0).subarray(0, 8))) return false
    const expected = checksum(key, Usage.ACCEPTOR_SIGN, data, header), actual = token.subarray(MIC_HEADER)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }
}

/** RFC 4121, section 4.2.6.1. */
function micHeader(flags: number, sequence: number): Buffer {
  const header = Buffer.alloc(MIC_HEADER, 0xff)
  header.writeUInt16BE(Token.MIC, 0)
  header[2] = flags
  header.writeBigUInt64BE(BigInt(sequence), 8)
  return header
}

function readToken(token: Buffer): { type: number; message: Buffer } {
  const content = only(token, application(0))
  const reader = new DerReader(content)
  const oid = reader.raw(Tag.OID)
  if (!only(oid, Tag.OID).equals(KERBEROS_OID)) throw invalid('another mechanism')
  const rest = content.subarray(oid.length)
  if (rest.length < 2) throw invalid('truncated')
  return { type: rest.readUInt16BE(0), message: rest.subarray(2) }
}
