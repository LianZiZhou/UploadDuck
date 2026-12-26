import { createHash, hkdfSync, pbkdf2, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { argon2idAsync } from '@noble/hashes/argon2.js'
import type { ContentCipher, NodeType } from './content.ts'
import { GCM_NONCE, GCM_OVERHEAD, gcmOpen, gcmSeal, openAll, sealAll, truncated } from './content.ts'
import { BackendError } from '../errors.ts'
import { throwIfAborted } from '../util/async.ts'
import { joinPath } from '../util/paths.ts'
import { clearName, nameBytes } from './layout.ts'
import type { Folder, Layout } from './layout.ts'
import { wrongPassphrase } from './masterkey.ts'
import { base32Encode, base64UrlDecode, equal, gcmDecrypt, hmac, passphraseBytes, sivDecrypt, sivEncrypt, unwrapKey, vaultFailure } from './primitives.ts'

// Unified Vault Format, specification version 1: https://github.com/encryption-alliance/unified-vault-format
// Passwords with Argon2id and shortened names are additions of Cryptomator (documentation of cryptolib 3).

const SPEC_VERSION = 1
/** Bounds the work an untrusted file can cause. */
const MAX_ITERATIONS = 10_000_000
/** KiB times passes; about half a minute. */
const MAX_ARGON2_WORK = 2 ** 23
const MAX_ARGON2_MEMORY = 2 ** 20
const derive = promisify(pbkdf2)

/** Names longer than `threshold` are shortened; undefined when they never are. */
export interface UvfMetadata { seeds: Map<string, Buffer>; initialSeed: string; latestSeed: string; salt: Buffer; threshold?: number }

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const damaged = (cause?: unknown) => vaultFailure('The vault metadata is damaged or has been tampered with.', cause === undefined ? {} : { cause })
function object(v: unknown): Json { if (!isObject(v)) throw damaged(); return v }
function bytes(v: unknown, length?: number): Buffer {
  const data = typeof v === 'string' ? base64UrlDecode(v, false) : undefined
  if (!data || (length !== undefined && data.length !== length)) throw damaged()
  return data
}
function parse(data: Uint8Array): Json {
  try { return object(JSON.parse(Buffer.from(data).toString('utf8'))) } catch (e) { throw e instanceof BackendError ? e : damaged(e) }
}

export function kdf(secret: Uint8Array, salt: Uint8Array, length: number, context: string): Buffer {
  return Buffer.from(hkdfSync('sha512', secret, salt, Buffer.from(context, 'ascii'), length))
}

/** Identifies a seed without revealing it. */
export function seedDigests(metadata: UvfMetadata): string[] {
  return [...metadata.seeds.values()].map(seed => kdf(seed, metadata.salt, 32, 'seedDigest').toString('base64url'))
}

/** Decrypts and validates `vault.uvf` with the recipient that is protected by a passphrase. */
const ARGON2 = 'org.cryptomator.password.argon2'
/** Key encryption key of a recipient, or undefined when it is not protected by a passphrase. */
function keyDerivation(header: Json): ((password: Buffer, signal?: AbortSignal) => Promise<Buffer>) | undefined {
  const count = (v: unknown, max: number): number => { if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) throw damaged(); return v }
  if (header.alg === 'PBES2-HS512+A256KW') {
    const iterations = count(header.p2c, MAX_ITERATIONS)
    const salt = Buffer.concat([Buffer.from(`${header.alg}\0`), bytes(header.p2s)])
    return password => derive(password, salt, iterations, 32, 'sha512')
  }
  if (header.alg !== 'A256KW' || header.kid !== ARGON2) return undefined
  const m = count(header[`${ARGON2}.memoryKiB`], MAX_ARGON2_MEMORY), p = count(header[`${ARGON2}.parallelism`], 256)
  const t = count(header[`${ARGON2}.iterations`], Math.floor(MAX_ARGON2_WORK / m))
  const salt = bytes(header[`${ARGON2}.salt`])
  if (m < 8 * p || salt.length < 8) throw damaged()
  return async (password, signal) => Buffer.from(await argon2idAsync(password, salt, { t, m, p, dkLen: 32, onProgress: () => throwIfAborted(signal) }))
}

export async function openMetadata(data: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<UvfMetadata> {
  const jwe = parse(data)
  if (typeof jwe.protected !== 'string' || !Array.isArray(jwe.recipients) || !jwe.recipients.length) throw damaged()
  const header = parse(bytes(jwe.protected))
  if (header['uvf.spec.version'] !== SPEC_VERSION) throw new BackendError('unsupported', 'This version of the Unified Vault Format is not supported.')
  if (header.enc !== 'A256GCM' || header.cty !== 'json' || 'zip' in header || !Array.isArray(header.crit) || header.crit.length !== 1 || header.crit[0] !== 'uvf.spec.version') throw damaged()
  const recipients = jwe.recipients.map(r => ({ header: object(object(r).header), key: (r as Json).encrypted_key }))
  const candidates = recipients.flatMap(r => { const derivation = keyDerivation(r.header); return derivation ? [{ derivation, key: bytes(r.key) }] : [] })
  if (!candidates.length) throw new BackendError('unsupported', 'This vault cannot be unlocked with a passphrase.')
  let contentKey: Buffer | undefined
  const password = passphraseBytes(passphrase)
  try {
    for (const { derivation, key } of candidates) {
      const kek = await derivation(password, signal)
      try { contentKey = unwrapKey(kek, key); break } catch { /* another recipient may match */ } finally { kek.fill(0) }
    }
  } finally { password.fill(0) }
  if (!contentKey) throw wrongPassphrase()
  let payload: Json
  const associated = Buffer.from(jwe.protected + (typeof jwe.aad === 'string' ? '.' + jwe.aad : ''), 'ascii')
  try { payload = parse(gcmDecrypt(contentKey, bytes(jwe.iv, 12), Buffer.concat([bytes(jwe.ciphertext), bytes(jwe.tag, 16)]), associated)) } catch (e) { throw damaged(e) } finally { contentKey.fill(0) }
  return validate(payload, recipients.map(r => r.header))
}

const SHORT_NAME_LENGTH = 32 + '.shortened.uvf'.length
const PUBLIC_KEY_ALGORITHM = /^(RSA|ECDH|HPKE)/
function validate(payload: Json, recipients: Json[]): UvfMetadata {
  if (payload.fileFormat !== 'AES-256-GCM-32k' || payload.nameFormat !== 'AES-SIV-512-B64URL' || payload.kdf !== 'HKDF-SHA512') {
    throw new BackendError('unsupported', 'The encryption of this vault is not supported.')
  }
  const details = object(payload.recipientDetails)
  const ids = new Set(recipients.map(r => r.kid))
  if (ids.size !== recipients.length || Object.keys(details).length !== ids.size) throw damaged()
  for (const { kid, alg } of recipients) {
    if (typeof kid !== 'string' || typeof alg !== 'string' || !Object.hasOwn(details, kid)) throw damaged()
    const { alg: committed, jwk } = object(details[kid])
    if (committed !== alg || isObject(jwk) !== PUBLIC_KEY_ALGORITHM.test(alg) || (isObject(jwk) && jwk.alg !== undefined && jwk.alg !== alg)) throw damaged()
  }
  const salt = bytes(payload.kdfSalt, 32)
  const seeds = new Map(Object.entries(object(payload.seeds)).map(([id, seed]) => [id, bytes(seed, 32)] as const))
  for (const [id, seed] of seeds) if (kdf(seed, salt, 32, 'seedDigest').subarray(0, 4).toString('base64url') !== id) throw damaged()
  const { initialSeed, latestSeed } = payload
  if (typeof initialSeed !== 'string' || typeof latestSeed !== 'string' || !seeds.has(initialSeed) || !seeds.has(latestSeed)) throw damaged()
  const { nameShorteningThreshold: threshold = -1 } = payload
  if (threshold !== -1 && (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < SHORT_NAME_LENGTH)) throw damaged()
  return { seeds, initialSeed, latestSeed, salt, ...(threshold !== -1 && { threshold }) }
}

const MAGIC = Buffer.from([0x75, 0x76, 0x66, SPEC_VERSION])
const HEADER_KEY = { file: 'fileHeader', directory: 'dirHeader', symlink: 'symlinkHeader' }
const seedOf = (header: Buffer) => header.subarray(4, 8).toString('base64url')

/** `AES-256-GCM-32k`. New headers use `seed`. */
export function uvfCipher(metadata: UvfMetadata, seed = metadata.latestSeed): ContentCipher {
  const headerSize = 68
  const headerKey = (id: string, type: NodeType) => {
    const secret = metadata.seeds.get(id)
    if (!secret) throw vaultFailure('The key of the encrypted file is unknown.')
    return kdf(secret, metadata.salt, 32, HEADER_KEY[type])
  }
  const associated = (index: number, nonce: Buffer) => { const b = Buffer.alloc(4 + GCM_NONCE); b.writeUInt32BE(index); nonce.copy(b, 4); return b }
  return {
    headerSize, chunkSize: 32768 - GCM_OVERHEAD, overhead: GCM_OVERHEAD, terminated: true, copyable: false,
    createHeader(type) {
      const general = Buffer.concat([MAGIC, Buffer.from(seed, 'base64url')])
      const file = { nonce: randomBytes(GCM_NONCE), key: randomBytes(32) }
      const key = headerKey(seed, type)
      try { return { header: Buffer.concat([general, gcmSeal(key, file.key, general, file.nonce)]), file } } finally { key.fill(0) }
    },
    openHeader(header, type) {
      if (header.length !== headerSize) throw truncated()
      if (!equal(header.subarray(0, 4), MAGIC)) throw vaultFailure('The encrypted file has an unknown format.')
      const sealed = header.subarray(8)
      const key = headerKey(seedOf(header), type)
      try { return { nonce: Buffer.from(sealed.subarray(0, GCM_NONCE)), key: gcmOpen(key, sealed, header.subarray(0, 8)) } } finally { key.fill(0) }
    },
    sealChunk: (file, index, clear) => gcmSeal(file.key, clear, associated(index, file.nonce)),
    openChunk: (file, index, chunk) => gcmOpen(file.key, chunk, associated(index, file.nonce)),
  }
}

/** `AES-SIV-512-B64URL`. */
export function uvfLayout(vault: string, metadata: UvfMetadata): Layout {
  const content = uvfCipher(metadata)
  const keys = new Map([...metadata.seeds].map(([id, seed]) => [id, { siv: kdf(seed, metadata.salt, 64, 'siv'), hmac: kdf(seed, metadata.salt, 64, 'hmac') }]))
  const folder = (id: Buffer, seed: string): Folder => {
    const hash = base32Encode(hmac('sha256', keys.get(seed)!.hmac, id).subarray(0, 20))
    return { id, seed, path: `${joinPath(vault, 'd')}/${hash.slice(0, 2)}/${hash.slice(2)}` }
  }
  const { threshold } = metadata
  const shorten = (name: string) => base32Encode(createHash('sha256').update(name).digest().subarray(0, 20))
  // The seed of a folder never changes, so its metadata is always written with that seed.
  const sealFolder = (f: Folder) => sealAll(uvfCipher(metadata, f.seed), 'directory', f.id)
  return {
    root: folder(kdf(metadata.seeds.get(metadata.initialSeed)!, metadata.salt, 32, 'rootDirId'), metadata.initialSeed),
    structure: [joinPath(vault, 'd')],
    content,
    strict: true,
    slot(parent, name, type) {
      const full = sivEncrypt(keys.get(parent.seed!)!.siv, nameBytes(name), parent.id).toString('base64url') + '.uvf'
      const short = threshold !== undefined && full.length > threshold ? shorten(full) : undefined
      const path = joinPath(parent.path, short === undefined ? full : short + '.shortened.uvf')
      const long = short !== undefined && { long: { path: joinPath(parent.path, short + '.original.uvf'), name: full, beside: true } }
      return type === 'file' ? { path, ...long } : { path: joinPath(path, type === 'directory' ? 'dir.uvf' : 'symlink.uvf'), container: path, ...long }
    },
    parse(parent, item) {
      if (!item.name.endsWith('.uvf') || item.name === 'dir.uvf') return undefined
      const container = item.type !== 'file' && { container: joinPath(parent.path, item.name) }
      if (threshold !== undefined) {
        if (/^[A-Z2-7]{32}\.original.*\.uvf$/.test(item.name)) return undefined
        const short = /^([A-Z2-7]{32})\.shortened\.uvf$/.exec(item.name)?.[1]
        if (short) return { long: { path: joinPath(parent.path, short + '.original.uvf'), matches: name => shorten(name) === short }, ...container }
      }
      return { name: item.name, ...container }
    },
    decode(parent, name) {
      const sealed = base64UrlDecode(name.replace(/\.uvf$/, ''), false)
      let clear: Buffer
      try { clear = sivDecrypt(keys.get(parent.seed!)!.siv, sealed ?? Buffer.alloc(0), parent.id) } catch (cause) { throw vaultFailure('An encrypted file name is damaged or has been tampered with.', { cause }) }
      return { name: clearName(clear) }
    },
    newFolder: () => folder(randomBytes(32), metadata.latestSeed),
    sealFolder,
    openFolder(data) {
      const id = openAll(content, 'directory', data)
      if (id.length !== 32) throw vaultFailure('The id of an encrypted folder is damaged.')
      return folder(id, seedOf(data))
    },
    backup: f => ({ path: joinPath(f.path, 'dir.uvf'), data: sealFolder(f) }),
    destroy() { for (const k of [...metadata.seeds.values(), ...[...keys.values()].flatMap(k => [k.siv, k.hmac])]) k.fill(0) },
  }
}
