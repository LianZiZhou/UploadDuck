import { randomBytes } from 'node:crypto'
import { aesCtr, equal, gcmDecrypt, gcmEncrypt, hmac, vaultFailure } from './primitives.ts'
import type { MasterKeys } from './primitives.ts'

/** What an encrypted object is. UVF uses a different key for each kind. */
export type NodeType = 'file' | 'directory' | 'symlink'
/** Contents of a decrypted file header. */
export interface FileKey { nonce: Buffer; key: Buffer }

/** Encryption of file contents: a header with the file key, followed by separately authenticated chunks. */
export interface ContentCipher {
  readonly headerSize: number
  /** Clear-text bytes per chunk. */
  readonly chunkSize: number
  /** Bytes that encryption adds to every chunk. */
  readonly overhead: number
  /** Files end with a chunk shorter than `chunkSize`, so that truncation is noticed. */
  readonly terminated: boolean
  /** Server-side copies may share the file key. */
  readonly copyable: boolean
  createHeader(type: NodeType): { header: Buffer; file: FileKey }
  /** Throws `vault-failure` when the header is not authentic. */
  openHeader(header: Buffer, type: NodeType): FileKey
  sealChunk(file: FileKey, index: number, clear: Buffer): Buffer
  /** Throws `vault-failure` when the chunk is not authentic or not at its position. */
  openChunk(file: FileKey, index: number, sealed: Buffer): Buffer
}

/** Size of the encrypted file for `size` bytes of clear text. */
export function sealedSize(cipher: ContentCipher, size: number): number {
  const full = Math.floor(size / cipher.chunkSize)
  const rest = size % cipher.chunkSize
  return cipher.headerSize + full * (cipher.chunkSize + cipher.overhead) + (rest || cipher.terminated ? rest + cipher.overhead : 0)
}
/** Clear-text size of an encrypted file, or undefined when no complete file has this size. */
export function clearSize(cipher: ContentCipher, size: number | undefined): number | undefined {
  if (size === undefined || size < cipher.headerSize) return undefined
  const body = size - cipher.headerSize
  const sealedChunk = cipher.chunkSize + cipher.overhead
  const rest = body % sealedChunk
  if (rest ? rest < cipher.overhead : cipher.terminated) return undefined
  return Math.floor(body / sealedChunk) * cipher.chunkSize + Math.max(0, rest - cipher.overhead)
}

/** Encrypts a small file. `minChunks` 1 stores an empty content as one empty chunk. */
export function sealAll(cipher: ContentCipher, type: NodeType, clear: Buffer, minChunks = cipher.terminated ? 1 : 0): Buffer {
  const { header, file } = cipher.createHeader(type)
  const out = [header]
  const chunks = Math.max(minChunks, Math.ceil(clear.length / cipher.chunkSize) + (cipher.terminated && clear.length && clear.length % cipher.chunkSize === 0 ? 1 : 0))
  for (let i = 0; i < chunks; i++) out.push(cipher.sealChunk(file, i, clear.subarray(i * cipher.chunkSize, (i + 1) * cipher.chunkSize)))
  file.key.fill(0)
  return Buffer.concat(out)
}
/** Decrypts a small file. */
export function openAll(cipher: ContentCipher, type: NodeType, sealed: Buffer): Buffer {
  if (clearSize(cipher, sealed.length) === undefined) throw truncated()
  const file = cipher.openHeader(sealed.subarray(0, cipher.headerSize), type)
  const out: Buffer[] = []
  const step = cipher.chunkSize + cipher.overhead
  for (let i = 0, at = cipher.headerSize; at < sealed.length; i++, at += step) out.push(cipher.openChunk(file, i, sealed.subarray(at, at + step)))
  file.key.fill(0)
  return Buffer.concat(out)
}

export function truncated(path?: string) { return vaultFailure('The encrypted file is incomplete.', path === undefined ? {} : { path }) }
function tampered(cause?: unknown) { return vaultFailure('The encrypted file is damaged or has been tampered with.', cause === undefined ? {} : { cause }) }

export function bigEndian64(n: number): Buffer {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(BigInt(n))
  return b
}
/** Formerly the file size; filled with ones since vault format 5. */
const RESERVED = Buffer.alloc(8, 0xff)

/** `SIV_CTRMAC`: AES-CTR with HMAC-SHA256. The only choice before vault format 8. */
export function ctrMacCipher(keys: MasterKeys): ContentCipher {
  const nonceSize = 16, macSize = 32, headerSize = 88
  return {
    headerSize, chunkSize: 32768, overhead: nonceSize + macSize, terminated: false, copyable: true,
    createHeader() {
      const file = { nonce: randomBytes(nonceSize), key: randomBytes(32) }
      const sealed = Buffer.concat([file.nonce, aesCtr(keys.encryption, file.nonce, Buffer.concat([RESERVED, file.key]))])
      return { header: Buffer.concat([sealed, hmac('sha256', keys.mac, sealed)]), file }
    },
    openHeader(header) {
      const sealed = header.subarray(0, headerSize - macSize)
      if (header.length !== headerSize || !equal(hmac('sha256', keys.mac, sealed), header.subarray(headerSize - macSize))) throw tampered()
      const nonce = Buffer.from(header.subarray(0, nonceSize))
      return { nonce, key: aesCtr(keys.encryption, nonce, sealed.subarray(nonceSize)).subarray(RESERVED.length) }
    },
    sealChunk(file, index, clear) {
      const nonce = randomBytes(nonceSize)
      const sealed = aesCtr(file.key, nonce, clear)
      return Buffer.concat([nonce, sealed, hmac('sha256', keys.mac, file.nonce, bigEndian64(index), nonce, sealed)])
    },
    openChunk(file, index, chunk) {
      if (chunk.length < nonceSize + macSize) throw truncated()
      const end = chunk.length - macSize
      if (!equal(hmac('sha256', keys.mac, file.nonce, bigEndian64(index), chunk.subarray(0, end)), chunk.subarray(end))) throw tampered()
      return aesCtr(file.key, chunk.subarray(0, nonceSize), chunk.subarray(nonceSize, end))
    },
  }
}

export const GCM_NONCE = 12
export const GCM_OVERHEAD = GCM_NONCE + 16
/** Nonce, ciphertext and tag. */
export function gcmSeal(key: Buffer, clear: Buffer, associated?: Buffer, nonce = randomBytes(GCM_NONCE)): Buffer {
  return Buffer.concat([nonce, gcmEncrypt(key, nonce, clear, associated)])
}
export function gcmOpen(key: Buffer, sealed: Buffer, associated?: Buffer): Buffer {
  if (sealed.length < GCM_OVERHEAD) throw truncated()
  try { return gcmDecrypt(key, sealed.subarray(0, GCM_NONCE), sealed.subarray(GCM_NONCE), associated) } catch (e) { throw tampered(e) }
}

/** `SIV_GCM`: AES-GCM, the default of vault format 8. */
export function gcmCipher(keys: MasterKeys): ContentCipher {
  const headerSize = 68
  return {
    headerSize, chunkSize: 32768, overhead: GCM_OVERHEAD, terminated: false, copyable: true,
    createHeader() {
      const file = { nonce: randomBytes(GCM_NONCE), key: randomBytes(32) }
      return { header: gcmSeal(keys.encryption, Buffer.concat([RESERVED, file.key]), undefined, file.nonce), file }
    },
    openHeader(header) {
      if (header.length !== headerSize) throw truncated()
      return { nonce: Buffer.from(header.subarray(0, GCM_NONCE)), key: gcmOpen(keys.encryption, header).subarray(RESERVED.length) }
    },
    sealChunk: (file, index, clear) => gcmSeal(file.key, clear, Buffer.concat([bigEndian64(index), file.nonce])),
    openChunk: (file, index, chunk) => gcmOpen(file.key, chunk, Buffer.concat([bigEndian64(index), file.nonce])),
  }
}
