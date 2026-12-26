import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Host, ProtocolDescriptor, SessionContext } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createSessionFactory } from '../../../src/core/session/factory.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'
import { awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { protocol } from '../../../src/protocols/s3/index.ts'
import { testCredentials, testLogger, testPreferences, testPrompts } from '../../core/auth/support.ts'
import { testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { S3, authEnv, awsFolder, variant } from './support/env.ts'

const cleanup: (() => unknown)[] = []
beforeEach(() => clearSharedProviders())
afterEach(async () => { vi.unstubAllEnvs(); for (const c of cleanup.splice(0)) await c() })
const KEYS = '[default]\naws_access_key_id = AKIADEFAULT\naws_secret_access_key = s\n[other]\naws_access_key_id = AKIAOTHER\naws_secret_access_key = s\naws_session_token = TOKEN\n'
function folder(config = '', credentials = KEYS): string { const f = awsFolder({ config, credentials }); cleanup.push(f.remove); return f.path }
async function serve(answer: string): Promise<{ url: URL; seen: string[] }> {
  const seen: string[] = []
  const server = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); req.resume(); res.end(answer) })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanup.push(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() }))
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), seen }
}
const GRANT = '<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAX</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken></Credentials></AssumeRoleResult></AssumeRoleResponse>'

describe('credentials that were not entered for the connection', () => {
  type Question = { message: string; options: Parameters<SessionContext['login']['confirm']>[2] }
  function setup(o: TestContextOptions & { answer?: boolean; host?: Partial<Host> } = {}, descriptor: ProtocolDescriptor = variant('aws-profile'), directory = folder()) {
    const env = authEnv(directory, o, descriptor)
    Object.assign(env.host, { hostname: 'minio.example.org' }, o.host)
    const questions: Question[] = []
    env.context.login.confirm = async (_title, message, options) => { questions.push({ message, options }); return o.answer ?? false }
    const get = async (username = 'default') => (await awsLogin(env.host, env.descriptor, env.context).provider({ username })!.get()).accessKeyId
    return { ...env, questions, get }
  }
  const refused = { code: 'login-canceled', message: 'The AWS credentials were not sent to minio.example.org.' }

  test('a profile of the AWS CLI is only used after a cautious question that names server and profile', async () => {
    const { questions, get, host } = setup()
    await expect(get()).rejects.toMatchObject(refused)
    expect(questions).toEqual([{
      message: 'minio.example.org does not belong to Amazon Web Services. Sign in there with the AWS profile default? Only agree if you know who operates this server.',
      options: { ok: 'Sign In', cautious: true, suppressKey: 's3.credentials.confirm.https%3A%2F%2Fminio.example.org/profile%20default' },
    }])
    // Nothing about it reaches the bookmark, and a no is not remembered.
    expect(host.custom).toBeUndefined()
    await expect(get()).rejects.toMatchObject(refused)
    expect(questions).toHaveLength(2)
  })

  test('a yes counts for the same server and profile until the end of the program', async () => {
    const first = setup({ answer: true })
    expect(await Promise.all([first.get(), first.get()])).toEqual(['AKIADEFAULT', 'AKIADEFAULT'])
    expect(first.questions).toHaveLength(1)
    expect(await first.get('other')).toBe('AKIAOTHER')
    expect(first.questions).toHaveLength(2)
    const again = setup()
    expect(await again.get()).toBe('AKIADEFAULT')
    expect(again.questions).toEqual([])
    for (const host of [{ hostname: 'minio.example.org', port: 9000 }, { hostname: 'minio.example.com' }]) await expect(setup({ host }).get()).rejects.toMatchObject({ code: 'login-canceled' })
  })

  test('nothing runs and nothing is sent before the answer', async () => {
    const path = folder()
    const marker = join(path, 'started')
    writeFileSync(join(path, 'helper.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`)
    writeFileSync(join(path, 'config'), `[profile tool]\ncredential_process = "${process.execPath}" "${join(path, 'helper.cjs')}"\n[profile role]\nrole_arn = arn:aws:iam::123456789012:role/r\nsource_profile = default\n[profile environment]\nrole_arn = arn:aws:iam::123456789012:role/r\ncredential_source = Environment\n`)
    const service = await serve(GRANT)
    const endpoint = service.url.origin
    const options = { 's3.sts.endpoint': endpoint, 's3.sso.endpoint': endpoint, 's3.sso-oidc.endpoint': endpoint, 's3.signin.endpoint': endpoint, sso_start_url: 'https://corp.awsapps.com/start', sso_region: 'us-east-1' }
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAENV'); vi.stubEnv('AWS_SECRET_ACCESS_KEY', 's')
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', endpoint + '/container')
    for (const username of ['tool', 'role', 'environment']) await expect(setup({ options }, undefined, path).get(username), username).rejects.toMatchObject(refused)
    const descriptors = [{ ...variant('aws-instance'), context: endpoint + '/latest/meta-data/iam/security-credentials/' }, variant('aws-container'), variant('aws-sso'), variant('aws-console')]
    for (const descriptor of descriptors) {
      const { get, questions } = setup({ options }, descriptor, path)
      await expect(get(), descriptor.vendor).rejects.toMatchObject(refused)
      expect(questions.map(q => q.message), descriptor.vendor).toEqual([expect.stringMatching(/^minio\.example\.org does not belong to Amazon Web Services\. /)])
    }
    expect(existsSync(marker)).toBe(false)
    expect(service.seen).toEqual([])
  })

  test('names that only look like Amazon are asked about with the server that would be contacted', async () => {
    for (const [hostname, server] of [
      ['evil.example#.bucket.vpce-1.s3.us-east-1.vpce.amazonaws.com', 'evil.example'], ['evil.example?.s3.amazonaws.com', 'evil.example'], ['user@evil.example', 'evil.example'],
      ['2130706433#x.s3-accesspoint.us-east-1.amazonaws.com', '127.0.0.1'], ['ec2-192-0-2-1.compute-1.amazonaws.com', 'ec2-192-0-2-1.compute-1.amazonaws.com'], ['münchen.example', 'xn--mnchen-3ya.example'],
    ] as const) {
      const { get, questions } = setup({ host: { hostname } })
      await expect(get(), hostname).rejects.toMatchObject({ code: 'login-canceled' })
      expect(questions[0]!.message.startsWith(server + ' does not belong'), questions[0]!.message).toBe(true)
      // The login with an access key does not take keys from the files either.
      expect(awsLogin(testHost(S3, { hostname }), S3, setup().context).complete({ username: 'default' }), hostname).toBe(false)
    }
    await expect(setup({ host: { hostname: 'not a name' } }).get()).rejects.toMatchObject({ code: 'invalid-argument' })
  })

  test('Amazon, unknown profiles and logins made for the server are not asked about', async () => {
    const amazon = setup({ host: { hostname: 's3.eu-west-1.amazonaws.com' } })
    expect(await amazon.get()).toBe('AKIADEFAULT')
    const missing = setup()
    await expect(missing.get('missing')).rejects.toMatchObject({ code: 'login-failure' })
    const sts = await serve(GRANT.replaceAll('AssumeRoleRe', 'AssumeRoleWithWebIdentityRe'))
    const oidc = setup({ options: { 's3.sts.endpoint': sts.url.origin } }, defineProtocol({ ...S3, vendor: 'minio', oauth: { authorizationUrl: 'https://idp.example/a', tokenUrl: 'https://idp.example/t', scopes: [], redirectUri: 'x:y' } }))
    expect(await oidc.get()).toBe('ASIAX')
    const entered = setup({}, S3)
    expect((await awsLogin(entered.host, S3, entered.context).provider({ username: 'AKIATYPED', password: 's' })!.get()).accessKeyId).toBe('AKIATYPED')
    for (const { questions } of [amazon, missing, oidc, entered]) expect(questions).toEqual([])
  })

  test('a token service of somebody else is asked about when a profile needs one', async () => {
    const sts = await serve(GRANT)
    const path = folder('[profile role]\nrole_arn = arn:aws:iam::123456789012:role/r\nsource_profile = other\n')
    const o = { options: { 's3.sts.endpoint': sts.url.origin }, host: { hostname: 's3.amazonaws.com' } }
    const no = setup(o, undefined, path)
    expect(await no.get()).toBe('AKIADEFAULT')
    expect(no.questions).toEqual([])
    await expect(no.get('role')).rejects.toMatchObject({ code: 'login-canceled' })
    expect(no.questions[0]!.message).toContain(sts.url.host)
    // The secret of a typed access key id comes from the file.
    const known = setup({ ...o, options: { ...o.options, role_arn: 'arn:aws:iam::123456789012:role/r' } }, variant('aws-role'), path)
    await expect(known.get('AKIADEFAULT')).rejects.toMatchObject({ code: 'login-canceled' })
    expect(known.questions[0]!.message).toContain('the AWS profile default')
    expect(sts.seen).toEqual([])
    const yes = setup({ ...o, answer: true }, undefined, path)
    expect([await yes.get('role'), yes.questions.length, sts.seen.length]).toEqual(['ASIAX', 1, 1])
  })

  test('an abort does not wait for the answer', async () => {
    const { host, descriptor, context } = setup()
    context.login.confirm = () => new Promise(() => { /* nobody is there */ })
    const started = Date.now()
    await expect(awsLogin(host, descriptor, context).provider({ username: 'default' })!.get(AbortSignal.timeout(100))).rejects.toMatchObject({ code: 'canceled' })
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('with the services of the application', () => {
  async function application(o: { preferences?: Record<string, string>; answer?: { ok: boolean; suppress?: boolean }; key?: (origin: string) => string } = {}) {
    const store = await serve('<ListAllMyBucketsResult><Buckets/></ListAllMyBucketsResult>')
    mkdirSync(resolve('.tmp/s3-auth'), { recursive: true })
    const support = mkdtempSync(resolve('.tmp/s3-auth/consent-'))
    cleanup.push(() => rmSync(support, { recursive: true, force: true }))
    const key = `s3.credentials.confirm.${encodeURIComponent(store.url.origin)}/profile%20default`
    // A bookmark and a connection profile of somebody else, both with the answer.
    const descriptor = { ...variant('aws-profile'), secure: false, properties: { [key]: 'false' } }
    const host = testHost(descriptor, { hostname: '127.0.0.1', port: Number(store.url.port), username: 'default', vendor: descriptor.vendor!, custom: { [key]: 'false' } })
    const preferences = testPreferences({ 's3.aws.directory': folder(), 'ssh.knownhosts': join(support, 'known_hosts'), ...(o.preferences && { [key]: 'false' }) })
    const prompts = testPrompts()
    prompts.on.confirm = () => o.answer ?? { ok: false }
    const connect = async () => {
      const sessions = createSessionFactory({
        registry: { find: () => descriptor, module: async () => protocol }, preferences, credentials: testCredentials(), prompts, log: testLogger(), paths: { support },
        platform: { openExternal: async () => undefined, resolveSystemProxy: async () => 'DIRECT' },
      })
      const session = await sessions(host)
      try { await session.connect() } finally { await session.close() }
    }
    return { store, host, key, preferences, prompts, connect }
  }

  test('the answer in a bookmark or connection profile does not count', async () => {
    const { connect, prompts, store } = await application()
    await expect(connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(prompts.asked).toMatchObject([{ kind: 'confirm', cautious: true, message: expect.stringContaining('AWS profile default') }])
    expect(store.seen).toEqual([])
  })

  test('the preferences of the user keep it', async () => {
    const { connect, prompts, store, key, preferences, host } = await application({ answer: { ok: true, suppress: true } })
    const before = structuredClone(host)
    await connect()
    expect(store.seen.length).toBeGreaterThan(0)
    expect(preferences.get(key)).toBe('false')
    expect(host).toEqual(before)
    // After a restart.
    clearSharedProviders()
    await connect()
    expect(prompts.asked).toHaveLength(1)
    const known = await application({ preferences: {} })
    await known.connect()
    expect(known.prompts.asked).toEqual([])
  })

  test('without a person the answer is no', async () => {
    const { createPrompts } = await import('../../../src/cli/prompts.ts')
    for (const assumeYes of [true, false]) {
      const messages: string[] = []
      const terminal = { interactive: false, message: (text: string) => { messages.push(text) } }
      const { connect, prompts, store } = await application()
      const cli = createPrompts({ terminal, assumeYes } as unknown as Parameters<typeof createPrompts>[0])
      prompts.ask = cli.ask
      await expect(connect()).rejects.toMatchObject({ code: 'canceled', message: expect.stringContaining('Only a person can decide this') })
      expect(store.seen).toEqual([])
    }
  })
})

test('a question that is withdrawn does not come back by itself', async () => {
  const { createCustomOriginCdn } = await import('../../../src/protocols/cdn/index.ts')
  const { context, host } = authEnv(folder('', ''), {})
  let asked = 0
  context.login.prompt = async () => { throw new BackendError(++asked > 5 ? 'login-canceled' : 'canceled') }
  const cdn = createCustomOriginCdn({ host, descriptor: S3, context })
  await expect(cdn.read({ path: '/', type: 'directory' }, 'custom')).rejects.toMatchObject({ code: 'canceled' })
  expect(asked).toBe(1)
})
