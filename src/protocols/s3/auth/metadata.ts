import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { BackendError, toBackendError } from '../../../core/errors.ts'
import { createConnector } from '../../../core/net/connector.ts'
import { HttpClient } from '../../../core/net/http.ts'
import type { HttpResponse } from '../../../core/net/http.ts'
import { isLoopback } from '../../../core/proxy/rules.ts'
import { learnTime, localTime } from './clock.ts'
import { unencrypted } from './endpoints.ts'
import type { Loaded } from './provider.ts'
import type { AuthEnv } from './types.ts'

const INSTANCE = 'http://169.254.169.254/latest/meta-data/iam/security-credentials/'
/** The service has no encryption, but its packets do not leave the instance. */
const INSTANCE_HOSTS = new Set(['169.254.169.254', '[fd00:ec2::254]'])
const TIMEOUT = 3000

interface RoleCredentials { Code?: string; Message?: string; AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string }

/** Link-local services are never reached through a proxy. */
async function withClient<T>(env: AuthEnv, fn: (http: HttpClient) => Promise<T>): Promise<T> {
  const http = new HttpClient({ context: { ...env.context, connector: createConnector({ trust: env.context.trust, timeout: TIMEOUT }) } })
  try { return await fn(http) } finally { http.close() }
}

async function parse(response: HttpResponse): Promise<Loaded['credentials']> {
  learnTime(response)
  const c = await response.json<RoleCredentials | undefined>()
  if (!c?.AccessKeyId || !c.SecretAccessKey) throw new BackendError('login-failure', c?.Message ?? 'The metadata service returned no credentials.')
  const expiresAt = localTime(Date.parse(c.Expiration ?? ''), response.url)
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, ...(c.Token && { sessionToken: c.Token }), ...(Number.isFinite(expiresAt) && { expiresAt }) }
}

/** Role credentials of an EC2 instance (IMDSv2, falling back to version 1). `url` may name the role as last segment. */
export function instanceCredentials(env: AuthEnv, url: string | undefined, signal?: AbortSignal): Promise<Loaded> {
  return withClient(env, async http => {
    const base = new URL(url || INSTANCE)
    if (base.protocol !== 'https:' && !INSTANCE_HOSTS.has(base.hostname) && !isLoopback(base.hostname)) throw unencrypted(base.host)
    // The answer of another server must not be taken for credentials.
    const common = { timeout: TIMEOUT, retries: 1, redirect: 'manual' as const, ...(signal && { signal }) }
    let token: string | undefined
    try {
      const r = await http.request({ ...common, method: 'PUT', url: new URL('/latest/api/token', base), headers: { 'x-aws-ec2-metadata-token-ttl-seconds': 21600 }, allow: [403, 404, 405] })
      if (r.ok) token = (await r.text()).trim()
      else await r.discard()
    } catch (e) {
      if (signal?.aborted) throw e
      throw new BackendError(toBackendError(e).code, 'The EC2 instance metadata service cannot be reached. This connection works on EC2 instances only.', { cause: e })
    }
    const get = (path: string | URL) => http.request({ ...common, url: new URL(path, base), headers: { 'x-aws-ec2-metadata-token': token } })
    const folder = base.pathname.endsWith('/') || base.pathname.endsWith('/security-credentials')
    let target = base.href
    if (folder) {
      const role = await get(base).then(r => r.text()).catch(e => { throw toBackendError(e).code === 'not-found' ? new BackendError('login-failure', 'No IAM role is attached to this EC2 instance.') : e })
      target = base.href.replace(/\/?$/, '/') + encodeURIComponent(role.trim().split('\n')[0]!)
    }
    const credentials = await parse(await get(target))
    const region = await get('/latest/meta-data/placement/region').then(r => r.text(), () => '')
    return { credentials, ...(/^[a-z0-9-]+$/.test(region) && { region }) }
  })
}

const CONTAINER_HOSTS = new Set(['169.254.170.2', '169.254.170.23', 'fd00:ec2::23', 'localhost'])

/** Role credentials of an ECS task or EKS pod. The agent announces its address in the environment, there is no other way to learn it. */
export async function containerCredentials(env: AuthEnv, url: string | undefined, signal?: AbortSignal): Promise<Loaded> {
  const { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: relative, AWS_CONTAINER_CREDENTIALS_FULL_URI: full, AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: file, AWS_CONTAINER_AUTHORIZATION_TOKEN: value } = process.env
  const address = url || (relative ? `http://169.254.170.2${relative}` : full)
  if (!address) throw new BackendError('login-failure', 'No container credentials are available. This connection works in ECS tasks and EKS pods only.')
  const target = new URL(address)
  const host = target.hostname.replace(/^\[|\]$/g, '')
  const local = CONTAINER_HOSTS.has(host) || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))
  if (target.protocol !== 'https:' && !local) throw new BackendError('invalid-argument', `Container credentials are not requested from ${host} without encryption.`)
  // The token belongs to the address in the environment, not to one that a connection profile names.
  const authorization = url ? undefined : file ? (await readFile(file, 'utf8').catch(e => { throw toBackendError(e, { fallback: 'local-io', path: file }) })).trim() : value
  const credentials = await withClient(env, async http => parse(await http.request({
    url: target, headers: { accept: 'application/json', authorization }, timeout: TIMEOUT, retries: 2, redirect: 'manual', ...(signal && { signal }),
  })))
  return { credentials }
}
