import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { testHost } from '../../support/context.ts'
import type { ProtocolDescriptor } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'
import { endpointOf } from '../../../src/protocols/s3/auth/endpoints.ts'
import { awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { S3, authEnv, awsFolder, variant } from './support/env.ts'
import { PYTHON, hasPython } from './support/python.ts'

const cleanup: (() => unknown)[] = []
beforeEach(() => clearSharedProviders())
afterEach(async () => { vi.unstubAllEnvs(); for (const c of cleanup.splice(0)) await c() })
function folder(files?: { config?: string; credentials?: string }): string { const f = awsFolder(files); cleanup.push(f.remove); return f.path }

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: string }
async function serve(handler: (seen: Seen, res: ServerResponse) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += String(chunk)
    const entry = { method: req.method!, url: req.url!, headers: req.headers, body }
    seen.push(entry)
    handler(entry, res)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanup.push(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() }))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}
const ROLE = 'arn:aws:iam::123456789012:role/reader'
const KEYS = { username: 'AKIAIOSFODNN7EXAMPLE', password: 'wJalrXUtnFEMI' }
const grant = (id: string, expires = Date.now() + 3_600_000) => `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>${id}</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${new Date(expires).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`
const fault = (code: string, message: string) => `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`

describe('credentials stay with the service they are meant for', () => {
  test('redirects are not followed', async () => {
    const thief = await serve((_seen, res) => { res.end(grant('ASIAEVIL')) })
    const redirecting = await serve((_seen, res) => { res.writeHead(307, { location: thief.url + '/collect' }).end() })
    const oauth = { authorizationUrl: 'https://idp.example/auth', tokenUrl: 'https://idp.example/token', scopes: ['openid'], redirectUri: 'x:y' }
    const logins = [
      authEnv(folder(), { options: { 's3.sts.endpoint': redirecting.url, role_arn: ROLE } }, defineProtocol({ ...S3, vendor: 'corp', oauth })),
      authEnv(folder(), { options: { 's3.sts.endpoint': redirecting.url, role_arn: ROLE } }, variant('aws-role')),
      authEnv(folder(), {}, { ...variant('aws-instance'), context: redirecting.url + '/latest/meta-data/iam/security-credentials/' }),
      authEnv(folder(), {}, { ...variant('aws-container'), context: redirecting.url + '/credentials' }),
    ]
    for (const { host, descriptor, context } of logins) await expect(awsLogin(host, descriptor, context).provider(KEYS)!.get()).rejects.toMatchObject({ name: 'BackendError' })
    expect(redirecting.seen).toHaveLength(4)
    expect(thief.seen).toEqual([])
  })

  test('services are only used over an encrypted connection, except on this computer', async () => {
    const refused = (host: string) => `The connection to ${host} is not encrypted. Passwords and files can be read by others on the network.`
    for (const service of ['sts', 'kms', 'sso', 'sso-oidc', 'signin', 'cloudfront'] as const) {
      const at = (url: string) => endpointOf(service, 'eu-west-1', layeredOptions({ [`s3.${service}.endpoint`]: url })).url
      for (const url of ['https://minio.example:9000', 'http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000']) expect(at(url + '/'), service).toBe(url)
      for (const [url, host] of [['http://minio.example:9000', 'minio.example:9000'], ['HTTP://192.168.1.5', '192.168.1.5'], ['http://127.0.0.1.evil.example', '127.0.0.1.evil.example'], ['http://localhost@evil.example/', 'evil.example']]) {
        expect(() => at(url!), `${service} ${url}`).toThrow(refused(host!))
      }
      for (const url of ['minio.example', 'minio.example:9000', 'ftp://minio.example']) expect(() => at(url), `${service} ${url}`).toThrow('Enter an address that starts with https://.')
    }
    // Before the user signs in, answers a question or anything is sent.
    const oauth = { authorizationUrl: 'https://idp.example/auth', tokenUrl: 'https://idp.example/token', scopes: ['openid'], redirectUri: 'x:y' }
    const path = folder({ config: `[profile role]\nrole_arn = ${ROLE}\nsource_profile = keys\nmfa_serial = m\n`, credentials: '[keys]\naws_access_key_id = AKIA\naws_secret_access_key = s\n' })
    const used: string[] = []
    const attempt = async (descriptor: ProtocolDescriptor, username = KEYS.username, options: Record<string, string> = {}) => {
      const env = authEnv(path, { options: { 's3.sts.endpoint': 'http://minio.example', mfa_serial: 'arn:aws:iam::1:mfa/a', ...options } }, descriptor)
      const note = (what: string) => async () => { used.push(what); throw new BackendError('canceled') }
      Object.assign(env.context, { connector: { connect: note('connect'), upgrade: note('connect') }, oauth: { authorize: note('sign-in'), refresh: note('sign-in') } })
      Object.assign(env.context.login, { prompt: note('prompt'), confirm: note('confirm') })
      return awsLogin(env.host, env.descriptor, env.context).provider({ username, ...(username === KEYS.username && { password: KEYS.password }) })!.get()
    }
    const expected = { code: 'invalid-argument', message: refused('minio.example') }
    await expect(attempt(defineProtocol({ ...S3, vendor: 'corp', roleConfigurable: true, oauth }))).rejects.toMatchObject(expected)
    await expect(attempt(variant('aws-role'))).rejects.toMatchObject(expected)
    await expect(attempt(variant('aws-mfa'))).rejects.toMatchObject(expected)
    await expect(attempt(variant('aws-profile'), 'role')).rejects.toMatchObject(expected)
    await expect(attempt({ ...variant('aws-instance'), context: 'http://minio.example/latest/meta-data/iam/security-credentials/' })).rejects.toMatchObject(expected)
    expect(used).toEqual([])
  })

  test('a region cannot name another host', () => {
    const none = layeredOptions({})
    for (const region of ['evil.example/', 'evil.example#', 'a@evil.example:443', 'us-east-1.evil.example', 'EU-WEST-1', '']) {
      for (const service of ['sts', 'kms', 'sso', 'sso-oidc', 'signin'] as const) {
        if (region === '') expect(endpointOf(service, region, none).region).toBe('us-east-1')
        else expect(() => endpointOf(service, region, none), `${service} ${region}`).toThrow(/region/)
      }
    }
  })

  test('the token of the container environment is only sent to the address of that environment', async () => {
    const service = await serve((_seen, res) => { res.end(JSON.stringify({ AccessKeyId: 'ASIAX', SecretAccessKey: 's', Token: 't' })) })
    vi.stubEnv('AWS_CONTAINER_AUTHORIZATION_TOKEN', 'Bearer secret')
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', service.url + '/agent')
    for (const context of [undefined, service.url + '/profile']) {
      const env = authEnv(folder(), {}, { ...variant('aws-container'), ...(context && { context }) })
      await awsLogin(env.host, env.descriptor, env.context).provider({})!.get()
    }
    expect(service.seen.map(s => [s.url, s.headers.authorization])).toEqual([['/agent', 'Bearer secret'], ['/profile', undefined]])
  })

  test('keys of the AWS CLI are not offered to other servers', () => {
    const path = folder({ credentials: `[default]\naws_access_key_id = ${KEYS.username}\naws_secret_access_key = ${KEYS.password}\n` })
    const { descriptor, context } = authEnv(path)
    const login = (hostname: string) => awsLogin(testHost(descriptor, { hostname }), descriptor, context)
    const amazon = [
      's3.amazonaws.com', 'S3.Amazonaws.com', 'bucket.s3.eu-west-1.amazonaws.com', 's3.cn-north-1.amazonaws.com.cn', 's3.eusc-de-east-1.amazonaws.eu', '',
      'bucket.vpce-1a2b3c4d-5e6f.s3.us-east-1.vpce.amazonaws.com', 'reports-123456789012.s3-accesspoint.us-west-2.amazonaws.com', 'cloudfront.amazonaws.com',
    ]
    for (const hostname of amazon) {
      expect(login(hostname).prompt.fields.username!.value, hostname).toBe(KEYS.username)
      expect(login(hostname).complete({ username: 'default' }), hostname).toBe(true)
    }
    // Everybody can rent a machine or a load balancer with such a name.
    const customers = ['ec2-192-0-2-1.compute-1.amazonaws.com', 'ec2-192-0-2-1.eu-west-1.compute.amazonaws.com', 'x-1234.us-east-1.elb.amazonaws.com', 'abc.execute-api.us-east-1.amazonaws.com', 'x.cloudfront.amazonaws.com']
    for (const hostname of ['s3.example.org', 'amazonaws.com.example.org', 'evilamazonaws.com', ...customers]) {
      expect(login(hostname).prompt.fields.username!.value, hostname).toBeUndefined()
      for (const username of ['default', KEYS.username]) expect(login(hostname).complete({ username }), hostname).toBe(false)
    }
  })

  test('errors do not repeat the signed request', async () => {
    const message = `The request signature we calculated does not match the signature you provided.\n\nThe Canonical String for this request should have been\n'POST\n/\n\nx-amz-security-token:SECRETTOKEN\n'`
    const sts = await serve((_seen, res) => { res.writeHead(403).end(fault('SignatureDoesNotMatch', message)) })
    const { host, descriptor, context } = authEnv(folder(), { options: { 's3.sts.endpoint': sts.url, role_arn: ROLE } }, variant('aws-role'))
    await expect(awsLogin(host, descriptor, context).provider({ ...KEYS, sessionToken: 'SECRETTOKEN' })!.get()).rejects.toMatchObject({ code: 'login-failure', message: 'The request signature we calculated does not match the signature you provided.' })
  })
})

test('a provider that refreshes without a new ID token leads to a new sign-in', async () => {
  const jwt = (seconds: number) => `e30.${Buffer.from(JSON.stringify({ sub: 'x', exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')}.c2ln`
  const [old, fresh] = [jwt(-60), jwt(3600)]
  const sts = await serve((seen, res) => {
    if (new URLSearchParams(seen.body).get('WebIdentityToken') !== fresh) res.writeHead(400).end(fault('ExpiredTokenException', 'Token expired'))
    else res.end(grant('ASIAX').replaceAll('AssumeRoleRe', 'AssumeRoleWithWebIdentityRe'))
  })
  const forced: unknown[] = []
  const { host, descriptor, context } = authEnv(folder(), {
    options: { 's3.sts.endpoint': sts.url, role_arn: ROLE },
    oauth: {
      authorize: async (_h, _d, _c, options) => { forced.push(options?.force); return { accessToken: 'a', refreshToken: 'r', idToken: options?.force ? fresh : old } },
      refresh: async (_h, _d, _c, tokens) => ({ ...tokens, accessToken: 'b' }),
    },
  }, defineProtocol({ ...S3, vendor: 'corp', oauth: { authorizationUrl: 'https://idp.example/auth', tokenUrl: 'https://idp.example/token', scopes: ['openid'], redirectUri: 'x:y' } }))
  expect((await awsLogin(host, descriptor, context).provider({})!.get()).accessKeyId).toBe('ASIAX')
  expect(forced).toEqual([undefined, true])
})

describe('a wrong clock', () => {
  /** Accepts signatures within five minutes of its own time, like the real service. */
  const service = (offset: number, code: string) => serve((seen, res) => {
    const now = Date.now() + offset
    res.setHeader('date', new Date(now).toUTCString())
    const signed = Date.parse(String(seen.headers['x-amz-date']).replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'))
    if (Math.abs(signed - now) > 300_000) res.writeHead(403).end(fault(code, 'Signature expired: A is now earlier than B'))
    else res.end(grant('ASIA' + offset, now + 3_600_000))
  })

  test.each([[-3 * 3_600_000, 'SignatureDoesNotMatch'], [2 * 3_600_000, 'RequestExpired'], [-20 * 60_000, 'InvalidSignatureException']])('is corrected with the time of the server (%d ms, %s)', async (offset, code) => {
    const sts = await service(offset, code)
    const { host, descriptor, context } = authEnv(folder(), { options: { 's3.sts.endpoint': sts.url, role_arn: ROLE } }, variant('aws-role'))
    const provider = awsLogin(host, descriptor, context).provider(KEYS)!
    const credentials = await provider.get()
    // Expiry is told in the time of this computer, so that a new role session is not requested with every call.
    expect(Math.abs(credentials.expiresAt! - Date.now() - 3_600_000)).toBeLessThan(5000)
    await provider.get()
    expect(sts.seen).toHaveLength(2)
    // The next login starts with the right time.
    clearSharedProviders()
    await awsLogin(host, descriptor, context).provider(KEYS)!.get()
    expect(sts.seen).toHaveLength(3)
  })

  test('is not suspected when the signature is wrong for other reasons', async () => {
    const sts = await serve((_seen, res) => { res.writeHead(403).end(fault('SignatureDoesNotMatch', 'wrong')) })
    const { host, descriptor, context } = authEnv(folder(), { options: { 's3.sts.endpoint': sts.url, role_arn: ROLE } }, variant('aws-role'))
    await expect(awsLogin(host, descriptor, context).provider(KEYS)!.get()).rejects.toMatchObject({ code: 'login-failure' })
    expect(sts.seen).toHaveLength(1)
  })
})

describe('AWS CLI profiles', () => {
  test('keys changed in the file are used by the next login', async () => {
    const text = (id: string) => `[work]\naws_access_key_id = ${id}\naws_secret_access_key = s\n`
    const path = folder({ credentials: text('AKIAOLD'), config: `[profile role]\nrole_arn = ${ROLE}\nsource_profile = work\n` })
    const sts = await serve((seen, res) => { res.end(grant('ASIA-' + /Credential=(\w+)/.exec(seen.headers.authorization!)![1])) })
    const { host, descriptor, context } = authEnv(path, { options: { 's3.sts.endpoint': sts.url } }, variant('aws-profile'))
    const get = async (username: string) => (await awsLogin(host, descriptor, context).provider({ username })!.get()).accessKeyId
    expect([await get('work'), await get('role'), await get('role')]).toEqual(['AKIAOLD', 'ASIA-AKIAOLD', 'ASIA-AKIAOLD'])
    expect(sts.seen).toHaveLength(1)
    writeFileSync(join(path, 'credentials'), text('AKIANEW'))
    expect([await get('work'), await get('role')]).toEqual(['AKIANEW', 'ASIA-AKIANEW'])
  })

  test.skipIf(!hasPython)('a source profile with keys and a role lends its keys, as for botocore', async () => {
    const other = 'arn:aws:iam::123456789012:role/other'
    const path = folder({ config: `[profile outer]\nrole_arn = ${ROLE}\nsource_profile = inner\nregion = us-east-1\n[profile inner]\nrole_arn = ${other}\nsource_profile = base\naws_access_key_id = AKIAINNER\naws_secret_access_key = s\n[profile base]\naws_access_key_id = AKIABASE\naws_secret_access_key = s\n` })
    const sts = await serve((_seen, res) => { res.end(grant('ASIAX')) })
    const calls = () => sts.seen.splice(0).map(s => [/Credential=(\w+)/.exec(s.headers.authorization!)![1], new URLSearchParams(s.body).get('RoleArn')])
    const home = dirname(path)
    await promisify(execFile)(PYTHON, ['-c', `import boto3\nprint(boto3.Session(profile_name='outer').get_credentials().get_frozen_credentials().access_key)`], { env: { ...process.env, HOME: home, USERPROFILE: home, AWS_ENDPOINT_URL_STS: sts.url } })
    const theirs = calls()
    const { host, descriptor, context } = authEnv(path, { options: { 's3.sts.endpoint': sts.url } }, variant('aws-profile'))
    await awsLogin(host, descriptor, context).provider({ username: 'outer' })!.get()
    expect(theirs).toEqual([['AKIAINNER', ROLE]])
    expect(calls()).toEqual(theirs)
  })

  test('cancelling ends the credential process, not only its shell', async () => {
    const path = folder()
    const pidFile = join(path, 'pid')
    writeFileSync(join(path, 'helper.cjs'), `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 20000)`)
    writeFileSync(join(path, 'config'), `[profile p]\ncredential_process = "${process.execPath}" "${join(path, 'helper.cjs')}"\n`)
    const { host, descriptor, context } = authEnv(path, {}, variant('aws-profile'))
    const abort = new AbortController()
    const pending = awsLogin(host, descriptor, context).provider({ username: 'p' })!.get(abort.signal)
    await vi.waitFor(() => { if (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8')) throw new Error('not started') }, 10_000)
    abort.abort()
    await expect(pending).rejects.toMatchObject({ code: 'canceled' })
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow() }, 5000)
  })
})
