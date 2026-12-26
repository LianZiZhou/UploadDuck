import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { awsLogin, clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { authEnv, awsFolder, variant } from './support/env.ts'
import { loadModel, serveQuery } from './support/model.ts'
import type { MockService } from './support/model.ts'
import { hasPython } from './support/python.ts'

const ROLE = 'arn:aws:iam::123456789012:role/admin'
const DEVICE = 'arn:aws:iam::123456789012:mfa/alice'
const KEYS = { username: 'AKIAIOSFODNN7EXAMPLE', password: 'secret' }

// moto does not evaluate MFA parameters. Messages are those of the real service.
describe.skipIf(!hasPython)('multi-factor authentication', () => {
  let sts: MockService
  let issued = 0
  const used = new Set<string>()
  beforeAll(async () => {
    sts = await serveQuery(loadModel('sts', '2011-06-15'), ({ operation, input }) => {
      if (operation === 'GetCallerIdentity') return { result: '<Arn>arn:aws:iam::123456789012:user/team/alice</Arn><UserId>AIDA</UserId><Account>123456789012</Account>' }
      const denied = (message: string) => ({ status: 403, code: 'AccessDenied', message })
      if (!input.TokenCode) return denied(`User: arn:aws:iam::123456789012:user/alice is not authorized to perform: sts:AssumeRole on resource: ${ROLE}`)
      if (input.SerialNumber !== DEVICE || !input.TokenCode.startsWith('1') || used.has(input.TokenCode)) return denied('MultiFactorAuthentication failed with invalid MFA one time pass code. ')
      used.add(input.TokenCode)
      return { result: `<Credentials><AccessKeyId>ASIA${++issued}</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials>` }
    })
  })
  afterAll(() => sts?.stop())
  const folder = awsFolder({ config: `[profile admin]\nrole_arn = ${ROLE}\nsource_profile = alice\nmfa_serial = ${DEVICE}\nduration_seconds = 900\nexternal_id = x1\n`, credentials: '[alice]\naws_access_key_id = AKIA\naws_secret_access_key = s\n' })
  afterAll(() => folder.remove())
  beforeEach(() => { clearSharedProviders(); used.clear(); sts.calls.length = 0 })
  afterEach(() => { expect(sts.problems).toEqual([]) })

  test('asks again after a wrong code, once for parallel sessions', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': sts.url }, answers: [{ password: '000 000' }, { password: '123 456' }] }, variant('aws-profile'))
    const providers = Array.from({ length: 5 }, () => awsLogin(host, descriptor, context).provider({ username: 'admin' })!)
    const all = await Promise.all(providers.map(p => p.get()))
    expect(new Set(all).size).toBe(1)
    expect(context.prompts).toHaveLength(2)
    expect(context.prompts[0]!.fields).toEqual({ password: { label: 'MFA Authentication Code', secret: false } })
    expect(context.prompts[1]!.reason).toContain('invalid MFA one time pass code')
    expect(sts.calls.at(-1)!.input).toMatchObject({ RoleArn: ROLE, SerialNumber: DEVICE, TokenCode: '123456', DurationSeconds: '900', ExternalId: 'x1' })
  })

  test('offers MFA when a role denies access without it, suggesting the device of the user', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': sts.url, role_arn: ROLE }, answers: [{ username: DEVICE, password: '111111' }] }, variant('aws-role'))
    await awsLogin(host, descriptor, context).provider(KEYS)!.get()
    expect(context.prompts[0]!.fields.username).toEqual({ label: 'MFA Device Identifier', value: DEVICE })
    expect(host.custom).toEqual({ mfa_serial: DEVICE })
  })

  test('dismissing that offer reports why access was denied', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': sts.url, role_arn: ROLE } }, variant('aws-role'))
    await expect(awsLogin(host, descriptor, context).provider(KEYS)!.get()).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('not authorized to perform: sts:AssumeRole') })
  })

  test('asks again whatever the words of the rejection are, and not for codes that cannot be right', async () => {
    const messages = ['MultiFactorAuthentication failed, unable to validate MFA code. Please verify your MFA serial number is valid and associated with this user.', 'Etwas ganz anderes']
    const service = await serveQuery(loadModel('sts', '2011-06-15'), ({ input }) => messages.length ? { status: 403, code: 'AccessDenied', message: messages.shift()! }
      : { result: `<Credentials><AccessKeyId>${input.TokenCode}</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials>` })
    try {
      const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': service.url }, answers: ['111111', '12345', 'abcdef', '222222', '333333'].map(password => ({ password })) }, variant('aws-profile'))
      expect((await awsLogin(host, descriptor, context).provider({ username: 'admin' })!.get()).accessKeyId).toBe('333333')
      expect(context.prompts.map(p => p.reason.slice(0, 20))).toEqual(['Enter the current cod', 'MultiFactorAuthentic', 'The code of an MFA d', 'The code of an MFA d', 'Etwas ganz anderes'].map(r => r.slice(0, 20)))
      expect(service.calls).toHaveLength(3)
      expect(service.problems).toEqual([])
    } finally { await service.stop() }
  })

  test('a connection profile with role and MFA assumes the role', async () => {
    const profile = { ...variant('aws-role'), authorization: 'AWS4', vendor: 'corp', properties: { 's3.mfa.configurable': 'true', role_arn: ROLE, mfa_serial: DEVICE } }
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': sts.url, ...profile.properties }, answers: [{ password: '177777' }] }, profile)
    await awsLogin(host, descriptor, context).provider(KEYS)!.get()
    expect(sts.calls.map(c => [c.operation, c.input.RoleArn, c.input.SerialNumber])).toEqual([['AssumeRole', ROLE, DEVICE]])
  })

  test('GetSessionToken', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': sts.url }, answers: [{ username: DEVICE, password: '122222' }] }, variant('aws-mfa'))
    const c = await awsLogin(host, descriptor, context).provider(KEYS)!.get()
    expect(c.sessionToken).toBe('t')
    expect(sts.calls.map(call => call.operation)).toEqual(['GetCallerIdentity', 'GetSessionToken'])
  })

  test('cancelling the prompt cancels the login', async () => {
    const { host, descriptor, context } = authEnv(folder.path, { options: { 's3.sts.endpoint': sts.url } }, variant('aws-profile'))
    await expect(awsLogin(host, descriptor, context).provider({ username: 'admin' })!.get()).rejects.toMatchObject({ code: 'login-canceled' })
  })
})
