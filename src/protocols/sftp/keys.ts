import { createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, sign as cryptoSign, timingSafeEqual } from 'node:crypto'
import type { JsonWebKeyInput, KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { argon2d, argon2i, argon2id } from '@noble/hashes/argon2.js'
import ssh2 from 'ssh2'
import { BackendError } from '../../core/errors.ts'
import { mpint, string, trimZeros, uint32, uint8, WireReader } from './wire.ts'

export interface PrivateKey {
  /** Public half in SSH wire format. */
  publicKey: Buffer
  /** Returns the complete signature blob: algorithm name and signature. */
  sign(data: Buffer, algorithm: string): Buffer
}
export interface KeyFile {
  /** Undefined when it cannot be read without the passphrase. */
  publicKey?: Buffer
  encrypted: boolean
  /** Rejects with `login-failure` for a wrong passphrase. */
  unlock(passphrase?: string): PrivateKey
}

const CERTIFICATE = '-cert-v01@openssh.com'
const CURVES: Record<string, string> = { 'P-256': 'nistp256', 'P-384': 'nistp384', 'P-521': 'nistp521' }
const HASHES: Record<string, string> = {
  'ssh-rsa': 'sha1', 'rsa-sha2-256': 'sha256', 'rsa-sha2-512': 'sha512', 'ssh-dss': 'sha1',
  'ecdsa-sha2-nistp256': 'sha256', 'ecdsa-sha2-nistp384': 'sha384', 'ecdsa-sha2-nistp521': 'sha512',
}

export const keyType = (blob: Buffer): string => new WireReader(blob).text()
export const isCertificate = (blob: Buffer): boolean => keyType(blob).endsWith(CERTIFICATE)
export const isSecurityKey = (blob: Buffer): boolean => keyType(blob).startsWith('sk-')
/** `SHA256:...` as printed by ssh-keygen. */
export const fingerprint = (blob: Buffer): string => 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')

/** Reads `authorized_keys` style, certificate (`-cert.pub`) and RFC 4716 public key files. */
export function parsePublicKey(text: string): Buffer | undefined {
  const rfc4716 = /^---- BEGIN SSH2 PUBLIC KEY ----\r?\n([\s\S]+?)---- END SSH2 PUBLIC KEY ----/m.exec(text)?.[1]
  // Header lines (`Comment: ...`) may be continued with a backslash.
  const base64 = rfc4716?.replace(/^[^:\r\n]+:(?:[^\r\n]*\\\r?\n)*[^\r\n]*\r?\n/gm, '') ?? /^((?:ssh|ecdsa|sk)-[\w@.-]+)\s+([\w+/=]+)/m.exec(text)?.[2]
  if (base64 === undefined) return undefined
  const blob = Buffer.from(base64, 'base64')
  try { return keyType(blob) ? blob : undefined } catch { return undefined }
}

/** The plain public key contained in a certificate. */
export function certifiedKey(certificate: Buffer): Buffer {
  const reader = new WireReader(certificate)
  const type = reader.text().replace(CERTIFICATE, '')
  reader.string() // nonce
  const fields = type === 'ssh-dss' ? 4 : type === 'ssh-rsa' || type.startsWith('ecdsa-') || type.startsWith('sk-ssh-') ? 2 : type.startsWith('sk-') ? 3 : 1
  const plain = type.startsWith('sk-') ? `${type}@openssh.com` : type
  return Buffer.concat([string(plain), ...Array.from({ length: fields }, () => string(reader.string()))])
}

/** Signature algorithms to try for a public key, best first. `supported` is the `server-sig-algs` extension (RFC 8308). */
export function signatureAlgorithms(blob: Buffer, supported: string[] | undefined): string[] {
  const type = keyType(blob)
  const suffix = type.endsWith(CERTIFICATE) ? CERTIFICATE : ''
  if (type !== 'ssh-rsa' + suffix) return [type]
  // Servers without the extension predate SHA-2 signatures, or are too simple to announce them.
  const algorithms = ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'].filter(a => supported ? supported.includes(a) || supported.includes(a + suffix) : a !== 'rsa-sha2-512')
  return algorithms.map(a => a + suffix)
}
/** The algorithm that names the signature itself, which differs for certificates. */
export const plainAlgorithm = (algorithm: string): string => algorithm.replace(CERTIFICATE, '')

/** Undefined when the file does not contain a private key. One character per byte: the MAC of PuTTY covers the comment, whatever its encoding is. */
export const readKeyFile = async (path: string): Promise<KeyFile | undefined> => parsePrivateKey(await readFile(path, 'latin1'))

/** Detects the format of a private key file: OpenSSH, PEM (PKCS#1, SEC 1, PKCS#8, DSA) or PuTTY. */
export function parsePrivateKey(text: string): KeyFile | undefined {
  const pem = /-----BEGIN ((?:[A-Z]+ )*)PRIVATE KEY-----[\s\S]+?-----END \1PRIVATE KEY-----/.exec(text)
  if (pem) return pem[1] === 'OPENSSH ' ? openSshKey(pem[0]) : pem[1] === 'DSA ' ? viaSsh2(pem[0], /ENCRYPTED/.test(pem[0])) : pemKey(pem[0])
  return /^PuTTY-User-Key-File-\d/.test(text) ? puttyKey(text) : undefined
}

const wrongPassphrase = (cause?: unknown): BackendError => new BackendError('login-failure', 'The passphrase of the private key is wrong.', { cause })
const invalid = (message: string, cause?: unknown): BackendError => new BackendError('invalid-argument', message, { title: 'Invalid private key', cause })

function openSshKey(pem: string): KeyFile {
  const reader = new WireReader(Buffer.from(pem.replace(/-----[^-]+-----/g, ''), 'base64'))
  if (reader.bytes(15).toString('latin1') !== 'openssh-key-v1\0') throw invalid('Unknown OpenSSH key format')
  const encrypted = reader.text() !== 'none'
  reader.string(); reader.string(); reader.uint32() // key derivation and number of keys
  const publicKey = Buffer.from(reader.string())
  if (isSecurityKey(publicKey)) {
    // The file only holds a credential handle, the token signs.
    return { publicKey, encrypted: false, unlock() { throw new BackendError('unsupported', 'Security keys (FIDO2) can only be used through an SSH agent. Add the key with ssh-add.') } }
  }
  return { ...viaSsh2(pem, encrypted), publicKey }
}

/** Formats that ssh2 reads: OpenSSH (bcrypt) and traditional DSA. */
function viaSsh2(pem: string, encrypted: boolean): KeyFile {
  const unlock = (passphrase?: string): PrivateKey => {
    if (encrypted && !passphrase) throw wrongPassphrase()
    const parsed = ssh2.utils.parseKey(pem, passphrase)
    const key = Array.isArray(parsed) ? parsed[0] : parsed
    if (key === undefined || key instanceof Error) throw encrypted && !/unsupported/i.test(key?.message ?? '') ? wrongPassphrase(key) : invalid(key?.message ?? 'Empty key file', key)
    return signer(toKeyObject(key.getPrivatePEM()), key.getPublicSSH())
  }
  return encrypted ? { encrypted, unlock } : eager(unlock())
}

function pemKey(pem: string): KeyFile {
  const encrypted = /ENCRYPTED/.test(pem)
  const unlock = (passphrase?: string): PrivateKey => {
    if (encrypted && !passphrase) throw wrongPassphrase()
    let key: KeyObject
    try { key = createPrivateKey({ key: pem, format: 'pem', ...(encrypted && { passphrase }) }) } catch (e) { throw encrypted ? wrongPassphrase(e) : invalid((e as Error).message, e) }
    return signer(key, encodePublicKey(key))
  }
  return encrypted ? { encrypted, unlock } : eager(unlock())
}

const eager = (key: PrivateKey): KeyFile => ({ publicKey: key.publicKey, encrypted: false, unlock: () => key })

function toKeyObject(key: string | JsonWebKeyInput): KeyObject {
  try { return createPrivateKey(key) } catch (e) { throw invalid(`The private key cannot be used: ${(e as Error).message}`, e) }
}

function encodePublicKey(key: KeyObject): Buffer {
  const jwk = createPublicKey(key).export({ format: 'jwk' })
  const field = (name: 'n' | 'e' | 'x' | 'y') => Buffer.from(jwk[name] as string, 'base64url')
  if (jwk.kty === 'RSA') return Buffer.concat([string('ssh-rsa'), mpint(field('e')), mpint(field('n'))])
  if (jwk.crv === 'Ed25519') return Buffer.concat([string('ssh-ed25519'), string(field('x'))])
  const curve = CURVES[jwk.crv ?? '']
  if (!curve) throw invalid(`Unsupported key type ${jwk.crv ?? jwk.kty}`)
  return Buffer.concat([string(`ecdsa-sha2-${curve}`), string(curve), string(Buffer.concat([uint8(4), field('x'), field('y')]))])
}

function signer(key: KeyObject, publicKey: Buffer): PrivateKey {
  return { publicKey, sign(data, algorithm) {
    const plain = plainAlgorithm(algorithm)
    const hash = HASHES[plain] ?? null
    // r and s of (EC)DSA back to back, each padded to the size of the group order.
    const raw = cryptoSign(hash, data, { key, dsaEncoding: 'ieee-p1363' })
    const half = raw.length / 2
    return Buffer.concat([string(plain), string(plain.startsWith('ecdsa-') ? Buffer.concat([mpint(raw.subarray(0, half)), mpint(raw.subarray(half))]) : raw)])
  } }
}

/** PuTTY private keys, versions 2 and 3 (PuTTY manual, appendix C). */
function puttyKey(text: string): KeyFile {
  const lines = text.split(/\r\n|\n|\r/)
  const fields: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const [, name, value] = /^([\w-]+): ?(.*)$/.exec(lines[i]!) ?? []
    if (name === undefined || value === undefined) continue
    fields[name] = name.endsWith('-Lines') ? lines.slice(i + 1, i += 1 + Number(value)).join('') : value
    if (name.endsWith('-Lines')) i--
  }
  const version = 'PuTTY-User-Key-File-3' in fields ? 3 : 2
  const type = fields[`PuTTY-User-Key-File-${version}`]
  const cipher = fields.Encryption ?? 'none'
  if (type === undefined || !fields['Public-Lines'] || !fields['Private-Lines'] || !fields['Private-MAC']) throw invalid('Damaged or unsupported PuTTY key file')
  if (cipher !== 'none' && cipher !== 'aes256-cbc') throw invalid(`Unsupported cipher ${cipher} of PuTTY key file`)
  const encrypted = cipher !== 'none'
  const publicKey = Buffer.from(fields['Public-Lines'], 'base64')
  const stored = Buffer.from(fields['Private-Lines'], 'base64')

  const unlock = (passphrase?: string): PrivateKey => {
    if (encrypted && !passphrase) throw wrongPassphrase()
    const secrets = version === 3 ? deriveArgon2(fields, encrypted ? passphrase : undefined) : deriveSha1(encrypted ? passphrase! : '')
    let plain = stored
    if (encrypted) {
      const decipher = createDecipheriv('aes-256-cbc', secrets.key, secrets.iv).setAutoPadding(false)
      plain = Buffer.concat([decipher.update(stored), decipher.final()])
    }
    const mac = createHmac(version === 3 ? 'sha256' : 'sha1', secrets.mac)
      .update(Buffer.concat([string(type), string(cipher), string(Buffer.from(fields.Comment ?? '', 'latin1')), string(publicKey), string(plain)])).digest()
    const expected = Buffer.from(fields['Private-MAC']!, 'hex')
    if (expected.length !== mac.length || !timingSafeEqual(mac, expected)) throw encrypted ? wrongPassphrase() : invalid('The PuTTY key file is damaged')
    return signer(puttyKeyObject(type, publicKey, plain), publicKey)
  }
  return { publicKey, encrypted, unlock }
}

interface PuttySecrets { key: Uint8Array; iv: Uint8Array; mac: Uint8Array }
function deriveSha1(passphrase: string): PuttySecrets {
  const sha1 = (...parts: (string | Buffer)[]) => createHash('sha1').update(Buffer.concat(parts.map(p => Buffer.from(p as string)))).digest()
  return { key: Buffer.concat([sha1(uint32(0), passphrase), sha1(uint32(1), passphrase)]).subarray(0, 32), iv: Buffer.alloc(16), mac: sha1('putty-private-key-file-mac-key', passphrase) }
}
function deriveArgon2(fields: Record<string, string>, passphrase: string | undefined): PuttySecrets {
  if (passphrase === undefined) return { key: Buffer.alloc(0), iv: Buffer.alloc(0), mac: Buffer.alloc(0) }
  const derive = { Argon2id: argon2id, Argon2i: argon2i, Argon2d: argon2d }[fields['Key-Derivation'] ?? '']
  if (!derive) throw invalid(`Unsupported key derivation ${fields['Key-Derivation']} of PuTTY key file`)
  const out = derive(Buffer.from(passphrase), Buffer.from(fields['Argon2-Salt'] ?? '', 'hex'), {
    m: Number(fields['Argon2-Memory']), t: Number(fields['Argon2-Passes']), p: Number(fields['Argon2-Parallelism']), dkLen: 80,
  })
  return { key: out.subarray(0, 32), iv: out.subarray(32, 48), mac: out.subarray(48) }
}

function puttyKeyObject(type: string, publicKey: Buffer, plain: Buffer): KeyObject {
  const pub = new WireReader(publicKey)
  const priv = new WireReader(plain)
  pub.string() // type
  if (type === 'ssh-rsa') {
    const [e, n] = [pub.string(), pub.string()]
    const [d, p, q, qi] = [priv.string(), priv.string(), priv.string(), priv.string()]
    const reduce = (prime: Buffer) => fromBigInt(toBigInt(d) % (toBigInt(prime) - 1n))
    return toKeyObject({ format: 'jwk', key: { kty: 'RSA', n: url(n), e: url(e), d: url(d), p: url(p), q: url(q), dp: url(reduce(p)), dq: url(reduce(q)), qi: url(qi) } })
  }
  if (type === 'ssh-ed25519') {
    const x = pub.string()
    // Stored as a number, so that leading or trailing zero bytes of the 32 byte seed may be missing.
    const seed = Buffer.alloc(32)
    priv.string().copy(seed)
    return toKeyObject({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: x.toString('base64url'), d: seed.toString('base64url') } })
  }
  const curve = Object.entries(CURVES).find(([, name]) => type === `ecdsa-sha2-${name}`)?.[0]
  if (curve) {
    pub.string() // curve name
    const point = pub.string()
    const size = (point.length - 1) / 2
    const d = trimZeros(priv.string())
    const padded = Buffer.concat([Buffer.alloc(size - d.length), d])
    return toKeyObject({ format: 'jwk', key: { kty: 'EC', crv: curve, x: point.subarray(1, 1 + size).toString('base64url'), y: point.subarray(1 + size).toString('base64url'), d: padded.toString('base64url') } })
  }
  if (type === 'ssh-dss') {
    const numbers = [Buffer.of(0), pub.string(), pub.string(), pub.string(), pub.string(), priv.string()]
    const body = Buffer.concat(numbers.map(n => der(0x02, n)))
    return toKeyObject(`-----BEGIN DSA PRIVATE KEY-----\n${der(0x30, body).toString('base64')}\n-----END DSA PRIVATE KEY-----`)
  }
  throw invalid(`Unsupported key type ${type}`)
}

const url = (mpintValue: Uint8Array): string => Buffer.from(trimZeros(mpintValue)).toString('base64url')
const toBigInt = (value: Buffer): bigint => BigInt('0x' + (value.toString('hex') || '0'))
const fromBigInt = (value: bigint): Buffer => { const hex = value.toString(16); return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex') }
function der(tag: number, content: Uint8Array): Buffer {
  const n = content.length
  return Buffer.concat([Buffer.from(n < 0x80 ? [tag, n] : n < 0x100 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 0xff]), content])
}
