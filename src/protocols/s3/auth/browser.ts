import { createHash, randomBytes } from 'node:crypto'
import { BackendError } from '../../../core/errors.ts'
import type { AuthEnv } from './types.ts'

export interface CodeRequest { url: string; /** AWS sign-in spells the method `SHA-256`. */ challengeMethod: 'S256' | 'SHA-256'; params: Record<string, string>; signal?: AbortSignal }

/** Authorization code with PKCE through the browser, for AWS endpoints that `OAuthService.authorize` cannot talk to. */
export async function browserCode(env: AuthEnv, request: CodeRequest): Promise<{ code: string; codeVerifier: string; redirectUri: string }> {
  const { oauth } = env.context
  if (!oauth.redirect) throw new BackendError('unsupported', 'Signing in to AWS with the web browser is not available here.')
  const state = randomBytes(24).toString('base64url')
  const codeVerifier = randomBytes(48).toString('base64url')
  let redirectUri = ''
  const result = await oauth.redirect('http://127.0.0.1:0/oauth/callback', uri => {
    redirectUri = uri
    const url = new URL(request.url)
    const params = {
      response_type: 'code', ...request.params, redirect_uri: uri, state,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: request.challengeMethod,
    }
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    return url.href
  }, request.signal)
  // Checked first: parameters of a forged redirect must not reach the user either.
  if (result.state !== state) throw new BackendError('login-failure', 'The response of the browser does not belong to this sign-in.')
  if (result.error === 'access_denied') throw new BackendError('login-canceled', 'Access was not granted in the web browser.')
  if (result.error) throw new BackendError('login-failure', result.error_description ?? result.error)
  if (!result.code) throw new BackendError('login-failure', 'The web browser returned no authorization code.')
  return { code: result.code, codeVerifier, redirectUri }
}
