import type { Credentials, Host, OAuthConfig, OAuthTokens, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { basicAuth } from '../../core/net/http.ts'
import type { HttpClient } from '../../core/net/http.ts'

/** Preinstalled client of every DRACOON server for the password flow, without secret. Administrators can disable it. */
const SCRIPTING_CLIENT = 'dracoon_legacy_scripting'

/** Access token of a session and how to renew it. */
export interface Authorization { token: string; renew(signal?: AbortSignal): Promise<string> }

/** Endpoints are on the customer's host unless the connection profile has others. */
export function oauthConfig(descriptor: ProtocolDescriptor, context: SessionContext, baseUrl: string): OAuthConfig {
  const { options } = context
  const config = descriptor.oauth
  const clientId = options.get('dracoon.oauth.clientid') || config?.clientId
  const clientSecret = options.get('dracoon.oauth.clientsecret') || config?.clientSecret
  return {
    ...config, scopes: config?.scopes ?? [], pkce: config?.pkce ?? true,
    redirectUri: options.get('dracoon.oauth.redirecturi') || config?.redirectUri || 'x-uploadduck-action:oauth',
    authorizationUrl: new URL(config?.authorizationUrl || '/oauth/authorize', baseUrl).href,
    tokenUrl: new URL(config?.tokenUrl || '/oauth/token', baseUrl).href,
    ...(clientId && { clientId }), ...(clientSecret && { clientSecret }),
  }
}

/** Authorization code flow in the browser. */
export async function browserLogin(host: Host, descriptor: ProtocolDescriptor, context: SessionContext, config: OAuthConfig, signal?: AbortSignal): Promise<Authorization> {
  let tokens = await context.oauth.authorize(host, descriptor, config, signal ? { signal } : {})
  const authorization: Authorization = {
    token: tokens.accessToken,
    async renew(signal) {
      tokens = await context.oauth.refresh(host, descriptor, config, tokens, signal)
      return authorization.token = tokens.accessToken
    },
  }
  return authorization
}

/** Password flow. Works for local and Active Directory accounts when the client allows it. */
export async function passwordLogin(http: HttpClient, config: OAuthConfig, { username = '', password = '' }: Credentials, signal?: AbortSignal): Promise<Authorization> {
  const { clientId = SCRIPTING_CLIENT, clientSecret = '' } = config
  const request = async (form: Record<string, string>, signal?: AbortSignal): Promise<OAuthTokens> => {
    const response = await http.request({
      method: 'POST', url: config.tokenUrl, noAuth: true, allow: [400, 401], body: new URLSearchParams(form),
      headers: { accept: 'application/json', authorization: basicAuth(clientId, clientSecret) }, ...(signal && { signal }),
    })
    const answer = await response.json<{ access_token?: string; refresh_token?: string; error?: string; error_description?: string } | undefined>()
    if (answer?.access_token) return { accessToken: answer.access_token, ...(answer.refresh_token && { refreshToken: answer.refresh_token }) }
    const { status } = response
    // Reported as wrong password only when it is one, since the user is asked again then.
    if (answer?.error === 'invalid_grant') throw new BackendError('login-failure', 'The user name or password is wrong.', { status })
    if (['invalid_client', 'unauthorized_client', 'unsupported_grant_type'].includes(answer?.error ?? '')) {
      throw new BackendError('access-denied', 'The server does not allow this application to log in with a password. Use DRACOON (OAuth) instead.', { status })
    }
    throw new BackendError('access-denied', answer?.error_description || 'The server rejected the login.', { status })
  }
  const login = (signal?: AbortSignal) => request({ grant_type: 'password', username, password }, signal)
  let tokens = await login(signal)
  const authorization: Authorization = {
    token: tokens.accessToken,
    async renew(signal) {
      const { refreshToken } = tokens
      const refreshed = refreshToken && await request({ grant_type: 'refresh_token', refresh_token: refreshToken }, signal)
        .catch(e => { if (e instanceof BackendError && (e.code === 'login-failure' || e.code === 'access-denied')) return undefined; throw e })
      tokens = refreshed || await login(signal)
      return authorization.token = tokens.accessToken
    },
  }
  return authorization
}
