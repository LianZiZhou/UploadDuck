import { isIP } from 'node:net'
import { BackendError } from '../../../core/errors.ts'
import { untilAborted } from '../../../core/session/gate.ts'
import { parseEndpoint } from '../endpoints.ts'
import { endpointOf } from './endpoints.ts'
import type { AuthEnv } from './types.ts'

/** Origin of credentials that the user did not enter for the connection. `question` gets the name of the server. */
export interface Source { id: string; question: (server: string) => string }

export const profileSource = (name: string): Source => ({
  id: `profile ${name}`,
  question: server => `${server} does not belong to Amazon Web Services. Sign in there with the AWS profile ${name}? Only agree if you know who operates this server.`,
})
export const INSTANCE: Source = { id: 'instance', question: server => `${server} does not belong to Amazon Web Services. Sign in there with the IAM role of this EC2 instance? Only agree if you know who operates this server.` }
export const CONTAINER: Source = { id: 'container', question: server => `${server} does not belong to Amazon Web Services. Sign in there with the IAM role of this container? Only agree if you know who operates this server.` }
export const IDENTITY_CENTER: Source = { id: 'identity center', question: server => `${server} does not belong to Amazon Web Services. Sign in there with your account of the IAM Identity Center? Only agree if you know who operates this server.` }
export const CONSOLE: Source = { id: 'console', question: server => `${server} does not belong to Amazon Web Services. Sign in there with your account of the AWS console? Only agree if you know who operates this server.` }

/** The server that requests of the connection reach. */
function serverOf({ host, descriptor }: AuthEnv): { url: URL | null; amazon: boolean } {
  const { hostname, port, secure, aws } = parseEndpoint(host, descriptor)
  const url = URL.parse(`${secure ? 'https' : 'http'}://${isIP(hostname) === 6 ? `[${hostname}]` : hostname}:${port}`)
  // `evil.example#.s3.amazonaws.com` ends like a name of Amazon, but leads to somebody else.
  return { url, amazon: url?.hostname === hostname && (aws || hostname === 'cloudfront.amazonaws.com') }
}
export function isAmazon(env: AuthEnv): boolean { return serverOf(env).amazon }

/** A token service named by a connection profile or the preferences, unless it is one of Amazon. Rejects an unencrypted one. */
function foreignTokenService({ context }: AuthEnv): URL | undefined {
  const url = new URL(endpointOf('sts', undefined, context.options).url)
  return /^sts(-fips)?(\.[a-z]+(-[a-z]+)+-\d+)?\.(amazonaws\.(com|com\.cn|eu)|api\.aws)$/.test(url.hostname) ? undefined : url
}

/** Agreed on since the start of the program. The preferences of the user keep an answer longer, bookmarks never do. */
const agreed = new Set<string>()
export function forgetConsent(): void { agreed.clear() }

/**
 * To be called before anything is signed or sent with credentials from `source`. A bookmark of somebody else can name a server
 * and a profile, so the user has to agree when the server is not one of Amazon. `tokens`: the token service is used, too.
 */
export async function confirmServers(env: AuthEnv, source: Source, tokens: boolean, signal: AbortSignal): Promise<void> {
  const { url, amazon } = serverOf(env)
  if (!url) throw new BackendError('invalid-argument', `${env.host.hostname} is not a valid server name.`)
  for (const server of [amazon ? undefined : url, tokens ? foreignTokenService(env) : undefined]) {
    if (!server) continue
    // Encoded, so that no other pair of server and source leads to the same name.
    const key = `s3.credentials.confirm.${encodeURIComponent(server.origin)}/${encodeURIComponent(source.id)}`
    if (agreed.has(key)) continue
    const yes = await untilAborted(env.context.login.confirm('Use AWS credentials', source.question(server.host), { ok: 'Sign In', cautious: true, suppressKey: key }), signal)
    if (!yes) throw new BackendError('login-canceled', `The AWS credentials were not sent to ${server.host}.`)
    agreed.add(key)
  }
}
