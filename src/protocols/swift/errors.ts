import type { HttpResponse } from '../../core/net/http.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import { BackendError, httpStatusToCode } from '../../core/errors.ts'

/** Message of an error body: Keystone and Rackspace send JSON, Swift short HTML pages or plain text. */
function messageOf(body: Buffer): string {
  const text = body.toString('utf8', 0, 16384).trim()
  if (text.startsWith('{')) {
    try {
      for (const value of Object.values(JSON.parse(text) as Record<string, unknown>)) {
        const message = (value as { message?: unknown } | null)?.message
        if (typeof message === 'string') return message
      }
    } catch { /* not JSON after all */ }
    return ''
  }
  const paragraph = /<p>([\s\S]*?)<\/p>/i.exec(text)?.[1] ?? (/^</.test(text) ? '' : text)
  return paragraph.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 500)
}

/** Failures of the identity service. Rejected and locked accounts lead back to the login prompt. */
export function identityError(response: HttpResponse, body: Buffer): BackendError | undefined {
  const { status } = response
  const message = messageOf(body)
  if (status === 401 || status === 403) return new BackendError('login-failure', message, { status })
  if (status === 413) return new BackendError('retriable', message, { status })
  return message && status < 500 && status !== 429 ? new BackendError(httpStatusToCode(status), message, { status }) : undefined
}

export function storageCode(status: number, message: string): BackendErrorCode {
  switch (status) {
    case 401: return 'access-denied'
    // Quota middleware and the limit for single objects share this status.
    case 413: return /quota/i.test(message) ? 'quota-exceeded' : 'invalid-argument'
    case 422: return 'checksum-mismatch'
    case 498: return 'retriable'
    default: return httpStatusToCode(status)
  }
}

/** Failures of the storage service. Undefined leaves throttling with `Retry-After` to the HTTP client. */
export function storageError(response: HttpResponse, body: Buffer): BackendError | undefined {
  const { status } = response
  if (status === 429 || status >= 500 && status !== 507) return undefined
  const message = messageOf(body)
  return new BackendError(storageCode(status, message), message || `${status} ${response.statusText}`.trim(), { status })
}

/** Sub-request status such as `409 Conflict` in the body of bulk and manifest responses. */
export function statusError(line: string, message: string, path?: string): BackendError {
  const status = Number.parseInt(line, 10) || 0
  return new BackendError(storageCode(status, message), message || line, { status, ...(path !== undefined && { path }) })
}
