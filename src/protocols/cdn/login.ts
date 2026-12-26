import type { Credentials, Host, LoginPrompt, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'
import { awsLogin } from '../s3/auth/index.ts'
import type { AwsCredentialsProvider } from '../s3/types.ts'
import { CloudFront } from './cloudfront.ts'
import { KeyCdn } from './keycdn.ts'

/**
 * CDN accounts differ from the login of the server they distribute. They are asked for and stored under a host of their
 * own; only the user name is kept in the bookmark.
 */
function account(bookmark: Host, hostname: string, key: string): Host {
  const username = bookmark.custom?.[key]
  return { uuid: `cdn-${bookmark.uuid}`, protocol: 's3', hostname, port: 443, ...(username && { username }) }
}

async function signIn<T>(context: SessionContext, host: Host, descriptor: ProtocolDescriptor, prompt: LoginPrompt, complete: (c: Credentials) => boolean, attempt: (c: Credentials) => Promise<T>): Promise<T> {
  const { login } = context
  let credentials = await login.stored(host, descriptor)
  let { reason } = prompt
  for (let ready = complete(credentials); ; ready = false) {
    if (!ready) credentials = await login.prompt(host, descriptor, { ...prompt, reason })
    try {
      if (!complete(credentials)) throw new BackendError('login-failure', prompt.reason)
      const result = await attempt(credentials)
      await login.succeeded(host, descriptor, credentials)
      return result
    } catch (e) {
      const error = toBackendError(e)
      if (error.code !== 'login-failure') throw error
      if (ready) await login.rejected?.(host, descriptor)
      reason = error.message
    }
  }
}

const AWS = defineProtocol({ id: 's3', name: 'CloudFront', description: 'Amazon CloudFront', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 'cloudfront.amazonaws.com' })
const KEYCDN = defineProtocol({ id: 's3', name: 'KeyCDN', description: 'KeyCDN', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 'api.keycdn.com', usernameConfigurable: false })

/** Access key (or AWS CLI profile) for CloudFront, verified with `probe`. */
export async function cloudFrontAccount(bookmark: Host, context: SessionContext, probe: (cdn: CloudFront) => Promise<unknown>): Promise<CloudFront> {
  const key = 'cloudfront.username'
  const host = account(bookmark, 'cloudfront.amazonaws.com', key)
  const aws = awsLogin(host, AWS, context)
  const reason = 'Enter an AWS access key that may manage Amazon CloudFront.'
  return signIn(context, host, AWS, { ...aws.prompt, reason }, c => !!c.username && aws.complete(c), async credentials => {
    const cdn = new CloudFront(context, aws.provider(credentials) as AwsCredentialsProvider)
    await probe(cdn)
    if (credentials.username) bookmark.custom = { ...bookmark.custom, [key]: credentials.username }
    return cdn
  })
}

export async function keyCdnAccount(bookmark: Host, context: SessionContext, probe: (cdn: KeyCdn) => Promise<unknown>): Promise<KeyCdn> {
  const host = { ...account(bookmark, 'api.keycdn.com', 'keycdn.username'), username: 'api' }
  const prompt: LoginPrompt = { title: 'KeyCDN', reason: 'Enter the API key of your KeyCDN account.', fields: { password: { label: 'API Key', secret: true }, save: true } }
  return signIn(context, host, KEYCDN, prompt, c => !!c.password, async credentials => {
    const cdn = new KeyCdn(context, credentials.password!.trim())
    try { await probe(cdn) } catch (e) { cdn.close(); throw e }
    return cdn
  })
}
