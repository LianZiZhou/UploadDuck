import type { Checksum, ChecksumAlgorithm } from '../../core/contracts/index.ts'

/** Notation in the catalog: base64 behind a prefix, except for MD5 (no prefix) and Adler-32, which are hexadecimal. */
const PREFIXES: Partial<Record<ChecksumAlgorithm, string>> = { sha256: 'sha2:', sha512: 'sha512:', sha1: 'sha1:' }

export function parseChecksum(value: string): Checksum | undefined {
  for (const [algorithm, prefix] of Object.entries(PREFIXES)) {
    if (value.startsWith(prefix)) return { algorithm: algorithm as ChecksumAlgorithm, hash: Buffer.from(value.slice(prefix.length), 'base64').toString('hex') }
  }
  const adler = /^adler32:([0-9a-f]+)$/i.exec(value)?.[1]
  if (adler) return { algorithm: 'adler32', hash: adler.toLowerCase().padStart(8, '0') }
  return /^[0-9a-f]{32}$/i.test(value) ? { algorithm: 'md5', hash: value.toLowerCase() } : undefined
}

/** Undefined for algorithms that iRODS does not know. */
export function formatChecksum({ algorithm, hash }: Checksum): string | undefined {
  if (algorithm === 'md5') return hash.toLowerCase()
  if (algorithm === 'adler32') return `adler32:${hash.toLowerCase()}`
  const prefix = PREFIXES[algorithm]
  return prefix && prefix + Buffer.from(hash, 'hex').toString('base64')
}
