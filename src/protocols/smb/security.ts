import { createHash } from 'node:crypto'
import type { Operation } from './connection.ts'
import { aesCmac, aesGmac, ccmOpen, ccmSeal, deriveKey, gcmOpen, gcmSeal, hmacSha256 } from './crypto.ts'
import { Command, HeaderFlag } from './messages.ts'

export const Dialect = { V202: 0x0202, V210: 0x0210, V300: 0x0300, V302: 0x0302, V311: 0x0311 } as const
/** Identifiers of the encryption negotiate context. */
export const Cipher = { NONE: 0, AES128_CCM: 1, AES128_GCM: 2, AES256_CCM: 3, AES256_GCM: 4 } as const
export const Signing = { HMAC_SHA256: 0, AES_CMAC: 1, AES_GMAC: 2 } as const
const TRANSFORM_HEADER = 52

/**
 * Whether the access control list of a self-relative security descriptor ([MS-DTYP] 2.4.6) contains more than what the file
 * has inherited from its folder.
 */
export function hasOwnPermissions(descriptor: Buffer): boolean {
  const PRESENT = 0x4, PROTECTED = 0x1000, INHERITED = 0x10
  const control = descriptor.readUInt16LE(2), list = descriptor.readUInt32LE(16)
  if (!(control & PRESENT) || !list) return false
  if (control & PROTECTED) return true
  for (let i = 0, at = list + 8; i < descriptor.readUInt16LE(list + 4); i++, at += descriptor.readUInt16LE(at + 2)) if (!(descriptor.readUInt8(at + 1) & INHERITED)) return true
  return false
}

export function preauthHash(previous: Buffer, packet: Buffer): Buffer {
  return createHash('sha512').update(previous).update(packet).digest()
}

export interface KeyParameters {
  dialect: number
  cipher: number
  signing: number
  sessionKey: Buffer
  /** Hash over all messages before the login completed (3.1.1). */
  preauthHash: Buffer
  /** Sign all messages that are not encrypted. */
  signAll: boolean
  encryptAll: boolean
}

/** Signs and encrypts the messages of one session. */
export class SessionKeys {
  readonly #p: KeyParameters
  readonly #signingKey: Buffer
  readonly #sealingKey: Buffer
  readonly #openingKey: Buffer
  #nonce = 0n

  constructor(p: KeyParameters) {
    this.#p = p
    const modern = p.dialect === Dialect.V311
    const length = p.cipher === Cipher.AES256_CCM || p.cipher === Cipher.AES256_GCM ? 32 : 16
    const derive = (label: string, oldLabel: string, oldContext: string, bytes = 16) => modern
      ? deriveKey(p.sessionKey, `${label}\0`, p.preauthHash, bytes)
      : deriveKey(p.sessionKey, `${oldLabel}\0`, Buffer.from(`${oldContext}\0`, 'latin1'), bytes)
    this.#signingKey = p.dialect < Dialect.V300 ? p.sessionKey : derive('SMBSigningKey', 'SMB2AESCMAC', 'SmbSign')
    this.#sealingKey = derive('SMBC2SCipherKey', 'SMB2AESCCM', 'ServerIn ', length)
    this.#openingKey = derive('SMBS2CCipherKey', 'SMB2AESCCM', 'ServerOut', length)
  }

  encrypts(operations: Operation[]): boolean {
    return this.#p.cipher !== Cipher.NONE && (this.#p.encryptAll || operations.some(o => o.encrypt))
  }
  signs(operations: Operation[]): boolean {
    return this.#p.signAll || operations.some(o => o.sign)
  }

  /** Signature of one message, whose signature field is zero. */
  sign(message: Buffer[]): Buffer {
    if (this.#p.signing === Signing.HMAC_SHA256) return hmacSha256(this.#signingKey, message)
    if (this.#p.signing === Signing.AES_CMAC) return aesCmac(this.#signingKey, message)
    const header = message[0]!
    const nonce = Buffer.alloc(12)
    header.copy(nonce, 0, 24, 32)
    nonce[8] = (header.readUInt32LE(16) & HeaderFlag.RESPONSE) | (header.readUInt16LE(12) === Command.CANCEL ? 2 : 0)
    return aesGmac(this.#signingKey, nonce, message)
  }

  /** Wraps a chain of messages into an encrypted one. */
  seal(message: Buffer[], sessionId: bigint): Buffer[] {
    const header = Buffer.alloc(TRANSFORM_HEADER)
    header.writeUInt32LE(0x424d53fd, 0)
    // Unique per key: both are bound to this session.
    header.writeBigUInt64LE(this.#nonce++, 20)
    header.writeUInt32LE(message.reduce((n, p) => n + p.length, 0), 36)
    header.writeUInt16LE(1, 42)
    header.writeBigUInt64LE(sessionId, 44)
    const seal = this.#usesGcm() ? gcmSeal : ccmSeal
    const { data, tag } = seal(this.#sealingKey, this.#nonceOf(header), header.subarray(20), message)
    header.set(tag, 4)
    return [header, ...data]
  }

  /** Undefined when the message is not authentic. */
  open(message: Buffer): Buffer | undefined {
    if (this.#p.cipher === Cipher.NONE) return undefined
    const open = this.#usesGcm() ? gcmOpen : ccmOpen
    return open(this.#openingKey, this.#nonceOf(message), message.subarray(20, TRANSFORM_HEADER), message.subarray(TRANSFORM_HEADER), message.subarray(4, 20))
  }

  #usesGcm(): boolean { return this.#p.cipher === Cipher.AES128_GCM || this.#p.cipher === Cipher.AES256_GCM }
  #nonceOf(header: Buffer): Buffer { return header.subarray(20, this.#usesGcm() ? 32 : 31) }
}
