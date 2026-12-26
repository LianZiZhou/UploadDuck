import { createHash } from 'node:crypto'
import { hostname, userInfo } from 'node:os'
import type { Credentials, Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { Params, PCloudApi } from './api.ts'
import type { Answer } from './errors.ts'
import type { Id } from './model.ts'
import { REGIONS } from './descriptor.ts'

export interface Account { email?: string; userid?: Id; quota: number; usedquota: number }
/** `token` asks for the code of the second factor. */
interface LoginAnswer extends Answer { auth?: string; token?: string }

const DAY = 86_400
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')

/** Accounts live in one of two regions, which do not know each other's users. Remembered to avoid failed logins. */
const regions = new Map<string, string>()

/** Runs a login at the API server of each region until one of them knows the account. */
async function inRegion<T>(api: PCloudApi, host: Host, account: string, login: () => Promise<T>): Promise<T> {
  const key = `${host.uuid} ${account}`
  const first = regions.get(key) ?? (host.hostname || REGIONS[0]!)
  let failure: BackendError | undefined
  for (const server of REGIONS.includes(first) ? [first, ...REGIONS.filter(r => r !== first)] : [first]) {
    api.hostname = server
    try {
      const result = await login()
      regions.set(key, server)
      return result
    } catch (e) {
      const error = toBackendError(e)
      if (error.code !== 'login-failure' && error.code !== 'expired-token') throw error
      failure ??= error
    }
  }
  throw failure!
}

export const readAccount = (api: PCloudApi, signal?: AbortSignal) => api.call<Account>('userinfo', {}, { signal })

/** Finds the region that accepts an OAuth token. */
export function useAccessToken(api: PCloudApi, host: Host, accessToken: string, signal?: AbortSignal): Promise<Account> {
  api.token = { kind: 'oauth', value: accessToken }
  return inRegion(api, host, '', () => readAccount(api, signal))
}

/** Digest login: the password itself is not sent. The resulting token is revoked by `logout`. */
export async function logIn(api: PCloudApi, host: Host, descriptor: ProtocolDescriptor, context: SessionContext, credentials: Credentials, signal?: AbortSignal): Promise<Account> {
  const { username, password } = credentials
  if (!username || !password) throw new BackendError('login-failure', 'Enter user name and password.')
  api.token = undefined
  const device: Params = {
    getauth: 1, authexpire: 7 * DAY, authinactiveexpire: DAY, device: `${context.userAgent} ${hostname()}`,
    deviceid: createHash('sha256').update(`${hostname()} ${userInfo().username}`).digest('hex').slice(0, 32),
  }
  const form = { signal, form: true, retries: 0 }
  const attempt = async (code?: string): Promise<LoginAnswer> => {
    const { digest } = await api.call<{ digest: string }>('getdigest', {}, { signal, retries: 0 })
    return api.request<LoginAnswer>('userinfo', { ...device, logout: 1, username, digest, passworddigest: sha1(password + sha1(username.toLowerCase()) + digest), code }, form)
  }
  const auth = await inRegion(api, host, username, async () => {
    let answer = await attempt()
    // Accounts with two-factor authentication are not covered by the API documentation. Either a token is sent that the
    // code completes, or the login has to be repeated with the code.
    if (answer.result && (answer.token || /\bcode\b/i.test(answer.error ?? ''))) {
      const code = await askForCode(host, descriptor, context)
      answer = answer.token ? await api.request<LoginAnswer>('tfa_login', { ...device, token: answer.token, code, trustdevice: 1 }, form) : await attempt(code)
    }
    return api.check(answer).auth
  })
  if (!auth) throw new BackendError('interoperability', 'pCloud did not send a session token')
  api.token = { kind: 'session', value: auth }
  return readAccount(api, signal)
}

async function askForCode(host: Host, descriptor: ProtocolDescriptor, context: SessionContext): Promise<string> {
  const answer = await context.login.prompt(host, descriptor, {
    title: 'Two-Factor Authentication', reason: 'Enter the code from your authenticator application or text message.', fields: { password: { label: 'Code', secret: false } },
  })
  return answer.password?.trim() ?? ''
}
