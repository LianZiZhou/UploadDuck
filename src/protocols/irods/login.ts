import { createHash } from 'node:crypto'
import type { SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { Login } from './auth.ts'
import { loginNative, obtainToken } from './auth.ts'
import type { Config, Policy } from './config.ts'
import type { Target } from './connection.ts'
import { IrodsConnection } from './connection.ts'
import { textOf } from './packing.ts'

/**
 * PAM tokens of this process. They spare the user another PAM dialog for every session of the connection pool; the
 * server limits their lifetime. The key contains the password, so a different password never finds a token.
 */
const tokens = new Map<string, string>()

/** Users who agreed to go on without encryption, by server. One answer serves all connections of a transfer. */
const consents = new Map<string, Promise<boolean>>()

export interface Entrance { context: SessionContext; host: string; port: number; config: Config }

export interface Admission {
  connection: IrodsConnection
  /** Opens another connection for the same user without asking. */
  another(signal?: AbortSignal): Promise<IrodsConnection>
}

/** The native scheme does not send the password, but what it sends allows others to try passwords, and files are readable. */
async function requireConsent({ context, host, port }: Entrance): Promise<void> {
  if (!context.options.getBoolean('connection.unsecure.warning', true)) return
  const key = `${host}:${port}`
  let consent = consents.get(key)
  if (!consent) {
    consents.set(key, consent = context.login.confirm('Unsecured iRODS connection',
      `The connection to ${host} is not encrypted. Others on the network can read the transferred files and try to guess your password.`,
      { ok: 'Continue Unencrypted', cancel: 'Disconnect', suppressKey: `connection.unsecure.${host}` }))
  }
  const agreed = await consent.catch(e => { consents.delete(key); throw e })
  if (agreed) return
  consents.delete(key)
  throw new BackendError('login-canceled')
}

/** Opens a connection and authenticates. */
export async function enter(entrance: Entrance, login: Login): Promise<Admission> {
  const { context, host, port, config } = entrance
  const { scheme } = login
  const target: Target = { host, port, user: login.user, userZone: login.zone }
  // PAM sends the password itself, so encryption is the default there.
  const policy: Policy = config.policy === 'automatic' && scheme !== 'native' ? 'CS_NEG_REQUIRE' : config.policy
  const open = (signal = login.signal) => IrodsConnection.open(context, target, config, policy, signal)
  const native = async (password: string, signal = login.signal): Promise<IrodsConnection> => {
    const connection = await open(signal)
    try {
      // The anonymous user has no password that could be found out.
      if (!connection.secure && password) await requireConsent(entrance)
      await loginNative(connection, { ...login, signal }, password)
      return connection
    } catch (e) {
      connection.destroy()
      throw e
    }
  }
  const admit = (connection: IrodsConnection, password: string): Admission => ({ connection, another: signal => native(password, signal) })

  if (scheme === 'native') return admit(await native(login.password), login.password)

  const key = createHash('sha256').update(JSON.stringify([host, port, login.zone, login.user, scheme, login.password])).digest('hex')
  const known = tokens.get(key)
  if (known) {
    try {
      return admit(await native(known), known)
    } catch (e) {
      if (!(e instanceof BackendError) || e.code !== 'login-failure') throw e
      tokens.delete(key)
    }
  }
  const connection = await open()
  let token: string
  try {
    token = await obtainToken(connection, login)
    if (connection.atLeast(4, 3, 0)) {
      await loginNative(connection, login, token)
      tokens.set(key, token)
      return admit(connection, token)
    }
  } catch (e) {
    connection.destroy()
    throw e
  }
  // Older servers accept only one authentication per connection.
  await connection.close()
  const next = await native(token)
  tokens.set(key, token)
  return admit(next, token)
}

/** The zone of the server. */
export async function zoneOf(connection: IrodsConnection, signal?: AbortSignal): Promise<string> {
  return textOf((await connection.call('GET_MISC_SVR_INFO', '', { signal })).body, 'rodsZone')
}

/** Asks the server for its zone, which it tells before authentication. */
export async function discoverZone({ context, host, port, config }: Entrance, user: string, signal?: AbortSignal): Promise<string> {
  const connection = await IrodsConnection.open(context, { host, port, user, userZone: '' }, config, config.policy, signal)
  try {
    const zone = await zoneOf(connection, signal)
    if (zone) return zone
  } finally {
    await connection.close()
  }
  throw new BackendError('invalid-argument', 'The server does not tell its zone. Enter it in the settings of the bookmark.')
}
