import type { Host, OptionReader, ProtocolDescriptor } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'

export type Scheme = 'native' | 'pam_password' | 'pam_interactive'
/**
 * `automatic` is our default for native logins: TLS only when the server demands it. With CS_NEG_DONT_CARE on both sides
 * iRODS settles on TLS, which fails with the many servers that were never given a certificate.
 */
export type Policy = 'CS_NEG_REQUIRE' | 'CS_NEG_DONT_CARE' | 'CS_NEG_REFUSE' | 'automatic'

export interface Config {
  /** Zone of the server; undefined when neither profile nor user name tell it. */
  zone?: string
  /** Root of the resource hierarchy for new files. */
  resource?: string
  policy: Policy
  encryption: { algorithm: string; keySize: number; saltSize: number; hashRounds: number }
  deletePermanently: boolean
  parallel: { threshold: number; connections: number }
  bufferSize: number
  /** Requested validity of PAM tokens in hours; undefined leaves it to the server. */
  tokenHours?: number
  /** Milliseconds. */
  timeout: number
}

export interface Account { name: string; zone?: string; scheme: Scheme }

const SCHEMES: Record<string, Scheme> = {
  native: 'native', standard: 'native', pam: 'pam_password', pam_password: 'pam_password', pam_interactive: 'pam_interactive',
}

function parseRegion(region = ''): { zone: string | undefined; resource: string | undefined } {
  const [zone, resource] = region.split(':').map(part => part.trim())
  return { zone, resource }
}

export function readConfig(host: Host, descriptor: ProtocolDescriptor, options: OptionReader): Config {
  // `zone:resource` is the older notation; the property wins.
  const profile = parseRegion(descriptor.region)
  const { zone, resource: ownResource } = host.region?.trim() ? parseRegion(host.region) : profile
  const resource = options.get('Destination Resource') || ownResource || (zone === profile.zone ? profile.resource : undefined)
  const policy = options.get('Client Server Negotiation')?.trim().toUpperCase()
  if (policy && policy !== 'CS_NEG_REQUIRE' && policy !== 'CS_NEG_DONT_CARE' && policy !== 'CS_NEG_REFUSE') {
    throw new BackendError('invalid-argument', `Unknown Client Server Negotiation value ${policy}`)
  }
  const between = (key: string, fallback: number, min: number, max: number) => Math.min(max, Math.max(min, Math.trunc(options.getNumber(key, fallback))))
  const tokenHours = options.getNumber('PAM Time To Live', 0)
  return {
    ...(zone && { zone }), ...(resource && { resource }),
    policy: (policy || 'automatic') as Policy,
    encryption: {
      algorithm: options.getString('Encryption Algorithm', 'AES-256-CBC'),
      keySize: between('Encryption Key Size', 32, 1, 1024),
      saltSize: between('Encryption Salt Size', 8, 1, 1024),
      hashRounds: between('Encryption Hash Rounds', 16, 1, 1_000_000),
    },
    deletePermanently: options.getBoolean('Delete Objects Permanently', false),
    parallel: {
      threshold: between('Parallel Transfer Threshold', 32 * 1024 * 1024, 1, 2 ** 31 - 1),
      connections: between('Parallel Transfer Connections', 3, 2, 10),
    },
    bufferSize: between('Parallel Transfer Buffer Size', 4 * 1024 * 1024, 1, 128 * 1024 * 1024),
    ...(tokenHours > 0 && { tokenHours: Math.trunc(tokenHours) }),
    timeout: Math.max(1, options.getNumber('connection.timeout.seconds', 30)) * 1000,
  }
}

/** User names are `user` or `user#zone`; a prefix such as `PAM:user` selects the scheme without a profile. */
export function parseAccount(username: string, authorization: string | undefined): Account {
  const prefix = /^([a-z_]+):(.+)$/i.exec(username)
  const wanted = (prefix?.[1] ?? (authorization || 'native')).toLowerCase()
  const scheme = SCHEMES[wanted]
  if (!scheme) throw new BackendError('unsupported', `iRODS authentication scheme ${wanted} is not supported`)
  const [name = '', zone] = (prefix?.[2] ?? username).trim().split('#')
  return { name, scheme, ...(zone && { zone }) }
}
