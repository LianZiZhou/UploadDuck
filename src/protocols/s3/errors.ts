import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode, BackendErrorOptions } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { parseXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'

export interface S3ErrorDetails {
  /** `Code` of the error document, e.g. `NoSuchKey`; empty when the answer had none (HEAD). */
  s3Code: string
  /** Region the bucket is really in. */
  region?: string
  /** Host name to use instead. */
  endpoint?: string
  location?: string
  /** Epoch ms of the server clock. */
  serverTime?: number
}

/** Keeps the parts of an S3 error that decide about corrections (region, clock, endpoint). */
export class S3Error extends BackendError {
  readonly s3: S3ErrorDetails
  constructor(code: BackendErrorCode, message: string | undefined, s3: S3ErrorDetails, options?: BackendErrorOptions) {
    super(code, message, options)
    this.s3 = s3
  }
}

/** True for an S3 error with one of the given codes. */
export function hasCode(e: unknown, ...codes: string[]): e is S3Error { return e instanceof S3Error && codes.includes(e.s3.s3Code) }

/** Error codes whose meaning differs from what the HTTP status suggests. */
const CODES: Record<string, BackendErrorCode> = {}
const define = (code: BackendErrorCode, names: string): void => { for (const n of names.split(' ')) CODES[n] = code }
define('login-failure', 'InvalidAccessKeyId SignatureDoesNotMatch InvalidSecurity CredentialsNotSupported InvalidClientTokenId UnrecognizedClientException AuthFailure MissingSecurityHeader MissingAuthenticationToken')
define('expired-token', 'ExpiredToken ExpiredTokenException TokenRefreshRequired InvalidToken')
define('access-denied', 'AccessDenied AccountProblem AllAccessDisabled NotSignedUp InvalidPayer UnauthorizedAccess CrossLocationLoggingProhibited KMS.DisabledException KMS.AccessDeniedException')
define('not-found', 'NoSuchBucket NoSuchKey NoSuchVersion NoSuchUpload NotFound NoSuchLifecycleConfiguration NoSuchTagSet ServerSideEncryptionConfigurationNotFoundError OwnershipControlsNotFoundError NoSuchWebsiteConfiguration NoSuchBucketPolicy ObjectLockConfigurationNotFoundError KMS.NotFoundException')
define('conflict', 'BucketAlreadyExists BucketAlreadyOwnedByYou BucketNotEmpty OperationAborted InvalidBucketState RestoreAlreadyInProgress ObjectAlreadyInActiveTierError PreconditionFailed ConditionalRequestConflict')
define('retriable', 'SlowDown InternalError ServiceUnavailable RequestTimeout Throttling ThrottlingException TooManyRequests RequestLimitExceeded BandwidthLimitExceeded Busy IncompleteBody GlacierExpeditedRetrievalNotAvailable')
define('checksum-mismatch', 'BadDigest XAmzContentSHA256Mismatch XAmzContentChecksumMismatch ContentSHA256Mismatch')
define('quota-exceeded', 'QuotaExceeded TooManyBuckets ServiceQuotaExceededException XMinioStorageFull XMinioAdminBucketQuotaExceeded')
define('invalid-filename', 'InvalidBucketName KeyTooLongError KeyTooLong InvalidURI XMinioInvalidObjectName')
define('unsupported', 'MethodNotAllowed NotImplemented AccessControlListNotSupported InvalidObjectState')
define('interoperability', 'PermanentRedirect TemporaryRedirect Redirect AuthorizationHeaderMalformed RequestTimeTooSkewed')
define('invalid-argument', 'EntityTooLarge EntityTooSmall IllegalLocationConstraintException InvalidStorageClass InvalidRequest InvalidArgument InvalidPart InvalidPartOrder MalformedXML MalformedACLError UnresolvableGrantByEmailAddress AmbiguousGrantByEmailAddress InvalidTargetBucketForLogging InvalidDigest')

/** Hints for codes whose server message does not tell what to do. */
const HINTS: Record<string, string> = {
  InvalidObjectState: 'The operation is not valid for the storage class of the object. Restore the file first.',
  RequestTimeTooSkewed: 'The clock of this computer differs too much from the time of the server.',
  AccessControlListNotSupported: 'The bucket does not allow ACLs. Enable them in the Object Ownership settings of the bucket or use the default ACL None.',
}

function errorCode(s3Code: string, status: number, message: string): BackendErrorCode {
  if (s3Code === 'AccessDenied' && /object[- ]lock|\bWORM\b/i.test(message)) return 'locked'
  return CODES[s3Code] ?? (s3Code.startsWith('NoSuch') ? 'not-found' : status >= 300 && status < 400 ? 'interoperability' : httpStatusToCode(status))
}

function parseBody(body: Uint8Array): XmlNode | undefined {
  if (!Buffer.from(body.buffer, body.byteOffset, body.byteLength).includes('<')) return undefined
  try { return parseXml(body) } catch { return undefined }
}

function retryAfter(response: HttpResponse): number | undefined {
  const value = response.header('retry-after')
  if (value === undefined) return undefined
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 120_000) : undefined
}

/** Builds the error of a failed response from its headers and the `<Error>` document, when there is one. */
export function s3Error(response: HttpResponse, body: Uint8Array | XmlNode, path?: string): S3Error {
  const root = body instanceof Uint8Array ? parseBody(body) : body
  const error = root?.name === 'ErrorResponse' ? root.children.find(c => c.name === 'Error') : root
  const s3Code = textOf(error, 'Code') ?? response.header('x-minio-error-code') ?? ''
  const text = textOf(error, 'Message')?.trim() || response.header('x-minio-error-desc')?.replace(/^"|"$/g, '') || ''
  const region = response.header('x-amz-bucket-region') || textOf(error, 'Region')
  const endpoint = textOf(error, 'Endpoint')
  const location = response.header('location')
  const time = Date.parse(textOf(error, 'ServerTime') ?? response.header('date') ?? '')
  const code = errorCode(s3Code, response.status, text)
  const wait = retryAfter(response)
  const message = HINTS[s3Code] ?? (text || (s3Code || code === 'not-found' || code === 'access-denied' ? s3Code : `${response.status} ${response.statusText}`.trim()))
  return new S3Error(code, message, {
    s3Code, ...(region && { region }), ...(endpoint && { endpoint }), ...(location && { location }), ...(Number.isFinite(time) && { serverTime: time }),
  }, {
    status: response.status, ...(path !== undefined && { path }), ...(wait !== undefined && { retryAfter: wait }),
    ...(s3Code === 'InvalidObjectState' && { title: 'File is archived' }),
  })
}
