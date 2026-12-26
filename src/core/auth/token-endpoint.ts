import type { SessionContext } from '../contracts/context.ts'
import type { OAuthTokens } from '../contracts/host.ts'
import { BackendError, httpStatusToCode } from '../errors.ts'
import { basicAuth, HttpClient } from '../net/http.ts'

export interface OAuthClient { clientId: string; /** Undefined when unknown, empty for public clients. */ clientSecret?: string }

/**
 * Posts a form to an OAuth endpoint and returns the JSON answer. OAuth errors are thrown with the error code (`invalid_grant`,
 * `invalid_client` ...) as `status`. Requests are not repeated, because codes and rotated refresh tokens work only once.
 */
export async function postForm(context: SessionContext, url: string, parameters: Record<string, string>, options: { client: OAuthClient; basic?: boolean; signal?: AbortSignal }): Promise<Record<string, unknown>> {
  const { clientId, clientSecret } = options.client
  // RFC 6749, 2.3.1: id and secret are form-encoded before they are used for Basic authentication.
  const encode = (s: string) => new URLSearchParams([['', s]]).toString().slice(1)
  const body = new URLSearchParams({ ...parameters, ...(!options.basic && { client_id: clientId, ...(clientSecret && { client_secret: clientSecret }) }) })
  const http = new HttpClient({ context })
  try {
    const response = await http.request({
      method: 'POST', url, body, noAuth: true, allow: true, retries: 0, redirect: 'manual', ...(options.signal && { signal: options.signal }),
      headers: { accept: 'application/json', ...(options.basic && { authorization: basicAuth(encode(clientId), encode(clientSecret ?? '')) }) },
    })
    const text = (await response.buffer(1024 * 1024)).toString('utf8')
    const answer = parseObject(text)
    // Some providers report errors with status 200.
    if (typeof answer?.error === 'string') throw oauthError(answer.error, answer.error_description)
    if (!response.ok) {
      const code = [400, 401, 403].includes(response.status) ? 'login-failure' : httpStatusToCode(response.status)
      const seconds = Number(response.header('retry-after') ?? NaN)
      throw new BackendError(code, `The sign-in server answered with ${response.status} ${response.statusText}`.trim(), { status: response.status, ...(Number.isFinite(seconds) && { retryAfter: Math.min(seconds * 1000, 120_000) }) })
    }
    if (!answer) throw new BackendError('interoperability', 'The sign-in server sent an unexpected answer', { status: response.status })
    return answer
  } finally { http.close() }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

const MESSAGES: Record<string, string> = {
  access_denied: 'Access was denied',
  invalid_client: 'The provider did not accept the client ID or client secret',
  unauthorized_client: 'The client ID is not allowed to sign in this way',
  invalid_grant: 'The authorization has expired or was revoked',
  invalid_scope: 'The provider did not accept the requested permissions',
  server_error: 'The sign-in server has a problem',
  temporarily_unavailable: 'The sign-in server is temporarily not available',
  expired_token: 'The code has expired',
}
/** Error of the authorization (RFC 6749, 4.1.2.1), token (5.2) or device (RFC 8628, 3.5) endpoint. */
export function oauthError(error: string, description: unknown): BackendError {
  const text = [MESSAGES[error] ?? error, typeof description === 'string' ? description.trim() : ''].filter(Boolean).join(': ')
  return new BackendError('login-failure', text.slice(0, 1000), { status: error })
}

/** Tokens of an answer; a refresh token or id token that was not sent again stays valid. */
export function readTokens(answer: Record<string, unknown>, previous?: OAuthTokens): OAuthTokens {
  const text = (name: string) => { const v = answer[name]; return typeof v === 'string' && v ? v : undefined }
  const accessToken = text('access_token')
  if (!accessToken) throw new BackendError('interoperability', 'The sign-in server did not send an access token')
  const refreshToken = text('refresh_token') ?? previous?.refreshToken
  const idToken = text('id_token') ?? previous?.idToken
  const expiresIn = Number(answer.expires_in ?? NaN)
  return { accessToken, ...(refreshToken && { refreshToken }), ...(idToken && { idToken }), ...(expiresIn > 0 && { expiresAt: Date.now() + expiresIn * 1000 }) }
}

export interface IdTokenClaims { iss?: string; sub?: string; aud?: string | string[]; exp?: number; iat?: number; email?: string; preferred_username?: string; name?: string; [claim: string]: unknown }

/** Claims of an OpenID Connect id token. The signature is not checked: the token came straight from the provider over TLS. */
export function parseIdToken(token: string): IdTokenClaims {
  const claims = token.split('.').length === 3 ? parseObject(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) : undefined
  if (!claims) throw new BackendError('interoperability', 'The sign-in server sent an invalid id token')
  return claims
}
