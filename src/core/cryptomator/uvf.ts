import { hkdfSync, pbkdf2, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { ContentCipher, NodeType } from './content.ts'
import { GCM_NONCE, GCM_OVERHEAD, gcmOpen, gcmSeal, openAll, sealAll, truncated } from './content.ts'
import { BackendError } from '../errors.ts'
import { joinPath } from '../util/paths.ts'
import { clearName, nameBytes } from './layout.ts'
import type { Folder, Layout } from './layout.ts'
import { wrongPassphrase } from './masterkey.ts'
import { base32Encode, base64UrlDecode, equal, gcmDecrypt, hmac, sivDecrypt, sivEncrypt, unwrapKey, vaultFailure } from './primitives.ts'

// Unified Vault Format, specification version 1: https://github.com/encryption-alliance/unified-vault-format

const SPEC_VERSION = 1
/** Bounds the work an untrusted file can cause. */
const MAX_ITERATIONS = 10_000_000
const derive = promisify(pbkdf2)

export interface UvfMetadata { seeds: Map<string, Buffer>; initialSeed: string; latestSeed: string; salt: Buffer }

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
export async function openMetadata(data: Uint8Array, passphrase: string): Promise<UvfMetadata> {
  const jwe = parse(data)
  if (typeof jwe.protected !== 'string' || !Array.isArray(jwe.recipients) || !jwe.recipients.length) throw damaged()
  const header = parse(bytes(jwe.protected))
  if (header['uvf.spec.version'] !== SPEC_VERSION) throw new BackendError('unsupported', 'This version of the Unified Vault Format is not supported.')
  if (header.enc !== 'A256GCM' || header.cty !== 'json' || 'zip' in header || !Array.isArray(header.crit) || header.crit.length !== 1 || header.crit[0] !== 'uvf.spec.version') throw damaged()
  const recipients = jwe.recipients.map(r => ({ header: object(object(r).header), key: (r as Json).encrypted_key }))
  const candidates = recipients.filter(r => r.header.alg === 'PBES2-HS512+A256KW')
  if (!candidates.length) throw new BackendError('unsupported', 'This vault cannot be unlocked with a passphrase.')
  let contentKey: Buffer | undefined
  for (const { header: { alg, p2s, p2c }, key } of candidates) {
    if (typeof p2c !== 'number' || !Number.isInteger(p2c) || p2c < 1 || p2c > MAX_ITERATIONS) throw damaged()
    const salt = Buffer.concat([Buffer.from(`${String(alg)}\0`), bytes(p2s)])
    const kek = await derive(Buffer.from(passphrase.normalize('NFC'), 'utf8'), salt, p2c, 32, 'sha512')
    try { contentKey = unwrapKey(kek, bytes(key)); break } catch { /* another recipient may match */ }
  }
  if (!contentKey) throw wrongPassphrase()
  let payload: Json
  const associated = Buffer.from(jwe.protected + (typeof jwe.aad === 'string' ? '.' + jwe.aad : ''), 'ascii')
  try { payload = parse(gcmDecrypt(contentKey, bytes(jwe.iv, 12), Buffer.concat([bytes(jwe.ciphertext), bytes(jwe.tag, 16)]), associated)) } catch (e) { throw damaged(e) }
  return validate(payload, recipients.map(r => r.header))
}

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
  return { seeds, initialSeed, latestSeed, salt }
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
      return { header: Buffer.concat([general, gcmSeal(headerKey(seed, type), file.key, general, file.nonce)]), file }
    },
    openHeader(header, type) {
      if (header.length !== headerSize) throw truncated()
      if (!equal(header.subarray(0, 4), MAGIC)) throw vaultFailure('The encrypted file has an unknown format.')
      const sealed = header.subarray(8)
      return { nonce: Buffer.from(sealed.subarray(0, GCM_NONCE)), key: gcmOpen(headerKey(seedOf(header), type), sealed, header.subarray(0, 8)) }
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
  // The seed of a folder never changes, so its metadata is always written with that seed.
  const sealFolder = (f: Folder) => sealAll(uvfCipher(metadata, f.seed), 'directory', f.id)
  return {
    root: folder(kdf(metadata.seeds.get(metadata.initialSeed)!, metadata.salt, 32, 'rootDirId'), metadata.initialSeed),
    structure: [joinPath(vault, 'd')],
    content,
    strict: true,
    slot(parent, name, type) {
      const path = joinPath(parent.path, sivEncrypt(keys.get(parent.seed!)!.siv, nameBytes(name), parent.id).toString('base64url') + '.uvf')
      return type === 'file' ? { path } : { path: joinPath(path, type === 'directory' ? 'dir.uvf' : 'symlink.uvf'), container: path }
    },
    parse(parent, item) {
      if (!item.name.endsWith('.uvf') || item.name === 'dir.uvf') return undefined
      return item.type === 'file' ? { name: item.name } : { name: item.name, container: joinPath(parent.path, item.name) }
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
  }
}
