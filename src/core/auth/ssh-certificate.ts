import { createPublicKey, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'

/** Fields of the SSH wire format (RFC 4251, section 5). */
export class SshReader {
  readonly #data: Buffer
  #at = 0
  constructor(data: Uint8Array) { this.#data = Buffer.from(data.buffer, data.byteOffset, data.byteLength) }
  get offset(): number { return this.#at }
  get done(): boolean { return this.#at >= this.#data.length }
  #take(n: number): Buffer {
    if (this.#at + n > this.#data.length) throw new RangeError('Truncated SSH data')
    return this.#data.subarray(this.#at, this.#at += n)
  }
  uint32(): number { return this.#take(4).readUInt32BE() }
  uint64(): bigint { return this.#take(8).readBigUInt64BE() }
  bytes(): Buffer { return this.#take(this.uint32()) }
  string(): string { return this.bytes().toString('utf8') }
}

export function sshString(value: Uint8Array | string): Buffer {
  const data = Buffer.from(value as string)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  return Buffer.concat([length, data])
}

/** Type name at the start of a public key blob. */
export function keyType(blob: Uint8Array): string { return new SshReader(blob).string() }

const CERTIFICATE = /^(.+)-cert-v01@openssh\.com$/
/** Number of public key fields between nonce and serial. */
const KEY_FIELDS: Record<string, number> = { 'ssh-ed25519': 1, 'ssh-rsa': 2, 'ssh-dss': 4, 'ecdsa-sha2-nistp256': 2, 'ecdsa-sha2-nistp384': 2, 'ecdsa-sha2-nistp521': 2 }

export interface HostCertificate {
  /** The certified key as an ordinary blob. */
  key: Buffer
  host: boolean
  principals: string[]
  /** Seconds since the epoch. */
  validAfter: bigint
  validBefore: bigint
  criticalOptions: boolean
  authority: Buffer
  /** The signature of the authority is correct. */
  signed: boolean
}

/** Parses `*-cert-v01@openssh.com` blobs (OpenSSH PROTOCOL.certkeys). Undefined for ordinary keys. */
export function parseHostCertificate(blob: Uint8Array): HostCertificate | undefined {
  const r = new SshReader(blob)
  const type = CERTIFICATE.exec(r.string())?.[1]
  const fields = type === undefined ? undefined : KEY_FIELDS[type]
  if (type === undefined || fields === undefined) return undefined
  r.bytes() // nonce
  const key = Buffer.concat([sshString(type), ...Array.from({ length: fields }, () => sshString(r.bytes()))])
  r.uint64() // serial
  const kind = r.uint32()
  r.bytes() // key id
  const names = new SshReader(r.bytes())
  const principals: string[] = []
  while (!names.done) principals.push(names.string())
  const validAfter = r.uint64()
  const validBefore = r.uint64()
  const criticalOptions = r.bytes().length > 0
  r.bytes() // extensions
  r.bytes() // reserved
  const authority = Buffer.from(r.bytes())
  const content = blob.subarray(0, r.offset)
  return { key, host: kind === 2, principals, validAfter, validBefore, criticalOptions, authority, signed: verifySignature(authority, content, r.bytes()) }
}

function verifySignature(authority: Buffer, content: Uint8Array, signature: Buffer): boolean {
  const r = new SshReader(signature)
  const algorithm = r.string()
  const value = r.bytes()
  const key = publicKey(authority)
  if (!key) return false
  const type = keyType(authority)
  if (type === 'ssh-ed25519') return algorithm === type && verify(null, content, key, value)
  if (type === 'ssh-rsa') {
    // SHA-1 signatures are not accepted for certificates any more.
    const hash = { 'rsa-sha2-256': 'sha256', 'rsa-sha2-512': 'sha512' }[algorithm]
    return hash !== undefined && verify(hash, content, key, value)
  }
  if (algorithm !== type) return false
  const size = CURVES[type]!.size
  const pair = new SshReader(value)
  const plain = Buffer.concat([fixed(pair.bytes(), size), fixed(pair.bytes(), size)])
  return verify(CURVES[type]!.hash, content, { key, dsaEncoding: 'ieee-p1363' }, plain)
}

const CURVES: Record<string, { crv: string; size: number; hash: string }> = {
  'ecdsa-sha2-nistp256': { crv: 'P-256', size: 32, hash: 'sha256' },
  'ecdsa-sha2-nistp384': { crv: 'P-384', size: 48, hash: 'sha384' },
  'ecdsa-sha2-nistp521': { crv: 'P-521', size: 66, hash: 'sha512' },
}

/** Strips the sign byte or pads to the width of the curve. */
function fixed(value: Buffer, size: number): Buffer {
  const trimmed = value.length > size ? value.subarray(value.length - size) : value
  return Buffer.concat([Buffer.alloc(size - trimmed.length), trimmed])
}

function publicKey(blob: Buffer): KeyObject | undefined {
  const r = new SshReader(blob)
  const type = r.string()
  const url = (b: Buffer) => b.toString('base64url')
  if (type === 'ssh-ed25519') return createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: url(r.bytes()) } })
  if (type === 'ssh-rsa') {
    const [e, n] = [r.bytes(), r.bytes()]
    return createPublicKey({ format: 'jwk', key: { kty: 'RSA', e: url(e), n: url(n[0] === 0 ? n.subarray(1) : n) } })
  }
  const curve = CURVES[type]
  if (!curve) return undefined
  r.bytes() // curve name
  const point = r.bytes()
  return createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: curve.crv, x: url(point.subarray(1, 1 + curve.size)), y: url(point.subarray(1 + curve.size)) } })
}
