import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ProviderOptions {
  clientId?: string
  /** Confidential client; `basic` providers refuse the secret in the body. */
  clientSecret?: string
  basic?: boolean
  /** Redirect URI registered with the provider; a loopback port is ignored. */
  redirectUri?: string
  /** Seconds. */
  expiresIn?: number
  /** Refresh tokens work once. */
  rotate?: boolean
  /** Error sent to the redirect URI instead of a code. */
  deny?: { error: string; error_description?: string }
  /** Region sent as `hostname` parameter of the redirect. */
  region?: string
  pkce?: boolean
}
interface Code { redirectUri: string; challenge?: string; scope: string }

/** Strict OAuth 2.0 server after RFC 6749, 7636 and 8628: checks every parameter and issues single-use codes. */
export async function startProvider(o: ProviderOptions = {}) {
  const { clientId = 'my-client', expiresIn = 3600, rotate = true, pkce = true } = o
  const codes = new Map<string, Code>()
  const refreshTokens = new Set<string>()
  const devices = new Map<string, { approved?: boolean; polls: number }>()
  const id = (prefix: string) => `${prefix}-${randomBytes(6).toString('hex')}`
  const state = {
    url: '', requests: [] as { path: string; form: Record<string, string> }[], refreshTokens, devices, close: () => { server.closeAllConnections(); server.close() },
    /** Overrides the answer of the token endpoint once. */
    fail: undefined as { status: number; body: string; headers?: Record<string, string> } | undefined, options: o, delay: 0,
    count: (grant: string) => state.requests.filter(r => r.form.grant_type === grant).length,
    config: () => ({ authorizationUrl: `${state.url}/authorize?tenant=a%20b`, tokenUrl: `${state.url}/token`, scopes: ['files.read', 'offline'], redirectUri: 'http://127.0.0.1:0/callback', pkce: true, deviceAuthorizationUrl: `${state.url}/device` }),
  }

  function authenticate(request: http.IncomingMessage, form: Record<string, string>): boolean {
    const [name, secret] = request.headers.authorization?.startsWith('Basic ') ? Buffer.from(request.headers.authorization.slice(6), 'base64').toString().split(':').map(s => decodeURIComponent(s.replaceAll('+', ' '))) : []
    if (name !== undefined) return name === clientId && secret === o.clientSecret && form.client_id === undefined
    return form.client_id === clientId && (o.basic ? false : (form.client_secret ?? undefined) === o.clientSecret)
  }
  function tokens(scope: string): object {
    const refresh = id('refresh')
    refreshTokens.add(refresh)
    const claims = Buffer.from(JSON.stringify({ iss: state.url, sub: '42', email: 'jörg@example.com', aud: clientId })).toString('base64url')
    return { access_token: id('access'), token_type: 'Bearer', expires_in: expiresIn, scope, refresh_token: refresh, id_token: `e30.${claims}.c2ln` }
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url!, state.url)
    const answer = (status: number, body: object) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body)) }
    if (url.pathname === '/authorize') {
      const q = Object.fromEntries(url.searchParams)
      const loose = (u: string | undefined) => u?.replace(/^(http:\/\/[^/:]+):\d+/, '$1')
      // Errors about client or redirect URI must not be redirected (RFC 6749, 4.1.2.1).
      if (q.client_id !== clientId || loose(q.redirect_uri) !== loose(o.redirectUri ?? 'http://127.0.0.1/callback')) return void response.writeHead(400).end('bad client or redirect')
      if (q.response_type !== 'code' || !q.state || q.tenant !== 'a b' || url.search.includes('+') || (pkce && (q.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(q.code_challenge ?? '')))) return void response.writeHead(400).end('bad request')
      const target = new URL(q.redirect_uri!)
      target.searchParams.set('state', q.state)
      if (o.region) target.searchParams.set('hostname', o.region)
      if (o.deny) for (const [k, v] of Object.entries(o.deny)) target.searchParams.set(k, v)
      else {
        const code = id('code')
        codes.set(code, { redirectUri: q.redirect_uri!, scope: q.scope ?? '', ...(q.code_challenge && { challenge: q.code_challenge }) })
        target.searchParams.set('code', code)
      }
      return void response.writeHead(302, { location: target.href }).end()
    }
    const chunks: Buffer[] = []
    for await (const c of request) chunks.push(c as Buffer)
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))
    state.requests.push({ path: url.pathname, form })
    if (state.delay) await new Promise(r => setTimeout(r, state.delay))
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/x-www-form-urlencoded') return answer(400, { error: 'invalid_request' })
    if (state.fail) { const { status, body, headers } = state.fail; state.fail = undefined; return void response.writeHead(status, headers).end(body) }
    if (!authenticate(request, form)) return answer(401, { error: 'invalid_client' })
    if (url.pathname === '/device') {
      const device = id('device')
      devices.set(device, { polls: 0 })
      return answer(200, { device_code: device, user_code: 'WDJB-MJHT', verification_uri: `${state.url}/activate`, verification_uri_complete: `${state.url}/activate?user_code=WDJB-MJHT`, expires_in: 60, interval: 0.02 })
    }
    if (url.pathname !== '/token') return answer(404, {})
    if (form.grant_type === 'authorization_code') {
      const code = codes.get(form.code ?? '')
      codes.delete(form.code ?? '')
      const valid = code && code.redirectUri === form.redirect_uri && (!code.challenge || createHash('sha256').update(form.code_verifier ?? '').digest('base64url') === code.challenge)
      return valid ? answer(200, tokens(code.scope)) : answer(400, { error: 'invalid_grant' })
    }
    if (form.grant_type === 'refresh_token') {
      if (!refreshTokens.has(form.refresh_token ?? '')) return answer(400, { error: 'invalid_grant', error_description: 'Token was revoked' })
      if (rotate) { refreshTokens.delete(form.refresh_token!); return answer(200, tokens('')) }
      return answer(200, { access_token: id('access'), token_type: 'Bearer', expires_in: expiresIn })
    }
    if (form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      const device = devices.get(form.device_code ?? '')
      if (!device) return answer(400, { error: 'expired_token' })
      device.polls++
      if (device.approved === undefined) return answer(400, { error: 'authorization_pending' })
      return device.approved ? answer(200, tokens('')) : answer(400, { error: 'access_denied' })
    }
    return answer(400, { error: 'unsupported_grant_type' })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return state
}
export type Provider = Awaited<ReturnType<typeof startProvider>>
