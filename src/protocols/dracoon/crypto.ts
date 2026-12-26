import { constants, createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPair, pbkdf2, privateDecrypt, publicEncrypt, randomBytes } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import { promisify } from 'node:util'
import { BackendError, toBackendError } from '../../core/errors.ts'

/*
 * Triple-Crypt: files are encrypted with AES-256-GCM and a random file key. The file key is encrypted with RSA-OAEP for
 * every user of the room. Private keys are stored on the server, encrypted with the user's decryption password.
 */

/** `A` is RSA-2048. */
export type KeyPairVersion = 'A' | 'RSA-4096'
export interface EncryptedKey { key: string; iv: string; tag?: string; version: string }
export interface PublicKeyContainer { version: string; publicKey: string }
export interface PrivateKeyContainer { version: string; privateKey: string }
export interface KeyPairContainer { privateKeyContainer: PrivateKeyContainer; publicKeyContainer: PublicKeyContainer }
export interface FileKey { key: Buffer; iv: Buffer; tag?: Buffer }

const KEY_SIZE = 32, IV_SIZE = 12, TAG_SIZE = 16, BLOCK = 16
/** A counter of 32 bits, less the blocks reserved by GCM. */
export const MAX_ENCRYPTED_SIZE = (2 ** 32 - 2) * BLOCK
const PBKDF2_ITERATIONS = 1_300_000
/** Protects against a server that keeps the client busy forever. */
const MAX_PBKDF2_ITERATIONS = 100_000_000

export function isKeyPairVersion(version: string): version is KeyPairVersion { return version === 'A' || version === 'RSA-4096' }
/** Key pair that opens a file key, or undefined for unknown algorithms. */
export function keyPairOf(fileKeyVersion: string): KeyPairVersion | undefined {
  return fileKeyVersion === 'A' ? 'A' : fileKeyVersion === 'RSA-4096/AES-256-GCM' ? 'RSA-4096' : undefined
}

export function generateFileKey(): FileKey { return { key: randomBytes(KEY_SIZE), iv: randomBytes(IV_SIZE) } }

// ---- RSA-OAEP

/** Version A uses SHA-256 for the label and SHA-1 for the mask, a combination that `node:crypto` does not offer. */
function maskHash(version: KeyPairVersion): string { return version === 'A' ? 'sha1' : 'sha256' }

function mgf1(seed: Buffer, length: number, hash: string): Buffer {
  const out: Buffer[] = []
  for (let i = 0, n = 0; n < length; i++) {
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(i)
    const digest = createHash(hash).update(seed).update(counter).digest()
    out.push(digest)
    n += digest.length
  }
  return Buffer.concat(out, length)
}

function xor(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length)
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i]!
  return out
}

const LABEL_HASH = createHash('sha256').digest()

function oaepEncrypt(key: KeyObject, data: Buffer, hash: string): Buffer {
  const size = (key.asymmetricKeyDetails?.modulusLength ?? 0) / 8
  const block = Buffer.alloc(size - LABEL_HASH.length - 1)
  if (data.length > block.length - LABEL_HASH.length - 1) throw new BackendError('interoperability', 'The public key is too small')
  LABEL_HASH.copy(block)
  block[block.length - data.length - 1] = 1
  data.copy(block, block.length - data.length)
  const seed = randomBytes(LABEL_HASH.length)
  const masked = xor(block, mgf1(seed, block.length, hash))
  return publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(1), xor(seed, mgf1(masked, seed.length, hash)), masked]))
}

function oaepDecrypt(key: KeyObject, data: Buffer, hash: string): Buffer | undefined {
  const plain = privateDecrypt({ key, padding: constants.RSA_NO_PADDING }, data)
  const n = LABEL_HASH.length
  const masked = plain.subarray(1 + n)
  const seed = xor(plain.subarray(1, 1 + n), mgf1(masked, n, hash))
  const block = xor(masked, mgf1(seed, masked.length, hash))
  const start = block.indexOf(1, n)
  if (plain[0] !== 0 || !block.subarray(0, n).equals(LABEL_HASH) || start < 0 || block.subarray(n, start).some(b => b !== 0)) return undefined
  return block.subarray(start + 1)
}

export function encryptFileKey(key: FileKey, recipient: PublicKeyContainer): EncryptedKey {
  const { version } = recipient
  if (!isKeyPairVersion(version)) throw new BackendError('unsupported', `Unknown key pair algorithm ${version}`)
  let publicKey: KeyObject
  try { publicKey = createPublicKey(recipient.publicKey) } catch (e) { throw new BackendError('interoperability', 'The server sent an invalid public key', { cause: e }) }
  return {
    key: oaepEncrypt(publicKey, key.key, maskHash(version)).toString('base64'), iv: key.iv.toString('base64'),
    ...(key.tag && { tag: key.tag.toString('base64') }), version: version === 'A' ? 'A' : 'RSA-4096/AES-256-GCM',
  }
}

export function decryptFileKey(encrypted: EncryptedKey, privateKey: KeyObject): FileKey {
  const version = keyPairOf(encrypted.version)
  if (!version) throw new BackendError('unsupported', `Unknown file key algorithm ${encrypted.version}`)
  let key: Buffer | undefined
  try { key = oaepDecrypt(privateKey, Buffer.from(encrypted.key, 'base64'), maskHash(version)) } catch { /* reported below */ }
  const iv = Buffer.from(encrypted.iv, 'base64')
  const tag = encrypted.tag ? Buffer.from(encrypted.tag, 'base64') : undefined
  if (key?.length !== KEY_SIZE || iv.length !== IV_SIZE || (tag && tag.length !== TAG_SIZE)) throw new BackendError('interoperability', 'The file key cannot be decrypted')
  return { key, iv, ...(tag && { tag }) }
}

// ---- key pairs

interface Der { tag: number; body: Buffer; children(): Der[] }

function readDer(data: Buffer): Der[] {
  const out: Der[] = []
  for (let i = 0; i < data.length;) {
    const tag = data[i++]!
    let length = data[i++] ?? 0
    if (length & 0x80) {
      const n = length & 0x7f
      if (n === 0 || n > 4 || i + n > data.length) throw new Error('Invalid DER length')
      length = data.readUIntBE(i, n)
      i += n
    }
    if (i + length > data.length) throw new Error('Truncated DER value')
    const body = data.subarray(i, i + length)
    out.push({ tag, body, children: () => readDer(body) })
    i += length
  }
  return out
}

function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body])
  const size: number[] = []
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) size.unshift(n % 256)
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length, ...size]), body])
}

const SEQUENCE = 0x30, OID = 0x06, OCTETS = 0x04, INTEGER = 0x02
const PBES2 = '2a864886f70d01050d', PBKDF2 = '2a864886f70d01050c', AES_256_CBC = '60864801650304012a'
const PRFS: Record<string, string> = { '2a864886f70d0207': 'sha1', '2a864886f70d0209': 'sha256', '2a864886f70d020a': 'sha384', '2a864886f70d020b': 'sha512' }
const CIPHERS: Record<string, { name: string; size: number }> = {
  '608648016503040102': { name: 'aes-128-cbc', size: 16 }, '608648016503040116': { name: 'aes-192-cbc', size: 24 }, [AES_256_CBC]: { name: 'aes-256-cbc', size: 32 },
}
const deriveKey = promisify(pbkdf2)

interface EncryptedPrivateKey { salt: Buffer; iterations: number; digest: string; cipher: { name: string; size: number }; iv: Buffer; data: Buffer }

/** Reads the PKCS#8 container itself, since deriving the key in the library would block the process for a noticeable time. */
function parsePrivateKey(pem: string): EncryptedPrivateKey {
  const body = /-----BEGIN ENCRYPTED PRIVATE KEY-----([\s\S]+?)-----END ENCRYPTED PRIVATE KEY-----/.exec(pem)?.[1]
  if (!body) throw new Error('Not an encrypted private key')
  const [info] = readDer(Buffer.from(body, 'base64'))
  const [algorithm, data] = info!.children()
  const [scheme, parameters] = algorithm!.children()
  if (scheme!.body.toString('hex') !== PBES2) throw new Error('Unknown encryption scheme')
  const [kdf, encryption] = parameters!.children()
  const [kdfId, kdfParameters] = kdf!.children()
  if (kdfId!.body.toString('hex') !== PBKDF2) throw new Error('Unknown key derivation')
  const [salt, count, ...rest] = kdfParameters!.children()
  const prf = rest.find(d => d.tag === SEQUENCE)?.children()[0]
  const digest = prf ? PRFS[prf.body.toString('hex')] : 'sha1'
  const [cipherId, iv] = encryption!.children()
  const cipher = CIPHERS[cipherId!.body.toString('hex')]
  const iterations = Number.parseInt(count!.body.toString('hex'), 16)
  if (!digest || !cipher || !(iterations > 0 && iterations <= MAX_PBKDF2_ITERATIONS)) throw new Error('Unknown key encryption')
  return { salt: salt!.body, iterations, digest, cipher, iv: iv!.body, data: data!.body }
}

/** Rejects with `login-failure` for a wrong password. */
export async function decryptPrivateKey(container: PrivateKeyContainer, password: string): Promise<KeyObject> {
  let parsed: EncryptedPrivateKey
  try { parsed = parsePrivateKey(container.privateKey) } catch (e) { throw new BackendError('interoperability', 'The server sent an invalid private key', { cause: e }) }
  const encodings: Buffer[] = [Buffer.from(password, 'utf8')]
  // Older clients encoded passwords as ISO 8859-1.
  if (/[\x80-\xff]/.test(password) && !/[^\x00-\xff]/.test(password)) encodings.push(Buffer.from(password, 'latin1'))
  for (const secret of encodings) {
    const key = await deriveKey(secret, parsed.salt, parsed.iterations, parsed.cipher.size, parsed.digest)
    try {
      const decipher = createDecipheriv(parsed.cipher.name, key, parsed.iv)
      return createPrivateKey({ key: Buffer.concat([decipher.update(parsed.data), decipher.final()]), format: 'der', type: 'pkcs8' })
    } catch { /* wrong password */ }
  }
  throw new BackendError('login-failure', 'The decryption password is wrong.')
}

async function encryptPrivateKey(pkcs8: Buffer, password: string): Promise<string> {
  const salt = randomBytes(20), iv = randomBytes(16)
  const key = await deriveKey(Buffer.from(password, 'utf8'), salt, PBKDF2_ITERATIONS, 32, 'sha1')
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  const iterations = Buffer.alloc(4)
  iterations.writeUInt32BE(PBKDF2_ITERATIONS)
  const oid = (id: string) => der(OID, Buffer.from(id, 'hex'))
  const info = der(SEQUENCE,
    der(SEQUENCE, oid(PBES2), der(SEQUENCE,
      der(SEQUENCE, oid(PBKDF2), der(SEQUENCE, der(OCTETS, salt), der(INTEGER, iterations.subarray(1)))),
      der(SEQUENCE, oid(AES_256_CBC), der(OCTETS, iv)))),
    der(OCTETS, cipher.update(pkcs8), cipher.final()))
  return `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${info.toString('base64').replace(/.{64}(?!$)/g, '$&\n')}\n-----END ENCRYPTED PRIVATE KEY-----\n`
}

export async function generateUserKeyPair(version: KeyPairVersion, password: string): Promise<KeyPairContainer> {
  const { publicKey, privateKey } = await promisify(generateKeyPair)('rsa', {
    modulusLength: version === 'A' ? 2048 : 4096, publicExponent: 0x10001,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  })
  return { privateKeyContainer: { version, privateKey: await encryptPrivateKey(privateKey, password) }, publicKeyContainer: { version, publicKey } }
}

// ---- file contents

/**
 * Decrypts a whole file and fails at the end when the content does not match the tag. The last data is held back until then, so that
 * a damaged file is never complete.
 */
export function decryptStream(key: FileKey): Transform {
  if (!key.tag) throw new BackendError('interoperability', 'The file key has no authentication tag')
  const decipher = createDecipheriv('aes-256-gcm', key.key, key.iv)
  decipher.setAuthTag(key.tag)
  let held: Buffer = Buffer.alloc(0)
  return new Transform({
    transform(chunk: Buffer, _encoding, done) { run(done, () => { const ready = held; held = decipher.update(chunk); return ready }) },
    flush(done) {
      try { decipher.final(); done(null, held.length ? held : undefined) } catch (e) {
        done(new BackendError('checksum-mismatch', 'The encrypted file is damaged or was modified', { cause: e }))
      }
    },
  })
}

function run(done: TransformCallback, work: () => Buffer): void {
  try { const out = work(); done(null, out.length ? out : undefined) } catch (e) { done(toBackendError(e)) }
}

// ---- ranges and parts

/** Key stream of GCM starting at byte `offset`. Encrypts and decrypts, without authentication. */
function counterStream(key: FileKey, offset: number) {
  const counter = Buffer.alloc(BLOCK)
  key.iv.copy(counter)
  counter.writeUInt32BE(2 + Math.floor(offset / BLOCK), IV_SIZE)
  const cipher = createCipheriv('aes-256-ctr', key.key, counter)
  if (offset % BLOCK) cipher.update(Buffer.alloc(offset % BLOCK))
  return cipher
}

/** Decrypts from byte `offset` on. A part of a file cannot be authenticated, as the tag covers the whole content. */
export function decryptRange(key: FileKey, offset: number): Transform {
  const cipher = counterStream(key, offset)
  return new Transform({ transform(chunk: Buffer, _encoding, done) { run(done, () => cipher.update(chunk)) } })
}

/** Nonce of the authentication code of one part. Part numbers start with 1, so it differs from the nonce of the file. */
function partNonce(key: FileKey, number: number): Buffer {
  const nonce = Buffer.from(key.iv)
  nonce.writeUInt32BE((nonce.readUInt32BE(0) ^ number) >>> 0, 0)
  return nonce
}

/**
 * Encrypts one part of a file independently of the others. `tag` is the GMAC of the part and may be stored: it allows
 * `combineTags` to calculate the tag of the whole file without reading the parts again.
 */
export function encryptPart(key: FileKey, number: number, offset: number): Transform & { tag?: Buffer } {
  const cipher = counterStream(key, offset)
  const mac = createCipheriv('aes-256-gcm', key.key, partNonce(key, number))
  // Aligns the part with the blocks of the file. GHASH is linear, so parts may share a block.
  if (offset % BLOCK) mac.setAAD(Buffer.alloc(offset % BLOCK))
  const stream: Transform & { tag?: Buffer } = new Transform({
    transform(chunk: Buffer, _encoding, done) { run(done, () => { const out = cipher.update(chunk); if (out.length) mac.setAAD(out); return out }) },
    flush(done) { run(done, () => { mac.final(); stream.tag = mac.getAuthTag(); return Buffer.alloc(0) }) },
  })
  return stream
}

const toInteger = (b: Buffer): bigint => BigInt('0x' + b.toString('hex'))
const REDUCTION = 0xe1n << 120n

/** Multiplication in GF(2^128) with the bit order of GCM: the most significant bit is the coefficient of x^0. */
function multiply(a: bigint, b: bigint): bigint {
  let product = 0n
  for (let i = 127n; i >= 0n; i--) {
    if ((a >> i) & 1n) product ^= b
    b = b & 1n ? (b >> 1n) ^ REDUCTION : b >> 1n
  }
  return product
}

/** Tag of the file consisting of the given consecutive parts. */
export function combineTags(key: FileKey, parts: { number: number; size: number; tag: Buffer }[]): Buffer {
  const block = (data: Buffer): bigint => { const c = createCipheriv('aes-256-ecb', key.key, null).setAutoPadding(false); return toInteger(c.update(data)) }
  const mask = (nonce: Buffer): bigint => block(Buffer.concat([nonce, Buffer.from([0, 0, 0, 1])]))
  const h = block(Buffer.alloc(BLOCK))
  const powers = new Map<number, bigint>()
  const power = (exponent: number): bigint => {
    let result = powers.get(exponent)
    if (result === undefined) {
      result = 1n << 127n
      for (let n = exponent, square = h; n > 0; n = Math.floor(n / 2)) { if (n % 2) result = multiply(result, square); square = multiply(square, square) }
      powers.set(exponent, result)
    }
    return result
  }
  // The value after each part is that of the previous parts moved on by the blocks of this part.
  let sum = 0n, offset = 0
  for (const { number, size, tag } of parts) {
    const authenticated = offset % BLOCK + size
    const own = toInteger(tag) ^ mask(partNonce(key, number)) ^ multiply(BigInt(authenticated) * 8n << 64n, h)
    const blocks = Math.ceil((offset + size) / BLOCK) - Math.ceil(offset / BLOCK)
    sum = (blocks ? multiply(sum, power(blocks)) : sum) ^ own
    offset += size
  }
  return Buffer.from((sum ^ multiply(BigInt(offset) * 8n, h) ^ mask(key.iv)).toString(16).padStart(2 * TAG_SIZE, '0'), 'hex')
}