import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import { redact } from '../../core/net/http.ts'
import { child, parseXml, textOf } from '../../core/net/xml.ts'

const REASONS: Record<string, BackendErrorCode> = {
  // JSON API
  rateLimitExceeded: 'retriable', userRateLimitExceeded: 'retriable', backendError: 'retriable', internalError: 'retriable',
  quotaExceeded: 'quota-exceeded', objectUnderActiveHold: 'locked', retentionPolicyNotMet: 'locked', orgPolicyConstraintFailed: 'access-denied',
  // XML API
  BadDigest: 'checksum-mismatch', ObjectUnderActiveHold: 'locked', RetentionPolicyNotMet: 'locked',
}

/** Machine readable reason of an API error: `reason` of the JSON API, `Code` of the XML API. */
export function reasonOf(e: unknown): string | undefined {
  return e instanceof BackendError ? (e.cause as { reason?: string } | undefined)?.reason : undefined
}

function parse(body: string): { message?: string | undefined; reason?: string | undefined } {
  try {
    if (body.startsWith('{')) {
      const { error } = JSON.parse(body) as { error?: { message?: string; errors?: { reason?: string }[] } }
      return { message: error?.message, reason: error?.errors?.[0]?.reason }
    }
    if (body.startsWith('<?xml')) {
      const root = parseXml(body)
      const error = root.name === 'Error' ? root : child(root, 'Error')
      return { message: [textOf(error, 'Message'), textOf(error, 'Details')].filter(Boolean).join(' '), reason: textOf(error, 'Code') }
    }
  } catch { /* cut off, or not what it seems to be */ }
  // Media downloads fail with one line of plain text, front ends with an HTML page.
  return body.length < 500 && !body.includes('<') ? { message: body.trim() } : {}
}

export function storageError(status: number, body: string, retryAfter?: string): BackendError {
  const { message, reason } = parse(body.trimStart())
  const seconds = Number(retryAfter || NaN)
  let code = REASONS[reason ?? ''] ?? httpStatusToCode(status)
  if (status === 400 && /doesn't match calculated/.test(message ?? '')) code = 'checksum-mismatch'
  if (status === 412 && /public access prevention|constraint/i.test(message ?? '')) code = 'access-denied'
  // Messages can quote the request, and the address of an upload session is as good as a password.
  return new BackendError(code, message ? redact(message) : `Google Cloud Storage replied with status ${status}`, {
    status, ...(reason && { cause: { reason } }), ...(Number.isFinite(seconds) && { retryAfter: Math.min(seconds * 1000, 120_000) }),
  })
}

export function isThrottled(e: BackendError): boolean { return e.status === 429 || (e.code === 'retriable' && /RateLimitExceeded$/i.test(reasonOf(e) ?? '')) }
/** The token was issued for other permissions, or the user did not grant all of them. */
export function lacksScope(e: BackendError): boolean { return e.status === 403 && /insufficient authentication scopes/i.test(e.message) }
/** The bucket charges the caller, who has not named a project. */
export function needsUserProject(e: BackendError): boolean {
  return e.status === 400 && (/^userProjectMissing$/i.test(reasonOf(e) ?? '') || /requester pays bucket but no user project/i.test(e.message))
}
/** The bucket has access control lists disabled. */
export function isUniformAccess(e: BackendError): boolean { return e.status === 400 && /uniform bucket-level access|bucket policy only/i.test(e.message) }
