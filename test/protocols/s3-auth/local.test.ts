import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { authMode, awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { awsDescriptors } from '../../../src/protocols/s3/auth/descriptors.ts'
import { endpointOf } from '../../../src/protocols/s3/auth/endpoints.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { S3, authEnv, awsFolder, variant } from './support/env.ts'

const cleanup: (() => unknown)[] = []
beforeEach(() => clearSharedProviders())
afterEach(async () => { vi.unstubAllEnvs(); for (const c of cleanup.splice(0)) await c() })
function folder(files?: { config?: string; credentials?: string }): string { const f = awsFolder(files); cleanup.push(f.remove); return f.path }
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanup.push(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() }))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const CREDENTIALS = JSON.stringify({ Code: 'Success', Type: 'AWS-HMAC', AccessKeyId: 'ASIAROLE', SecretAccessKey: 's', Token: 't', Expiration: '2099-01-01T00:00:00Z' })

describe('EC2 instance metadata', () => {
  const FOLDER = '/latest/meta-data/iam/security-credentials/'
  /** Behaves like the documented service; version 1 can be switched off as on current instances. */
  const metadata = (version: 1 | 2, log: string[] = []) => serve((req, res) => {
    log.push(`${req.method} ${req.url}`)
    const end = (status: number, body = '') => { res.writeHead(status).end(body) }
    if (req.url === '/latest/api/token') {
      if (version === 1) return end(404)
      return req.method === 'PUT' && req.headers['x-aws-ec2-metadata-token-ttl-seconds'] === '21600' ? end(200, 'TOKEN') : end(400)
    }
    if (version === 2 && req.headers['x-aws-ec2-metadata-token'] !== 'TOKEN') return end(401)
    if (req.url === FOLDER) return end(200, 's3access')
    if (req.url === FOLDER + 's3access') return end(200, CREDENTIALS)
    if (req.url === '/latest/meta-data/placement/region') return end(200, 'ap-southeast-2')
    end(404)
  })
  const login = (context: string) => { const env = authEnv(folder(), {}, { ...variant('aws-instance'), context }); return awsLogin(env.host, env.descriptor, env.context).provider({})! }

  test('version 2 with the role found on the instance', async () => {
    const log: string[] = []
    const provider = login(await metadata(2, log) + FOLDER)
    expect(await provider.get()).toEqual({ accessKeyId: 'ASIAROLE', secretAccessKey: 's', sessionToken: 't', expiresAt: Date.UTC(2099, 0) })
    expect(provider.region).toBe('ap-southeast-2')
    expect(log).toEqual(['PUT /latest/api/token', `GET ${FOLDER}`, `GET ${FOLDER}s3access`, 'GET /latest/meta-data/placement/region'])
  })
  test('version 1 and a role named by the connection profile', async () => {
    expect((await login(await metadata(1) + FOLDER + 's3access').get()).accessKeyId).toBe('ASIAROLE')
  })
  test('explains missing roles and unreachable services', async () => {
    await expect(login(await metadata(2) + FOLDER + 'other').get()).rejects.toMatchObject({ code: 'not-found' })
    await expect(login('http://127.0.0.1:9' + FOLDER).get()).rejects.toMatchObject({ message: expect.stringContaining('EC2 instances only') })
  })
})

describe('container credentials', () => {
  const get = () => { const env = authEnv(folder(), {}, variant('aws-container')); return awsLogin(env.host, env.descriptor, env.context).provider({})!.get() }

  test('address and token come from the task environment', async () => {
    const path = folder()
    writeFileSync(join(path, 'token'), 'Bearer abc\n')
    const url = await serve((req, res) => { res.writeHead(req.headers.authorization === 'Bearer abc' && req.url === '/v2/credentials' ? 200 : 403).end(CREDENTIALS) })
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', url + '/v2/credentials')
    vi.stubEnv('AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE', join(path, 'token'))
    expect((await get()).accessKeyId).toBe('ASIAROLE')
  })
  test('is never requested from other hosts without encryption', async () => {
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', 'http://192.0.2.1/credentials')
    await expect(get()).rejects.toMatchObject({ code: 'invalid-argument' })
  })
  test('explains that it needs a container', async () => {
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', '')
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '')
    await expect(get()).rejects.toMatchObject({ code: 'login-failure' })
  })
})

describe('credential_process', () => {
  const run = (script: string, signal?: AbortSignal) => {
    const path = folder()
    writeFileSync(join(path, 'helper.cjs'), script)
    writeFileSync(join(path, 'config'), `[profile p]\ncredential_process = "${process.execPath}" "${join(path, 'helper.cjs')}" --flag\n`)
    const env = authEnv(path, {}, variant('aws-profile'))
    return awsLogin(env.host, env.descriptor, env.context).provider({ username: 'p' })!.get(signal)
  }
  test('version 1 output', async () => {
    const c = await run(`console.log(JSON.stringify({ Version: 1, AccessKeyId: 'ASIAP', SecretAccessKey: process.argv[2], SessionToken: 't', Expiration: '2099-01-01T00:00:00Z' }))`)
    expect(c).toEqual({ accessKeyId: 'ASIAP', secretAccessKey: '--flag', sessionToken: 't', expiresAt: Date.UTC(2099, 0) })
  })
  test('failures never repeat the output', async () => {
    await expect(run(`console.log('SECRET'); console.error('not signed in'); process.exit(3)`)).rejects.toMatchObject({ code: 'login-failure', message: 'The credential process failed: not signed in' })
    await expect(run(`console.log('SECRET {')`)).rejects.toMatchObject({ message: 'The credential process returned invalid JSON.' })
    await expect(run(`console.log('{"Version":2}')`)).rejects.toMatchObject({ code: 'login-failure' })
    await expect(run(`console.log(JSON.stringify({ Version: 1, AccessKeyId: 'A', SecretAccessKey: 'B', Expiration: '2020-01-01T00:00:00Z' }))`)).rejects.toMatchObject({ message: expect.stringContaining('expired') })
  })
  test('can be cancelled', async () => {
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 300)
    await expect(run('setTimeout(() => {}, 8000)', abort.signal)).rejects.toMatchObject({ code: 'canceled' })
  })
})

describe('selection of the credential source', () => {
  test('bundled variants and foreign connection profiles', () => {
    expect(awsDescriptors(S3).map(authMode)).toEqual(['aws-sso', 'aws-console', 'aws-profile', 'aws-role', 'aws-mfa', 'aws-instance', 'aws-container'])
    // The Role ARN field is offered where it has an effect, whatever the base protocol allows.
    expect(awsDescriptors({ ...S3, roleConfigurable: true }).filter(d => d.roleConfigurable).map(authMode)).toEqual(['aws-role'])
    const oauth = { authorizationUrl: 'a', tokenUrl: 'b', scopes: [], redirectUri: 'c' }
    const vendor = 'x'
    expect(authMode(S3)).toBe('aws-keys')
    expect(authMode({ ...S3, vendor, authorization: 'AWS2' })).toBe('aws-keys')
    expect(authMode({ ...S3, vendor, roleConfigurable: true, oauth, authorization: 'AuthorizationCode' })).toBe('aws-web-identity')
    expect(authMode({ ...S3, vendor, roleConfigurable: true })).toBe('aws-role')
    expect(authMode({ ...S3, vendor, properties: { 's3.mfa.configurable': 'true' } })).toBe('aws-mfa')
    expect(authMode({ ...S3, vendor, passwordConfigurable: false })).toBe('aws-profile')
    expect(authMode({ ...S3, vendor, context: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/s3access' })).toBe('aws-instance')
  })

  test('endpoints of all partitions', () => {
    const none = layeredOptions({})
    expect(endpointOf('sts', undefined, none)).toEqual({ url: 'https://sts.amazonaws.com', region: 'us-east-1' })
    expect(endpointOf('sts', 'cn-north-1', none)).toEqual({ url: 'https://sts.cn-north-1.amazonaws.com.cn', region: 'cn-north-1' })
    expect(endpointOf('sso', 'eu-west-1', none).url).toBe('https://portal.sso.eu-west-1.amazonaws.com')
    expect(endpointOf('sso-oidc', 'us-gov-west-1', none).url).toBe('https://oidc.us-gov-west-1.amazonaws.com')
    expect(endpointOf('signin', undefined, none).url).toBe('https://us-east-1.signin.aws.amazon.com')
    expect(endpointOf('signin', 'us-gov-east-1', none).url).toBe('https://us-gov-east-1.signin.amazonaws-us-gov.com')
    expect(endpointOf('cloudfront', 'eu-central-1', none)).toEqual({ url: 'https://cloudfront.amazonaws.com', region: 'us-east-1' })
    expect(endpointOf('cloudfront', 'cn-north-1', none)).toEqual({ url: 'https://cloudfront.cn-northwest-1.amazonaws.com.cn', region: 'cn-northwest-1' })
    expect(endpointOf('sts', 'eu-west-1', layeredOptions({ 's3.sts.endpoint': 'https://sts.amazonaws.com/' }))).toEqual({ url: 'https://sts.amazonaws.com', region: 'us-east-1' })
    expect(endpointOf('sts', 'eu-west-1', layeredOptions({ 's3.sts.endpoint': 'https://minio.example:9000' }))).toEqual({ url: 'https://minio.example:9000', region: 'eu-west-1' })
  })
})
