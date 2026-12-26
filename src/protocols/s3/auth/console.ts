import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BackendError } from '../../../core/errors.ts'
import { awsCall, awsReasonOf } from './client.ts'
import { browserCode } from './browser.ts'
import { endpointOf } from './endpoints.ts'
import { awsDirectory } from './profiles.ts'
import type { AuthEnv, AwsCredentials } from './types.ts'

/** Public client id AWS documents for tools on the device of the browser. */
const CLIENT_ID = 'arn:aws:signin:::devtools/same-device'

interface SignInResponse { accessToken?: { accessKeyId: string; secretAccessKey: string; sessionToken: string }; expiresIn?: number; refreshToken?: string }

/** Proof of possession for the token endpoint (RFC 9449). */
export function dpopProof(key: KeyObject, url: string, now = Date.now(), id: string = randomUUID()): string {
  const { kty, x, y, crv } = createPublicKey(key).export({ format: 'jwk' })
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const input = `${encode({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty, x, y, crv } })}.${encode({ htm: 'POST', htu: url, iat: Math.floor(now / 1000), jti: id })}`
  return `${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

/**
 * Sign-in with the AWS Management Console identity, the flow of `aws login`. Credentials last up to 15 minutes and are
 * renewed with a refresh token for up to 12 hours. Refresh tokens work once and are bound to `key`, so they stay in memory.
 */
export class ConsoleSignIn {
  #refresh?: { token: string; key: KeyObject }

  async credentials(env: AuthEnv, region: string | undefined, signal?: AbortSignal): Promise<AwsCredentials> {
    const { url } = endpointOf('signin', region, env.context.options)
    if (this.#refresh) {
      const { token, key } = this.#refresh
      try {
        return await this.#token(env, url, key, { grantType: 'refresh_token', refreshToken: token }, signal)
      } catch (e) {
        // Network failures keep the session; a rejected refresh token needs a new sign-in.
        if (!(e instanceof BackendError) || (e.code !== 'access-denied' && e.code !== 'invalid-argument')) throw e
        this.#refresh = undefined
        env.context.log.info('AWS console sign-in has ended', { reason: awsReasonOf(e) })
      }
    }
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
    const { code, codeVerifier, redirectUri } = await browserCode(env, {
      url: `${url}/v1/authorize`, challengeMethod: 'SHA-256', params: { client_id: CLIENT_ID, scope: 'openid' }, ...(signal && { signal }),
    })
    return this.#token(env, url, key, { grantType: 'authorization_code', code, codeVerifier, redirectUri }, signal)
  }

  async #token(env: AuthEnv, endpoint: string, key: KeyObject, grant: Record<string, string>, signal?: AbortSignal): Promise<AwsCredentials> {
    const url = `${endpoint}/v1/token`
    const response = await awsCall(env.context, {
      method: 'POST', url, json: { clientId: CLIENT_ID, ...grant }, headers: { DPoP: dpopProof(key, url) },
      // Codes and refresh tokens are good for one request.
      retries: 0, ...(signal && { signal }),
    }, r => r.json<SignInResponse>())
    const { accessToken, refreshToken, expiresIn = 900 } = response ?? {}
    if (!accessToken?.accessKeyId || !accessToken.secretAccessKey) throw new BackendError('interoperability', 'AWS Sign-In returned no credentials')
    this.#refresh = refreshToken ? { token: refreshToken, key } : undefined
    const { accessKeyId, secretAccessKey, sessionToken } = accessToken
    return { accessKeyId, secretAccessKey, sessionToken, expiresAt: Date.now() + expiresIn * 1000 }
  }
}

/**
 * Credentials left by `aws login` for a `login_session` profile. They are only read: refreshing would use up the refresh
 * token of the AWS CLI.
 */
export async function cachedLogin(env: AuthEnv, session: string): Promise<AwsCredentials | undefined> {
  try {
    const file = join(awsDirectory(env.context.options), 'login', 'cache', createHash('sha256').update(session).digest('hex') + '.json')
    const { accessToken: t } = JSON.parse(await readFile(file, 'utf8')) as { accessToken?: { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: string } }
    const expiresAt = Date.parse(t?.expiresAt ?? '')
    if (!t?.accessKeyId || !t.secretAccessKey || !(expiresAt > Date.now() + 30_000)) return undefined
    return { accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey, sessionToken: t.sessionToken, expiresAt }
  } catch { return undefined }
}
