import { randomBytes } from 'node:crypto'
import { BackendError } from '../errors.ts'
import { equal, hmac, passphraseBytes, scrypt, unwrapKey, vaultFailure, wrapKey } from './primitives.ts'
import type { MasterKeys } from './primitives.ts'

const COST = 32768
const BLOCK_SIZE = 8
/** scrypt needs 128 * cost * blockSize bytes; the parameters come from an untrusted file. */
const MAX_MEMORY = 1024 * 1024 * 1024

/** `status` tells callers that asking for the passphrase again makes sense. */
export function wrongPassphrase(path?: string): BackendError {
  return vaultFailure('The passphrase is not correct.', { status: 'passphrase', ...(path !== undefined && { path }) })
}

async function deriveKey(passphrase: string, salt: Uint8Array, cost: number, blockSize: number): Promise<Buffer> {
  const password = passphraseBytes(passphrase)
  try { return await scrypt(password, salt, cost, blockSize) } finally { password.fill(0) }
}

function versionMac(keys: MasterKeys, version: number): Buffer {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(version)
  return hmac('sha256', keys.mac, data)
}

/** Reads `masterkey.cryptomator`. The version is authenticated by the file's MAC. */
export async function openMasterkey(data: Uint8Array, passphrase: string): Promise<{ keys: MasterKeys; version: number }> {
  let file: Record<string, unknown>
  try { file = JSON.parse(Buffer.from(data).toString('utf8')) as Record<string, unknown> } catch (cause) { throw vaultFailure('The masterkey file is damaged.', { cause }) }
  const { version, scryptCostParam: cost, scryptBlockSize: blockSize } = file ?? {}
  const bytes = (name: string) => Buffer.from(String(file[name] ?? ''), 'base64')
  const integer = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= max
  if (!integer(version, 0xffffffff) || !integer(cost, 2 ** 30) || !integer(blockSize, 1024) || cost < 2 || (cost & (cost - 1)) !== 0 || 128 * cost * blockSize > MAX_MEMORY) {
    throw vaultFailure('The masterkey file is damaged.')
  }
  const kek = await deriveKey(passphrase, bytes('scryptSalt'), cost, blockSize)
  let keys: MasterKeys
  try { keys = { encryption: unwrapKey(kek, bytes('primaryMasterKey')), mac: unwrapKey(kek, bytes('hmacMasterKey')) } } catch { throw wrongPassphrase() } finally { kek.fill(0) }
  if (keys.encryption.length !== 32 || keys.mac.length !== 32) throw vaultFailure('The masterkey file is damaged.')
  if (!equal(versionMac(keys, version), bytes('versionMac'))) throw vaultFailure('The version of the masterkey file has been tampered with.')
  return { keys, version }
}

export function newMasterKeys(): MasterKeys { return { encryption: randomBytes(32), mac: randomBytes(32) } }

export async function sealMasterkey(keys: MasterKeys, passphrase: string, version: number): Promise<Buffer> {
  const salt = randomBytes(8)
  const kek = await deriveKey(passphrase, salt, COST, BLOCK_SIZE)
  const [primaryMasterKey, hmacMasterKey] = [keys.encryption, keys.mac].map(key => wrapKey(kek, key).toString('base64'))
  kek.fill(0)
  return Buffer.from(JSON.stringify({
    version,
    scryptSalt: salt.toString('base64'),
    scryptCostParam: COST,
    scryptBlockSize: BLOCK_SIZE,
    primaryMasterKey,
    hmacMasterKey,
    versionMac: versionMac(keys, version).toString('base64'),
  }, undefined, 2))
}
