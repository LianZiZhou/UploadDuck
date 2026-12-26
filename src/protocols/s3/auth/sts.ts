import type { XmlNode } from '../../../core/net/xml.ts'
import { child, textOf } from '../../../core/net/xml.ts'
import { BackendError } from '../../../core/errors.ts'
import { awsCall, awsCodeOf } from './client.ts'
import { localTime } from './clock.ts'
import { endpointOf } from './endpoints.ts'
import type { AuthEnv, AwsCredentials } from './types.ts'

export interface StsOptions { region?: string; signal?: AbortSignal }
export interface Mfa { serial: string; code: string }
export interface RoleRequest { roleArn?: string; sessionName: string; durationSeconds?: string; externalId?: string; policy?: string }

async function sts(env: AuthEnv, action: string, params: Record<string, string | undefined>, options: StsOptions, credentials?: AwsCredentials): Promise<{ result: XmlNode; url: string }> {
  const { url, region } = endpointOf('sts', options.region, env.context.options)
  const body = new URLSearchParams({ Action: action, Version: '2011-06-15' })
  for (const [k, v] of Object.entries(params)) if (v) body.set(k, v)
  const root = await awsCall(env.context, {
    method: 'POST', url: url + '/', body, ...(options.signal && { signal: options.signal }),
    ...(credentials && { sign: { service: 'sts', region, credentials } }),
  }, r => r.xml())
  const result = child(root, `${action}Result`)
  if (!result) throw new BackendError('interoperability', `Unexpected response to ${action}`)
  return { result, url }
}

function credentialsIn({ result, url }: { result: XmlNode; url: string }): AwsCredentials {
  const node = child(result, 'Credentials')
  const accessKeyId = textOf(node, 'AccessKeyId')
  const secretAccessKey = textOf(node, 'SecretAccessKey')
  if (!accessKeyId || !secretAccessKey) throw new BackendError('interoperability', 'The security token service returned no credentials')
  const sessionToken = textOf(node, 'SessionToken')
  const expiresAt = localTime(Date.parse(textOf(node, 'Expiration') ?? ''), url)
  return { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }), ...(Number.isFinite(expiresAt) && { expiresAt }) }
}

const mfaParams = (mfa?: Mfa) => ({ SerialNumber: mfa?.serial, TokenCode: mfa?.code })
const roleParams = (r: RoleRequest) => ({ RoleArn: r.roleArn, RoleSessionName: r.sessionName, DurationSeconds: r.durationSeconds, ExternalId: r.externalId, Policy: r.policy })

export async function assumeRole(env: AuthEnv, credentials: AwsCredentials, role: RoleRequest, mfa: Mfa | undefined, options: StsOptions): Promise<AwsCredentials> {
  return credentialsIn(await sts(env, 'AssumeRole', { ...roleParams(role), ...mfaParams(mfa) }, options, credentials))
}

export async function getSessionToken(env: AuthEnv, credentials: AwsCredentials, mfa: Mfa | undefined, options: StsOptions & { durationSeconds?: string }): Promise<AwsCredentials> {
  return credentialsIn(await sts(env, 'GetSessionToken', { DurationSeconds: options.durationSeconds, ...mfaParams(mfa) }, options, credentials))
}

export async function assumeRoleWithWebIdentity(env: AuthEnv, token: string, role: RoleRequest, options: StsOptions): Promise<AwsCredentials> {
  return credentialsIn(await sts(env, 'AssumeRoleWithWebIdentity', { ...roleParams(role), WebIdentityToken: token }, options))
}

/** Virtual MFA devices are named after their user by default. Also proves that the access key works before a code is asked for. */
export async function suggestMfaDevice(env: AuthEnv, credentials: AwsCredentials, options: StsOptions): Promise<string | undefined> {
  const arn = textOf((await sts(env, 'GetCallerIdentity', {}, options, credentials)).result, 'Arn') ?? ''
  const [, account, user] = /^(arn:[\w-]+:iam::\d+):user\/(?:.*\/)?([^/]+)$/.exec(arn) ?? []
  return account && `${account}:mfa/${user}`
}

/**
 * The device code was mistyped, reused or has rolled over, or the device does not belong to the user. STS has no code of its
 * own for that. When it denies access for another reason, the user reads it in the next prompt.
 */
export function isMfaRejected(e: unknown): boolean { return awsCodeOf(e) === 'AccessDenied' }

/** Characters permitted in a role session name, 2 to 64 of them. */
export function sessionName(value: string | undefined): string {
  const name = (value ?? '').replace(/[^\w+=,.@-]+/g, '-').slice(0, 64)
  return name.length >= 2 ? name : 'uploadduck'
}
