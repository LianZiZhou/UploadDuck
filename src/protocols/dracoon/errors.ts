import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'

/** Error object of the API. `errorCode` identifies the reason, `code` repeats the HTTP status. */
export interface ApiError { code?: number | null; message?: string | null; debugInfo?: string | null; errorCode?: number | null }

/** Reasons that need another reaction, or a better explanation, than their HTTP status suggests. */
const REASONS: Record<number, [BackendErrorCode, string?]> = {
  [-10002]: ['invalid-argument', 'The password does not comply with the password policy of the server.'],
  [-10003]: ['access-denied', 'The user account is locked.'],
  [-10004]: ['access-denied', 'The user account has expired.'],
  [-10005]: ['access-denied', 'The user account is temporarily locked.'],
  [-10006]: ['access-denied', 'The OAuth client is not authorized to perform this operation.'],
  [-10007]: ['access-denied', 'The user account is locked.'],
  [-10103]: ['access-denied', 'Log in to the DRACOON web app and accept the terms of use first.'],
  [-10104]: ['access-denied', 'Log in to the DRACOON web app and change your password first.'],
  [-10106]: ['access-denied', 'Log in to the DRACOON web app and change your user name first.'],
  [-10109]: ['access-denied', 'Log in to the DRACOON web app and set your email address first.'],
  [-20501]: ['not-found', 'The upload does not exist anymore.'],
  // Comes with status 401, but has nothing to do with the login.
  [-20502]: ['retriable', 'The link for the transfer has expired.'],
  [-20503]: ['not-found', 'The upload is closed already.'],
  [-40001]: ['unsupported', 'Encrypted files cannot be moved or copied to a data room without encryption.'],
  [-40002]: ['unsupported', 'Files without encryption cannot be moved or copied to an encrypted data room.'],
  [-40003]: ['conflict', 'The encryption of a data room with files cannot be changed.'],
  [-40008]: ['conflict', 'The encryption of a data room with files cannot be changed.'],
  [-40010]: ['conflict', 'A folder or data room cannot be overwritten.'],
  [-40012]: ['conflict', 'Empty the recycle bin before changing the encryption of the data room.'],
  [-40013]: ['unsupported', 'Encrypted files can only be restored in their original data room.'],
  [-40014]: ['access-denied', 'You have no key for this encrypted file yet.'],
  [-40018]: ['conflict', 'Empty the recycle bin before changing the encryption of the data room.'],
  [-40200]: ['quota-exceeded', 'The quota of the data room is exceeded.'],
  [-40755]: ['invalid-filename'],
  [-40761]: ['access-denied', 'You have no key for this encrypted file yet. It is created when a user with access to the file logs in.'],
  [-40764]: ['retriable', 'The file is still being scanned for viruses.'],
  [-40765]: ['access-denied', 'The virus scanner of the server detected a malicious file.'],
  [-41052]: ['unsupported', 'Data rooms cannot be copied or moved.'],
  [-41200]: ['invalid-filename', 'The path is too long.'],
  [-41302]: ['conflict', 'The source and target are the same.'],
  [-41303]: ['conflict', 'The source and target are the same.'],
  [-41304]: ['conflict', 'A folder cannot be copied or moved into itself.'],
  [-50004]: ['unsupported', 'Only single files of an encrypted data room can be shared.'],
  [-50504]: ['quota-exceeded', 'The quota of the upload share is exceeded.'],
  [-70020]: ['access-denied', 'Set a decryption password in the DRACOON web app first.'],
  [-80064]: ['invalid-argument', 'The classification of the file requires a password.'],
  [-90027]: ['retriable', 'The server cannot reach its storage.'],
  [-90034]: ['not-found', 'The upload does not exist anymore.'],
  [-90200]: ['quota-exceeded', 'The quota of the customer account is exceeded.'],
}
/** Sent instead of 403 by some virus scanners in front of the storage. */
const MALICIOUS = 901

export function apiError(error: ApiError, status: number, options: { path?: string; retryAfter?: number } = {}): BackendError {
  const reason = REASONS[error.errorCode ?? 0]
  const code = reason?.[0] ?? (status === MALICIOUS ? 'access-denied' : status === 412 ? 'access-denied' : httpStatusToCode(status))
  const text = reason?.[1] ?? (status === MALICIOUS ? REASONS[-40765]![1] : [error.debugInfo, error.message].find(t => typeof t === 'string' && t))
  return new BackendError(code, text || `Error ${status} from the server`, { status, ...options })
}

export function mapError(response: HttpResponse, body: Buffer): BackendError {
  let error: ApiError = {}
  try { const value: unknown = JSON.parse(body.toString('utf8')); if (value && typeof value === 'object') error = value } catch { /* not from the API */ }
  if (response.header('x-forbidden') === '403') error = { ...error, errorCode: -40765 }
  const wait = Number(response.header('retry-after') ?? NaN)
  return apiError(error, response.status, Number.isFinite(wait) ? { retryAfter: Math.min(wait * 1000, 120_000) } : {})
}