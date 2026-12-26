import { randomUUID } from 'node:crypto'
import { BackendError } from '../errors.ts'
import { equal, hmac, vaultFailure } from './primitives.ts'
import type { MasterKeys } from './primitives.ts'

export type CipherCombo = 'SIV_CTRMAC' | 'SIV_GCM'
export interface VaultConfig { cipherCombo: CipherCombo; shorteningThreshold: number }

const ALGORITHMS = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' } as const
const KEY_FILE = 'masterkeyfile:'
export const DEFAULT_THRESHOLD = 220

/** Splits `vault.cryptomator`, a JWT. Nothing in it can be trusted before `verify` has returned. */
export function parseConfig(data: Uint8Array): { masterkeyFile: string; verify(keys: MasterKeys): VaultConfig } {
  const damaged = (cause?: unknown) => vaultFailure('The vault configuration is damaged.', cause === undefined ? {} : { cause })
  const parts = Buffer.from(data).toString('utf8').trim().split('.')
  if (parts.length !== 3) throw damaged()
  const json = (part: string) => {
    let value: unknown
    try { value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) } catch (cause) { throw damaged(cause) }
    if (typeof value !== 'object' || value === null) throw damaged()
    return value as Record<string, unknown>
  }
  const header = json(parts[0]!)
  const kid = String(header.kid ?? '')
  if (/^hub\+/i.test(kid)) throw new BackendError('unsupported', 'This vault is managed by Cryptomator Hub and cannot be unlocked with a passphrase.')
  if (!kid.startsWith(KEY_FILE)) throw new BackendError('unsupported', 'The key of this vault is stored in an unsupported place.')
  let masterkeyFile: string
  try { masterkeyFile = decodeURIComponent(kid.slice(KEY_FILE.length)) } catch (cause) { throw damaged(cause) }
  // The header is not authenticated yet, so it must not lead to files outside the vault folder.
  if (!masterkeyFile || masterkeyFile === '.' || masterkeyFile === '..' || /[/\\\0]/.test(masterkeyFile)) throw damaged()
  return {
    masterkeyFile,
    verify(keys) {
      const algorithm = Object.hasOwn(ALGORITHMS, String(header.alg)) ? ALGORITHMS[header.alg as keyof typeof ALGORITHMS] : undefined
      if (!algorithm) throw new BackendError('unsupported', 'The vault configuration is signed with an unsupported algorithm.')
      const signature = sign(algorithm, keys, `${parts[0]}.${parts[1]}`)
      if (!equal(signature, Buffer.from(parts[2]!, 'base64url'))) throw vaultFailure('The vault configuration has been tampered with.')
      const { format, cipherCombo, shorteningThreshold = DEFAULT_THRESHOLD } = json(parts[1]!)
      if (format !== 8) throw new BackendError('unsupported', `Vault format ${String(format)} is not supported.`)
      if (cipherCombo !== 'SIV_CTRMAC' && cipherCombo !== 'SIV_GCM') throw new BackendError('unsupported', `The cipher combination ${String(cipherCombo)} is not supported.`)
      if (typeof shorteningThreshold !== 'number' || !Number.isInteger(shorteningThreshold) || shorteningThreshold < 1) throw damaged()
      return { cipherCombo, shorteningThreshold }
    },
  }
}

export function sealConfig(config: VaultConfig, keys: MasterKeys, masterkeyFile: string): Buffer {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const content = encode({ kid: KEY_FILE + masterkeyFile, typ: 'JWT', alg: 'HS256' }) + '.' + encode({ format: 8, shorteningThreshold: config.shorteningThreshold, jti: randomUUID(), cipherCombo: config.cipherCombo })
  return Buffer.from(content + '.' + sign('sha256', keys, content).toString('base64url'))
}
function sign(algorithm: 'sha256' | 'sha384' | 'sha512', keys: MasterKeys, content: string): Buffer {
  const key = Buffer.concat([keys.encryption, keys.mac])
  try { return hmac(algorithm, key, Buffer.from(content)) } finally { key.fill(0) }
}
