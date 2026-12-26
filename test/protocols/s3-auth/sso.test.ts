import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { OAuthService } from '../../../src/core/contracts/index.ts'
import { awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { authEnv, awsFolder, variant } from './support/env.ts'
import { loadModel, serveJson } from './support/model.ts'
import type { MockService, Reply } from './support/model.ts'
import { PYTHON, hasPython } from './support/python.ts'

const START = 'https://corp.awsapps.com/start'
const CONFIG = `[sso-session corp]\nsso_start_url = ${START}\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n[profile sso]\nsso_session = corp\nsso_account_id = 222222222222\nsso_role_name = Writer\nregion = eu-west-3\n[profile legacy]\nsso_start_url = ${START}\nsso_region = us-east-1\nsso_account_id = 111111111111\nsso_role_name = Reader\n`
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex')
const fault = (status: number, type: string): Reply => ({ status, headers: { 'x-amzn-errortype': type }, body: { message: type } })

describe.skipIf(!hasPython)('IAM Identity Center', () => {
  let aws: MockService
  /** State of the mock service. */
  let accessTokens: Set<string>
  let pending: { challenge?: string; code?: string; redirect?: string }
  let accounts: { accountId: string; accountName: string; emailAddress: string }[]
  let polls: number
  let issued = 0

  beforeAll(async () => {
    aws = await serveJson([loadModel('sso-oidc', '2019-06-10'), loadModel('sso', '2019-06-10')], ({ operation, input }) => {
      if (input['x-amz-sso_bearer_token'] !== undefined && !accessTokens.has(input['x-amz-sso_bearer_token'] as string)) return fault(401, 'UnauthorizedException')
      switch (operation) {
        case 'RegisterClient': return { body: { clientId: 'client', clientSecret: 'client-secret', clientIdIssuedAt: 1, clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 86_400 } }
        case 'StartDeviceAuthorization': return { body: { deviceCode: 'device', userCode: 'ABCD-EFGH', verificationUri: 'https://device.sso/', verificationUriComplete: 'https://device.sso/?user_code=ABCD-EFGH', expiresIn: 600, interval: 0 } }
        case 'CreateToken': {
          if (input.clientId !== 'client' || input.clientSecret !== 'client-secret') return fault(401, 'InvalidClientException')
          if (input.grantType === 'authorization_code' && (input.code !== pending.code || input.redirectUri !== pending.redirect || createHash('sha256').update(input.codeVerifier as string).digest('base64url') !== pending.challenge)) return fault(400, 'InvalidGrantException')
          if (input.grantType === 'refresh_token' && input.refreshToken !== `refresh-${issued}`) return fault(400, 'InvalidGrantException')
          if (input.grantType === 'urn:ietf:params:oauth:grant-type:device_code' && polls-- > 0) return fault(400, 'AuthorizationPendingException')
          const accessToken = `access-${++issued}`
          accessTokens.add(accessToken)
          return { body: { accessToken, tokenType: 'Bearer', expiresIn: 28_800, refreshToken: `refresh-${issued}` } }
        }
        case 'ListAccounts': {
          const from = Number(input.next_token ?? 0)
          return { body: { accountList: accounts.slice(from, from + 1), ...(from + 1 < accounts.length && { nextToken: String(from + 1) }) } }
        }
        case 'ListAccountRoles': return { body: { roleList: (input.account_id === '222222222222' ? ['Reader', 'Writer'] : ['Reader']).map(roleName => ({ roleName, accountId: input.account_id })) } }
        case 'GetRoleCredentials': return { body: { roleCredentials: { accessKeyId: `ASIA-${input.account_id}-${input.role_name}`, secretAccessKey: 's', sessionToken: 't', expiration: Date.now() + 3_600_000 } } }
        default: return fault(404, 'ResourceNotFoundException')
      }
    })
  })
  afterAll(() => aws?.stop())
  let folder: ReturnType<typeof awsFolder>
  beforeEach(() => {
    clearSharedProviders()
    accessTokens = new Set(); pending = {}; polls = 0
    accounts = [{ accountId: '111111111111', accountName: 'Production', emailAddress: 'p@example.org' }, { accountId: '222222222222', accountName: 'Test', emailAddress: 't@example.org' }]
    aws.calls.length = 0
    folder = awsFolder({ config: CONFIG })
  })
  afterEach(() => { folder.remove(); expect(aws.problems).toEqual([]) })

  const options = () => ({ 's3.sso.endpoint': aws.url, 's3.sso-oidc.endpoint': aws.url })
  let opened: URL[] = []
  beforeEach(() => { opened = [] })
  /** A browser in which the user agrees at once. */
  const browser = (change: (r: Record<string, string>) => Record<string, string> = r => r): Partial<OAuthService> => ({
    redirect: async (uri, url) => {
      const redirect = uri.replace(':0/', ':54321/')
      const opening = new URL(url(redirect))
      opened.push(opening)
      pending = { challenge: opening.searchParams.get('code_challenge')!, code: 'the-code', redirect }
      return change({ code: 'the-code', state: opening.searchParams.get('state')! })
    },
  })
  const cached = (name: string) => JSON.parse(readFileSync(join(folder.path, 'sso', 'cache', sha1(name) + '.json'), 'utf8')) as Record<string, string>

  test('signs in with PKCE for a profile and shares the token with botocore', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: options(), oauth: browser() }, variant('aws-profile'))
    const provider = awsLogin(host, descriptor, context).provider({ username: 'sso' })!
    expect((await provider.get()).accessKeyId).toBe('ASIA-222222222222-Writer')
    expect(provider.region).toBe('eu-west-3')
    const [url] = opened
    expect(url!.origin + url!.pathname).toBe(aws.url + '/authorize')
    expect(Object.fromEntries(url!.searchParams)).toEqual({
      response_type: 'code', client_id: 'client', redirect_uri: 'http://127.0.0.1:54321/oauth/callback', scopes: 'sso:account:access',
      state: expect.stringMatching(/^[\w-]{32}$/), code_challenge: expect.stringMatching(/^[\w-]{43}$/), code_challenge_method: 'S256',
    })
    expect(aws.calls[0]!.input).toMatchObject({ clientType: 'public', redirectUris: ['http://127.0.0.1/oauth/callback'], issuerUrl: START, scopes: ['sso:account:access'] })
    expect(readdirSync(join(folder.path, 'sso', 'cache'))).toEqual([sha1('corp') + '.json'])
    // The AWS SDK for Python must find and accept our cache file: it has no way to sign in by itself.
    const script = `import boto3, json\nc = boto3.Session(profile_name='sso').get_credentials().get_frozen_credentials()\nprint(json.dumps(c.access_key))`
    const home = dirname(folder.path)
    const { stdout } = await promisify(execFile)(PYTHON, ['-c', script], { env: { ...process.env, HOME: home, USERPROFILE: home, AWS_ENDPOINT_URL_SSO: aws.url, AWS_ENDPOINT_URL_SSO_OIDC: aws.url } })
    expect(JSON.parse(stdout)).toBe('ASIA-222222222222-Writer')
  })

  test('uses and refreshes a token of the AWS CLI without a browser', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: options() }, variant('aws-profile'))
    accessTokens.add('from-cli')
    issued = 41
    const file = join(folder.path, 'sso', 'cache', sha1('corp') + '.json')
    const token = { startUrl: START, region: 'us-east-1', accessToken: 'from-cli', expiresAt: '2099-01-01T00:00:00Z', clientId: 'client', clientSecret: 'client-secret', registrationExpiresAt: '2099-01-01T00:00:00Z', refreshToken: 'refresh-41' }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(token))
    await awsLogin(host, descriptor, context).provider({ username: 'sso' })!.get()
    expect(aws.calls.map(c => c.operation)).toEqual(['GetRoleCredentials'])
    clearSharedProviders()
    writeFileSync(file, JSON.stringify({ ...token, expiresAt: '2020-01-01T00:00:00Z' }))
    await awsLogin(host, descriptor, context).provider({ username: 'sso' })!.get()
    expect(aws.calls.map(c => c.operation)).toEqual(['GetRoleCredentials', 'CreateToken', 'GetRoleCredentials'])
    expect(cached('corp')).toMatchObject({ accessToken: 'access-42', refreshToken: 'refresh-42', clientId: 'client', registrationExpiresAt: '2099-01-01T00:00:00Z' })
    // Revoked on the server although not expired: one refresh, then the call is repeated.
    clearSharedProviders()
    accessTokens.clear()
    await awsLogin(host, descriptor, context).provider({ username: 'sso' })!.get()
    expect(cached('corp').accessToken).toBe('access-43')
  })

  test('manual setup asks for portal, region, account and permission set and remembers them', async () => {
    folder.remove(); folder = awsFolder()
    const { host, descriptor, context } = authEnv(folder.path, {
      options: options(), oauth: browser(),
      answers: [{ username: 'https://ssoins-1.portal.eu-north-1.app.aws' }, { username: 'eu-north-1' }, { username: '222222222222' }, { username: 'Writer' }],
    }, variant('aws-sso'))
    const login = awsLogin(host, descriptor, context)
    expect(login.interactive).toBe(false)
    expect((await login.provider({})!.get()).accessKeyId).toBe('ASIA-222222222222-Writer')
    expect(context.prompts.map(p => p.fields.username)).toEqual([
      { label: 'SSO Start URL' }, { label: 'SSO Region', value: 'eu-north-1' },
      { label: 'AWS Account ID', choices: [{ id: '111111111111', label: 'Production (111111111111)' }, { id: '222222222222', label: 'Test (222222222222)' }] },
      { label: 'Permission Set', choices: [{ id: 'Reader', label: 'Reader' }, { id: 'Writer', label: 'Writer' }] },
    ])
    expect(host.custom).toEqual({ sso_start_url: 'https://ssoins-1.portal.eu-north-1.app.aws', sso_region: 'eu-north-1', sso_account_id: '222222222222', sso_role_name: 'Writer' })
    // After a restart nothing is asked and the cached token is used.
    clearSharedProviders()
    await awsLogin(host, descriptor, context).provider({})!.get()
    expect(context.prompts).toHaveLength(4)
    expect(opened).toHaveLength(1)
  })

  test('offers profiles of the AWS CLI; a single account and role are not asked for', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: options(), oauth: browser(), answers: [{ username: 'legacy' }] }, variant('aws-sso'))
    expect((await awsLogin(host, descriptor, context).provider({})!.get()).accessKeyId).toBe('ASIA-111111111111-Reader')
    expect(context.prompts[0]!.fields.username!.choices!.map(c => c.id)).toEqual(['sso', 'legacy'])
    // Profiles without sso-session are cached under their start URL.
    expect(cached(START).startUrl).toBe(START)
    accounts = accounts.slice(0, 1)
    const second = authEnv(folder.path, { options: { ...options(), sso_start_url: START, sso_region: 'us-east-1' }, oauth: browser() }, variant('aws-sso'))
    expect((await awsLogin(second.host, second.descriptor, second.context).provider({})!.get()).accessKeyId).toBe('ASIA-111111111111-Reader')
    expect(second.context.prompts).toEqual([])
  })

  test('falls back to the device code without a redirecting browser', async () => {
    polls = 2
    const pages: string[] = []
    const { host, descriptor, context } = authEnv(folder.path, { options: options(), oauth: { open: async url => { pages.push(url) } } }, variant('aws-profile'))
    await awsLogin(host, descriptor, context).provider({ username: 'sso' })!.get()
    expect(pages).toEqual(['https://device.sso/?user_code=ABCD-EFGH'])
    expect(context.confirms).toEqual([expect.stringContaining('ABCD-EFGH')])
    expect(aws.count('CreateToken')).toBe(3)
    expect(aws.calls[0]!.input.redirectUris).toBeUndefined()
  })

  test('rejects forged and refused redirects', async () => {
    const attempt = (change: (r: Record<string, string>) => Record<string, string>) => {
      clearSharedProviders()
      const { host, descriptor, context } = authEnv(folder.path, { options: options(), oauth: browser(change) }, variant('aws-profile'))
      return awsLogin(host, descriptor, context).provider({ username: 'sso' })!.get()
    }
    await expect(attempt(r => ({ ...r, state: 'forged' }))).rejects.toMatchObject({ code: 'login-failure' })
    await expect(attempt(({ state }) => ({ state: state!, error: 'access_denied' }))).rejects.toMatchObject({ code: 'login-canceled' })
    await expect(attempt(({ state }) => ({ state: state! }))).rejects.toMatchObject({ code: 'login-failure' })
    expect(aws.count('CreateToken')).toBe(0)
  })
})
