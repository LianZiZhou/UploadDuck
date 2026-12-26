import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { Cipher, Dialect, Signing } from './security.ts'

const DIALECTS: Record<string, number> = { '2.0.2': Dialect.V202, '2.1': Dialect.V210, '3.0': Dialect.V300, '3.0.2': Dialect.V302, '3.1.1': Dialect.V311 }
const CIPHERS: Record<string, number> = { 'aes-128-gcm': Cipher.AES128_GCM, 'aes-128-ccm': Cipher.AES128_CCM, 'aes-256-gcm': Cipher.AES256_GCM, 'aes-256-ccm': Cipher.AES256_CCM }
const SIGNING: Record<string, number> = { 'aes-gmac': Signing.AES_GMAC, 'aes-cmac': Signing.AES_CMAC, 'hmac-sha256': Signing.HMAC_SHA256 }

/** Hidden options of the protocol. */
export interface Settings {
  dialects: number[]
  /** In order of preference; none turns encryption off for good. */
  ciphers: number[]
  signing: number[]
  /** Encrypt everything when the server is able to; otherwise only what the server demands. */
  encrypt: boolean
  /** Sign everything that is not encrypted; otherwise only when the server demands it. */
  sign: boolean
  /** Domain of user names without one. */
  domain: string
  /** Follow DFS referrals to other servers. */
  dfs: boolean
  /** Store characters that Windows forbids in names as private Unicode characters, as macOS and Linux do. */
  mapNames: boolean
  /** Milliseconds. */
  timeout: number
}

export function readSettings({ options }: SessionContext): Settings {
  const list = (key: string, known: Record<string, number>): number[] => options.getList(key, Object.keys(known)).map(name => {
    const id = known[name.toLowerCase()]
    if (id === undefined) throw new BackendError('invalid-argument', `Unknown value ${name} of option ${key}`)
    return id
  })
  return {
    dialects: list('smb.dialects', DIALECTS).sort((a, b) => a - b),
    ciphers: list('smb.encrypt.ciphers', CIPHERS),
    signing: list('smb.sign.algorithms', SIGNING),
    encrypt: options.getBoolean('smb.encrypt', true),
    sign: options.getBoolean('smb.sign', true),
    domain: options.getString('smb.domain.default', 'WORKGROUP'),
    dfs: options.getBoolean('smb.dfs.enable', true),
    mapNames: options.getBoolean('smb.names.map', true),
    timeout: options.getNumber('connection.timeout.seconds', 30) * 1000,
  }
}
