import type { Checksum, ChecksumAlgorithm } from '../../core/contracts/index.ts'
import { createHasher } from '../../core/util/checksum.ts'

/** `ChecksumType` of a data policy. All values travel as base64; CRCs are four bytes in network order. */
export type ChecksumType = 'MD5' | 'CRC_32' | 'CRC_32C' | 'SHA_256' | 'SHA_512'
export interface TypedChecksum { type: ChecksumType; value: string }

const TYPES: Record<ChecksumType, { header: string; algorithm: ChecksumAlgorithm }> = {
  MD5: { header: 'content-md5', algorithm: 'md5' },
  CRC_32: { header: 'content-crc32', algorithm: 'crc32' },
  CRC_32C: { header: 'content-crc32c', algorithm: 'crc32c' },
  SHA_256: { header: 'content-sha256', algorithm: 'sha256' },
  SHA_512: { header: 'content-sha512', algorithm: 'sha512' },
}

export function checksumType(name: string | undefined): ChecksumType | undefined {
  const upper = name?.trim().toUpperCase()
  return upper !== undefined && Object.hasOwn(TYPES, upper) ? upper as ChecksumType : undefined
}

/** Digests in DS3 notation. */
export function hasherOf(type: ChecksumType): { update(data: Uint8Array): void; digest(): string } {
  const hasher = createHasher(TYPES[type].algorithm)
  return { update: data => hasher.update(data), digest: () => Buffer.from(hasher.digest(), 'hex').toString('base64') }
}

export function checksumHeader(checksum: TypedChecksum): Record<string, string> {
  return { [TYPES[checksum.type].header]: checksum.value }
}

type Headers = Record<string, string | string[] | undefined>

/** Checksum of the blob in a `GET` response. */
export function contentChecksum(headers: Headers): TypedChecksum | undefined {
  for (const type of Object.keys(TYPES) as ChecksumType[]) {
    const value = headers[TYPES[type].header]
    if (typeof value === 'string' && value) return { type, value }
  }
  return undefined
}

/** Checksums of all blobs of an object by offset, from a `HEAD` response. */
export function blobChecksums(headers: Headers): { type: ChecksumType; values: Map<number, string> } | undefined {
  const type = checksumType(headers['ds3-blob-checksum-type'] as string | undefined)
  if (!type) return undefined
  const values = new Map<number, string>()
  for (const [name, value] of Object.entries(headers)) {
    const offset = /^ds3-blob-checksum-offset-(\d+)$/.exec(name)?.[1]
    if (offset !== undefined && typeof value === 'string') values.set(Number(offset), value)
  }
  return values.size ? { type, values } : undefined
}

export function toContract(checksum: TypedChecksum): Checksum {
  return { algorithm: TYPES[checksum.type].algorithm, hash: Buffer.from(checksum.value, 'base64').toString('hex') }
}

/** The same checksum in DS3 notation, when it is of the wanted type. */
export function fromContract(checksum: Checksum | undefined, type: ChecksumType): TypedChecksum | undefined {
  return checksum?.algorithm === TYPES[type].algorithm ? { type, value: Buffer.from(checksum.hash, 'hex').toString('base64') } : undefined
}
