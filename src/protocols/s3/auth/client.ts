import type { SessionContext } from '../../../core/contracts/context.ts'
import type { BackendErrorCode } from '../../../core/errors.ts'
import { BackendError, httpStatusToCode } from '../../../core/errors.ts'
import { HttpClient } from '../../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../../core/net/http.ts'
import { child, parseXml, textOf } from '../../../core/net/xml.ts'
import { retry } from '../../../core/util/async.ts'
import { signRequest } from '../signer.ts'
import { learnTime, serverTime } from './clock.ts'
import type { AwsCredentials, AwsCredentialsProvider } from './types.ts'
import type { AwsService } from './endpoints.ts'

/** One request to an AWS service other than S3. Unsigned without `credentials`. */
export interface AwsCall extends HttpRequest { sign?: { service: AwsService; region: string; credentials: AwsCredentials } }

export async function awsCall<T>(context: SessionContext, call: AwsCall, read: (response: HttpResponse) => Promise<T>): Promise<T> {
  const { sign, retries = context.options.getNumber('connection.retry', 2), ...request } = call
  let wrongTime = false
  const http = new HttpClient({
    context, mapError: (response, body) => { wrongTime = learnTime(response); return awsError(response, body) },
    ...(sign && { authorize: r => { signRequest(r, { ...sign, date: serverTime(r.url) }) } }),
  })
  const send = async () => {
    // AWS does not redirect API requests, and an answer from elsewhere must not be taken for credentials.
    const response = await http.request({ ...request, redirect: 'manual', retries: 0 })
    learnTime(response)
    return read(response)
  }
  const attempt = async () => {
    try { return await send() } catch (e) {
      // Refused because it was signed with the time of this computer.
      if (!sign || !wrongTime || ![400, 401, 403].includes(Number((e as BackendError).status))) throw e
      return send()
    }
  }
  try {
    const result = await retry<{ value: T } | { expired: BackendError }>(async () => {
      try { return { value: await attempt() } } catch (e) {
        // Worth repeating, but not with the same credentials.
        if (e instanceof BackendError && e.code === 'expired-token') return { expired: e }
        throw e
      }
    }, { retries, ...(request.signal && { signal: request.signal }) })
    if ('expired' in result) throw result.expired
    return result.value
  } finally { http.close() }
}

/** Signs with the credentials of a provider and repeats the call once when they have expired. */
export async function providerCall<T>(context: SessionContext, provider: AwsCredentialsProvider, target: { service: AwsService; region: string }, call: HttpRequest, read: (response: HttpResponse) => Promise<T>): Promise<T> {
  const attempt = async (credentials: AwsCredentials) => awsCall(context, { ...call, sign: { ...target, credentials } }, read)
  const credentials = await provider.get(call.signal)
  try { return await attempt(credentials) } catch (e) {
    if (!(e instanceof BackendError) || e.code !== 'expired-token' || !provider.invalidate) throw e
    provider.invalidate(credentials)
    return attempt(await provider.get(call.signal))
  }
}

const CODES: [RegExp, BackendErrorCode][] = [
  [/^(ExpiredToken|TokenRefreshRequired)/, 'expired-token'],
  [/^RequestExpired/, 'interoperability'],
  [/^(InvalidClientTokenId|SignatureDoesNotMatch|InvalidSignature|IncompleteSignature|InvalidAccessKeyId|UnrecognizedClient|MissingAuthenticationToken|AuthFailure|InvalidToken|Unauthorized)/, 'login-failure'],
  [/^(AccessDenied|OptInRequired|RegionDisabled|NotAuthorized)/, 'access-denied'],
  [/^(Throttl|TooManyRequests|SlowDown|ServiceUnavailable|Internal|PriorRequestNotComplete|RequestLimitExceeded|DependencyTimeout|KMSInternal|IDPCommunicationError|TooManyInvalidationsInProgress)/, 'retriable'],
  [/^(NoSuch|NotFound|ResourceNotFound)/, 'not-found'],
  [/^(PreconditionFailed|InvalidIfMatchVersion|CNAMEAlreadyExists|DistributionAlreadyExists|DistributionNotDisabled)/, 'conflict'],
  [/^TooMany/, 'quota-exceeded'],
]

/** Reads the error formats of the query, REST XML and JSON protocols. The AWS error code is available through `awsCodeOf`. */
export function awsError(response: HttpResponse, body: Buffer): BackendError | undefined {
  const text = body.toString('utf8').trim()
  let code = response.header('x-amzn-errortype')
  let message: string | undefined
  let reason: string | undefined
  if (text.startsWith('<')) {
    try {
      const root = parseXml(text)
      const error = root.name === 'Error' ? root : child(root, 'Error') ?? child(child(root, 'Errors'), 'Error')
      code ??= textOf(error, 'Code')
      message = textOf(error, 'Message')
    } catch { return undefined }
  } else if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>
      const pick = (...keys: string[]) => keys.map(k => json[k]).find((v): v is string => typeof v === 'string')
      code ??= pick('__type', 'code', 'error')
      reason = pick('error')
      message = pick('message', 'Message', 'error_description', 'errorMessage')
    } catch { return undefined }
  }
  // `com.amazonaws.sso#UnauthorizedException:http://...`
  code = code?.split(':')[0]!.split('#').pop()
  if (!code) return undefined
  const kind = CODES.find(([pattern]) => pattern.test(code))?.[1] ?? httpStatusToCode(response.status)
  // A wrong signature is explained with the text that should have been signed, which includes the session token.
  message = message?.replace(/\s*The (Canonical String|String-to-Sign)[^]*/, '').trim()
  // Only codes go into the cause: bodies may repeat tokens of the request.
  return new BackendError(kind, message || code, { status: response.status, cause: { awsCode: code, reason }, ...(kind === 'quota-exceeded' && { title: 'Limit of the service reached' }) })
}

/** AWS error code such as `AccessDenied` of an error created by `awsError`. */
export function awsCodeOf(e: unknown): string | undefined { return detail(e, 'awsCode') }
/** Machine readable sub-code of the sign-in services, e.g. `TOKEN_EXPIRED`. */
export function awsReasonOf(e: unknown): string | undefined { return detail(e, 'reason') }

function detail(e: unknown, key: string): string | undefined {
  const value = (e as { cause?: Record<string, unknown> } | undefined)?.cause?.[key]
  return typeof value === 'string' ? value : undefined
}
