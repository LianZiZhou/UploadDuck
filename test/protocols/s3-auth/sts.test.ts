import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { listKmsKeys } from '../../../src/protocols/s3/auth/kms.ts'
import type { AwsCredentials } from '../../../src/protocols/s3/types.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'
import { S3, authEnv, awsFolder, variant } from './support/env.ts'
import { hasPython, python, startMoto } from './support/python.ts'
import type { Moto } from './support/python.ts'

/** Creates a user with access key, a role and, on request, KMS keys. */
const SETUP = `
import boto3, json, sys
c = lambda s, r='us-east-1': boto3.client(s, region_name=r, endpoint_url=sys.argv[1], aws_access_key_id='setup', aws_secret_access_key='setup')
iam = c('iam')
iam.create_user(UserName='alice')
allow = json.dumps({'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Action': '*', 'Resource': '*'}]})
iam.put_user_policy(UserName='alice', PolicyName='all', PolicyDocument=allow)
key = iam.create_access_key(UserName='alice')['AccessKey']
trust = json.dumps({'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Principal': {'AWS': '*'}, 'Action': 'sts:AssumeRole'}]})
role = iam.create_role(RoleName='reader', AssumeRolePolicyDocument=trust)['Role']
iam.put_role_policy(RoleName='reader', PolicyName='all', PolicyDocument=allow)
ids = []
kms = c('kms', 'eu-west-1')
for i in range(int(sys.argv[2])):
  k = kms.create_key()['KeyMetadata']; ids.append(k['Arn'])
  if i != 7: kms.create_alias(AliasName='alias/key-%d' % i, TargetKeyId=k['KeyId'])
print(json.dumps({'id': key['AccessKeyId'], 'secret': key['SecretAccessKey'], 'role': role['Arn'], 'keys': ids}))
`
/** Who do these credentials belong to? Asked with boto3. */
const WHOAMI = `
import boto3, json, sys
a = json.loads(sys.argv[2])
s = boto3.client('sts', region_name='us-east-1', endpoint_url=sys.argv[1], aws_access_key_id=a['accessKeyId'], aws_secret_access_key=a['secretAccessKey'], aws_session_token=a.get('sessionToken'))
print(json.dumps(s.get_caller_identity()['Arn']))
`

describe.skipIf(!hasPython)('credentials from moto', () => {
  let moto: Moto
  let account: { id: string; secret: string; role: string; keys: string[] }
  beforeAll(async () => { moto = await startMoto() })
  afterAll(() => moto?.stop())
  beforeEach(async () => {
    clearSharedProviders()
    await moto.reset()
    account = python(SETUP, [moto.url, '0'])
    // Signatures are verified by moto from here on.
    await moto.enforce()
  })
  const folders: { remove(): void }[] = []
  afterEach(() => { for (const f of folders.splice(0)) f.remove() })
  const folder = (files?: { config?: string; credentials?: string }) => { const f = awsFolder(files); folders.push(f); return f.path }
  const options = () => ({ 's3.sts.endpoint': moto.url, 's3.kms.endpoint': moto.url })
  const whoami = (c: AwsCredentials) => python<string>(WHOAMI, [moto.url, JSON.stringify(c)])

  test('AssumeRole with the access key of the login', async () => {
    const { host, descriptor, context } = authEnv(folder(), { options: options(), answers: [{ username: account.role }] }, variant('aws-role'))
    const login = awsLogin(host, descriptor, context)
    const typed = { username: account.id, password: account.secret }
    expect(login.interactive).toBe(true)
    expect(login.complete(typed)).toBe(true)
    const credentials = await login.provider(typed)!.get()
    expect(credentials.sessionToken).toBeTruthy()
    expect(credentials.expiresAt! - Date.now()).toBeGreaterThan(50 * 60_000)
    expect(whoami(credentials)).toMatch(/:assumed-role\/reader\/uploadduck-\d+$/)
    // The role is kept in the bookmark and not asked for again.
    expect(context.prompts.map(p => p.fields.username?.label)).toEqual(['Role Amazon Resource Name (ARN)'])
    expect(host.custom).toEqual({ role_arn: account.role })
    expect(await awsLogin(host, descriptor, context).provider(typed)!.get()).toBe(credentials)
  })

  test('a wrong secret is a login failure', async () => {
    const { host, descriptor, context } = authEnv(folder(), { options: { ...options(), role_arn: account.role } })
    const provider = awsLogin(host, descriptor, context).provider({ username: account.id, password: 'wrong' })!
    await expect(provider.get()).rejects.toMatchObject({ code: 'login-failure', status: 403 })
  })

  test('profiles: role chains, session tokens and errors', async () => {
    const path = folder({
      config: `[profile chained]\nrole_arn = ${account.role}\nsource_profile = first\nrole_session_name = second-hop\nregion = eu-central-1\n[profile first]\nrole_arn = ${account.role}\nsource_profile = alice\n[profile self]\nrole_arn = ${account.role}\nsource_profile = self\n[profile loop]\nrole_arn = a\nsource_profile = loop\n[profile empty]\nregion = x`,
      credentials: `[alice]\naws_access_key_id = ${account.id}\naws_secret_access_key = ${account.secret}\n[self]\naws_access_key_id = ${account.id}\naws_secret_access_key = ${account.secret}\n[temporary]\naws_access_key_id = ASIAX\naws_secret_access_key = s\naws_session_token = token\n`,
    })
    const get = async (name: string) => {
      const { host, descriptor, context } = authEnv(path, { options: options() }, variant('aws-profile'))
      const provider = awsLogin(host, descriptor, context).provider({ username: name })!
      return { credentials: await provider.get(), region: provider.region }
    }
    const chained = await get('chained')
    expect(whoami(chained.credentials)).toMatch(/assumed-role\/reader\/second-hop$/)
    expect(chained.region).toBe('eu-central-1')
    expect(whoami((await get('self')).credentials)).toMatch(/assumed-role\/reader/)
    expect((await get('alice')).credentials).toEqual({ accessKeyId: account.id, secretAccessKey: account.secret })
    expect((await get('temporary')).credentials.sessionToken).toBe('token')
    await expect(get('loop')).rejects.toMatchObject({ code: 'login-failure', message: expect.stringContaining('refers to itself') })
    await expect(get('empty')).rejects.toMatchObject({ code: 'login-failure', message: expect.stringContaining('contains no credentials') })
    await expect(get('absent')).rejects.toMatchObject({ code: 'login-failure', message: expect.stringContaining('does not exist') })
  })

  test('plain S3 login finds profiles and secrets of the AWS CLI', async () => {
    const path = folder({ credentials: `[default]\naws_access_key_id = ${account.id}\naws_secret_access_key = ${account.secret}\n` })
    const { host, descriptor, context } = authEnv(path, { options: options() })
    const login = awsLogin(host, descriptor, context)
    expect(login.prompt.fields.username).toEqual({ label: 'Access Key ID', value: account.id })
    expect(login.complete({ username: 'default' })).toBe(true)
    expect(login.complete({ username: account.id })).toBe(true)
    expect(login.complete({ username: 'AKIASOMETHINGELSE' })).toBe(false)
    expect(login.complete({})).toBe(false)
    for (const username of ['default', account.id]) expect(whoami(await login.provider({ username })!.get())).toMatch(/:user\/alice$/)
    expect(login.complete({ anonymous: true })).toBe(true)
    expect(login.provider({ anonymous: true })).toBeUndefined()
  })

  test('temporary keys ask for their session token once', async () => {
    const { host, descriptor, context } = authEnv(folder(), { options: options(), answers: [{ password: ' the-token ' }] })
    const typed: Record<string, string> = { username: 'ASIAIOSFODNN7EXAMPLE', password: 'secret' }
    const login = awsLogin(host, descriptor, context)
    expect((await login.provider(typed)!.get()).sessionToken).toBe('the-token')
    expect((await login.provider({ username: typed.username!, password: 'secret' })!.get()).sessionToken).toBe('the-token')
    expect(typed.sessionToken).toBe('the-token')
    expect(context.prompts).toHaveLength(1)
  })

  test('AssumeRoleWithWebIdentity with an OpenID Connect sign-in', async () => {
    // An unsigned action by definition; moto fails to handle it while it enforces signatures.
    await moto.reset()
    account = python(SETUP, [moto.url, '0'])
    const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`
    const exp = Math.floor(Date.now() / 1000)
    const refreshed: string[] = []
    const oauth = { authorizationUrl: 'https://idp.example/auth', tokenUrl: 'https://idp.example/token', scopes: ['openid'], redirectUri: 'x-uploadduck-action:oauth' }
    const oidc = defineProtocol({ ...S3, vendor: 'corp-oidc', roleConfigurable: true, oauth, properties: { 's3.assumerole.rolearn': account.role } })
    const { host, descriptor, context } = authEnv(folder(), {
      options: { ...options(), ...oidc.properties },
      oauth: {
        authorize: async () => ({ accessToken: 'opaque', refreshToken: 'r', idToken: jwt({ email: 'bob smith@example.org', exp: exp - 5 }) }),
        refresh: async (_h, _d, _c, t) => { refreshed.push(t.refreshToken!); return { accessToken: 'opaque', idToken: jwt({ email: 'bob smith@example.org', exp: exp + 3600 }) } },
      },
    }, oidc)
    const login = awsLogin(host, descriptor, context)
    expect(login.interactive).toBe(false)
    expect(whoami(await login.provider({})!.get())).toMatch(/:assumed-role\/reader\/bob-smith@example.org$/)
    expect(refreshed).toEqual(['r'])
    expect(context.prompts).toEqual([])
  })

  test('lists KMS keys with aliases over several pages', async () => {
    await moto.reset()
    account = python(SETUP, [moto.url, '110'])
    await moto.enforce()
    const { host, descriptor, context } = authEnv(folder(), { options: options() })
    const credentials = awsLogin(host, descriptor, context).provider({ username: account.id, password: account.secret })!
    const keys = await listKmsKeys({ context, credentials, region: 'eu-west-1' })
    expect(keys.map(k => k.arn).sort()).toEqual([...account.keys].sort())
    expect(keys.filter(k => k.alias).map(k => k.alias).sort()).toEqual(Array.from({ length: 110 }, (_, i) => `key-${i}`).filter(k => k !== 'key-7').sort())
    expect(keys.find(k => k.alias === 'key-4')!.arn).toBe(account.keys[4])
  }, 60_000)

  test('secrets stay out of the transcript', async () => {
    const { host, descriptor, context } = authEnv(folder(), { options: { ...options(), role_arn: account.role } })
    const c = await awsLogin(host, descriptor, context).provider({ username: account.id, password: account.secret })!.get()
    const text = context.lines.map(l => l.line).join('\n')
    expect(text).toContain('POST / HTTP/1.1')
    for (const secret of [account.secret, c.secretAccessKey, c.sessionToken!, 'Signature=']) expect(text).not.toContain(secret)
  })
})
