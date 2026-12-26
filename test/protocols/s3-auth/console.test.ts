import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import type { OAuthService } from '../../../src/core/contracts/index.ts'
import { awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { authEnv, awsFolder, variant } from './support/env.ts'
import { loadModel, serveJson } from './support/model.ts'
import type { MockService } from './support/model.ts'
import { hasPython } from './support/python.ts'

const CLIENT = 'arn:aws:signin:::devtools/same-device'
const json = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, any>

/** Verifies a proof as RFC 9449 section 4.3 demands and returns the thumbprint of its key. */
async function verifyProof(proof: string, url: string, seen: Set<string>): Promise<string> {
  const [head, body, signature] = proof.split('.') as [string, string, string]
  const header = json(head)
  const claims = json(body)
  if (header.typ !== 'dpop+jwt' || header.alg !== 'ES256' || header.jwk.d !== undefined) throw new Error('header')
  if (claims.htm !== 'POST' || claims.htu !== url || Math.abs(claims.iat - Date.now() / 1000) > 60 || seen.has(claims.jti)) throw new Error('claims')
  seen.add(claims.jti)
  const key = await crypto.subtle.importKey('jwk', header.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(signature, 'base64url'), Buffer.from(`${head}.${body}`))) throw new Error('signature')
  return header.jwk.x as string
}

describe.skipIf(!hasPython)('AWS console sign-in', () => {
  let aws: MockService
  let challenge = ''
  let key = ''
  let refresh = ''
  let issued = 0
  let ended = false
  const proofs = new Set<string>()
  const problems: string[] = []
  beforeAll(async () => {
    aws = await serveJson([loadModel('signin', '2023-01-01')], async ({ input, headers }) => {
      const denied = (error: string) => ({ status: 400, headers: { 'x-amzn-errortype': 'AccessDeniedException' }, body: { error, message: 'denied' } })
      const thumb = await verifyProof(String(headers.dpop), aws.url + '/v1/token', proofs).catch((e: Error) => { problems.push(e.message); return '' })
      if (input.clientId !== CLIENT) return denied('INVALID_REQUEST')
      if (input.grantType === 'authorization_code') {
        if (createHash('sha256').update(input.codeVerifier as string).digest('base64url') !== challenge || input.code !== 'code') return denied('AUTHCODE_EXPIRED')
        key = thumb
      } else if (ended || input.refreshToken !== refresh || thumb !== key) return denied('TOKEN_EXPIRED')
      refresh = `refresh-${++issued}`
      return { body: { accessToken: { accessKeyId: `ASIA${issued}`, secretAccessKey: 's', sessionToken: 't' }, tokenType: 'aws_sigv4', expiresIn: 900, refreshToken: refresh, ...(input.code && { idToken: 'e30.e30.' }) } }
    })
  })
  afterAll(() => aws?.stop())
  let folder: ReturnType<typeof awsFolder>
  beforeEach(() => { clearSharedProviders(); ended = false; folder = awsFolder({ config: '[profile console]\nlogin_session = arn:aws:iam::123456789012:user/alice\nregion = eu-west-1\n' }) })
  afterEach(() => { vi.useRealTimers(); folder.remove(); expect([...aws.problems, ...problems]).toEqual([]) })
  const opened: URL[] = []
  const oauth: Partial<OAuthService> = {
    redirect: async (uri, url) => {
      const page = new URL(url(uri.replace(':0/', ':50001/')))
      opened.push(page)
      challenge = page.searchParams.get('code_challenge')!
      return { code: 'code', state: page.searchParams.get('state')! }
    },
  }

  test('obtains, renews and restarts a session', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.signin.endpoint': aws.url }, oauth }, variant('aws-console'))
    const provider = awsLogin(host, descriptor, context).provider({})!
    const first = await provider.get()
    expect(Object.fromEntries(opened[0]!.searchParams)).toMatchObject({ response_type: 'code', client_id: CLIENT, scope: 'openid', code_challenge_method: 'SHA-256', redirect_uri: 'http://127.0.0.1:50001/oauth/callback' })
    expect(opened[0]!.pathname).toBe('/v1/authorize')
    provider.invalidate!(first)
    expect((await provider.get()).accessKeyId).not.toBe(first.accessKeyId)
    expect(opened).toHaveLength(1)
    // After twelve hours the refresh token ends and the browser is needed again.
    ended = true
    provider.invalidate!(await provider.get())
    await provider.get()
    expect(opened).toHaveLength(2)
    const text = context.lines.map(l => l.line).join('\n')
    expect(text).toContain('dpop: ********')
    expect(text).not.toContain('refresh-')
  })

  test('uses credentials of `aws login` while they are valid', async () => {
    const file = join(folder.path, 'login', 'cache', createHash('sha256').update('arn:aws:iam::123456789012:user/alice').digest('hex') + '.json')
    mkdirSync(join(file, '..'), { recursive: true })
    const token = (expiresAt: string) => writeFileSync(file, JSON.stringify({ accessToken: { accessKeyId: 'ASIACLI', secretAccessKey: 's', sessionToken: 't', accountId: '123456789012', expiresAt }, refreshToken: 'r', dpopKey: 'k', clientId: CLIENT }))
    token(new Date(Date.now() + 600_000).toISOString())
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.signin.endpoint': aws.url }, oauth }, variant('aws-profile'))
    expect((await awsLogin(host, descriptor, context).provider({ username: 'console' })!.get()).accessKeyId).toBe('ASIACLI')
    clearSharedProviders()
    token('2020-01-01T00:00:00Z')
    expect((await awsLogin(host, descriptor, context).provider({ username: 'console' })!.get()).accessKeyId).toMatch(/^ASIA\d+$/)
  })

  test('is reported as unsupported without a browser', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.signin.endpoint': aws.url } }, variant('aws-console'))
    await expect(awsLogin(host, descriptor, context).provider({})!.get()).rejects.toMatchObject({ code: 'unsupported' })
  })
})
