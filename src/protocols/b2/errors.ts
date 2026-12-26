import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode, BackendErrorOptions } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'

/** Keeps the error identifier of B2, because the HTTP status is ambiguous (e.g. 400 for a missing file). */
export class B2Error extends BackendError {
  /** E.g. `expired_auth_token`. */
  readonly reason: string
  constructor(code: BackendErrorCode, message: string, reason: string, options: BackendErrorOptions) {
    super(code, message, options)
    this.reason = reason
  }
}

const CODES: Record<string, BackendErrorCode> = {
  bad_auth_token: 'expired-token', expired_auth_token: 'expired-token',
  unauthorized: 'access-denied', access_denied: 'access-denied', unsupported: 'unsupported',
  cap_exceeded: 'quota-exceeded', storage_cap_exceeded: 'quota-exceeded', transaction_cap_exceeded: 'quota-exceeded', download_cap_exceeded: 'quota-exceeded', too_many_buckets: 'quota-exceeded',
  duplicate_bucket_name: 'conflict', cannot_delete_non_empty_bucket: 'conflict',
  bad_bucket_id: 'not-found', invalid_bucket_id: 'not-found', file_not_present: 'not-found', no_such_file: 'not-found', not_found: 'not-found',
  invalid_bucket_name: 'invalid-filename', auth_token_limit: 'retriable',
}

export function parseError(body: Buffer): { code: string; message: string } | undefined {
  try {
    const { code, message } = JSON.parse(body.toString('utf8')) as { code?: unknown; message?: unknown }
    return typeof code === 'string' ? { code, message: typeof message === 'string' ? message : '' } : undefined
  } catch { return undefined }
}

/** Undefined for bodies that do not come from B2 (proxies, load balancers). */
export function mapError(response: HttpResponse, body: Buffer): BackendError | undefined {
  const error = parseError(body)
  if (!error) return undefined
  const { status } = response
  const seconds = Number(response.header('retry-after') ?? NaN)
  return new B2Error(classify(status, error), error.message || `Server replied ${error.code}`, error.code, {
    status, ...(seconds >= 0 && { retryAfter: Math.min(seconds, 120) * 1000 }),
  })
}

function classify(status: number, { code, message }: { code: string; message: string }): BackendErrorCode {
  const known = CODES[code]
  if (known) return known
  if (status === 401) return 'access-denied'
  if (status === 400 && /(sha1|checksum).*match/i.test(message)) return 'checksum-mismatch'
  if (status === 400 && /file ?name/i.test(message)) return 'invalid-filename'
  return httpStatusToCode(status)
}
