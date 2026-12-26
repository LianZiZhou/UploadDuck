import type { BackendErrorCode } from '../../core/errors.ts'
import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { GraphError } from './types.ts'

/** Error codes that say more than the HTTP status. */
const CODES: Record<string, BackendErrorCode> = {
  namealreadyexists: 'conflict', resourcemodified: 'conflict',
  itemnotfound: 'not-found', resourcenotfound: 'not-found',
  accessdenied: 'access-denied', notallowed: 'access-denied', malwaredetected: 'access-denied', authorization_requestdenied: 'access-denied',
  activitylimitreached: 'retriable', toomanyrequests: 'retriable', servicenotavailable: 'retriable',
  quotalimitreached: 'quota-exceeded', insufficientstorage: 'quota-exceeded',
  resourcelocked: 'locked', locked: 'locked', resourcecheckedout: 'locked',
  notsupported: 'unsupported', invalidname: 'invalid-filename', invalidfilename: 'invalid-filename',
  invalidauthenticationtoken: 'login-failure', unauthenticated: 'login-failure',
}

/** The most specific code wins: nested errors refine the outer one. */
function codeOf(error: GraphError | undefined): BackendErrorCode | undefined {
  if (!error) return undefined
  return codeOf(error.innerError ?? error.innererror) ?? CODES[error.code?.toLowerCase() ?? ''] ?? codeOf(error.details?.[0])
}

function retryAfterOf(value: string | undefined): number | undefined {
  if (!value) return undefined
  const ms = /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined
}

/** `status` is undefined for failures reported by the monitor of a long-running operation. */
export function graphError(status: number | undefined, error: GraphError | undefined, retryAfter?: string): BackendError {
  // 509 is the bandwidth limit of SharePoint.
  const fallback = status === undefined ? 'interoperability' : status === 509 ? 'retriable' : httpStatusToCode(status)
  const wait = retryAfterOf(retryAfter)
  const message = error?.message || error?.details?.[0]?.message || (status === undefined ? 'The operation failed on the server' : `The server answered with status ${status}`)
  return new BackendError(codeOf(error) ?? fallback, message, { ...(status !== undefined && { status }), ...(wait !== undefined && { retryAfter: wait }) })
}

export function parseGraphError(body: Buffer): GraphError | undefined {
  try { return (JSON.parse(body.toString('utf8')) as { error?: GraphError } | null)?.error } catch { return undefined }
}

export function isNotFound(e: unknown): boolean { return e instanceof BackendError && e.code === 'not-found' }
export function isDenied(e: unknown): boolean { return e instanceof BackendError && e.code === 'access-denied' }
