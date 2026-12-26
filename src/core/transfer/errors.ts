import type { BackendErrorCode } from '../errors.ts'
import { BackendError, toBackendError } from '../errors.ts'

const errno = (e: unknown) => (e as { code?: unknown } | undefined)?.code

/** Failure of the local file system. */
export function localError(e: unknown, path: string): BackendError {
  if (e instanceof BackendError) return e
  const code = errno(e)
  if (code === 'ENOSPC' || code === 'EDQUOT') return new BackendError('local-io', 'Insufficient disk space', { path, status: 'ENOSPC', cause: e })
  return toBackendError(e, { path, fallback: 'local-io' })
}

export function isMissing(e: unknown): boolean {
  return errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR' || (e instanceof BackendError && (e.code === 'not-found' || e.code === 'local-not-found'))
}

/** Failures that every other file of the transfer would run into as well. */
const FATAL = new Set<BackendErrorCode>([
  'login-failure', 'login-canceled', 'expired-token', 'connection-refused', 'resolve-failed', 'host-key-rejected', 'certificate-rejected',
  'ssl-failure', 'proxy-failure', 'quota-exceeded',
])
export function isFatal(e: BackendError): boolean { return FATAL.has(e.code) || (e.code === 'local-io' && e.status === 'ENOSPC') }
