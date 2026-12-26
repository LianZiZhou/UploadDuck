import type { BackendErrorCode } from '../../core/errors.ts'
import { BackendError } from '../../core/errors.ts'

/** Every answer has a `result`; anything but 0 is an error (https://docs.pcloud.com/errors/). */
export interface Answer { result?: number; error?: string }

export const LOGIN_REQUIRED = 1000
export const LOGIN_FAILED = 2000

/** The reference does not mention 2012, 2064 (wrong code of the second factor), 2205, 2229 (token) and 2321 (account in the other region); pCloud's C client does. */
const CODES: Record<number, BackendErrorCode> = {
  [LOGIN_REQUIRED]: 'login-failure', [LOGIN_FAILED]: 'login-failure', 2094: 'expired-token',
  2012: 'login-failure', 2064: 'login-failure', 2205: 'expired-token', 2229: 'expired-token', 2321: 'login-failure',
  2001: 'invalid-filename', 2003: 'access-denied', 2004: 'conflict', 2006: 'conflict', 2008: 'quota-exceeded',
  2002: 'not-found', 2005: 'not-found', 2009: 'not-found', 2010: 'not-found', 2055: 'not-found', 2067: 'not-found', 2208: 'not-found',
  2014: 'access-denied', 2026: 'access-denied', 2039: 'access-denied', 2028: 'conflict',
  2007: 'unsupported', 2015: 'unsupported', 2023: 'unsupported', 2042: 'unsupported', 2041: 'connection-lost', 2068: 'retriable',
}

/** Meaning of the code groups for everything that is not listed. */
function groupOf(result: number): BackendErrorCode {
  if (result >= 1900 && result < 2000) return 'retriable' // not yet known to this server
  switch (Math.floor(result / 1000)) {
    case 1: case 2: return 'invalid-argument'
    case 3: return 'unsupported'
    case 4: case 5: return 'retriable' // rate limit, temporary failure
    case 7: return 'access-denied'
    default: return 'interoperability'
  }
}

export function apiError(answer: Answer, path?: string): BackendError {
  const result = answer.result ?? 0
  return new BackendError(CODES[result] ?? groupOf(result), answer.error, { status: result, ...(path !== undefined && { path }) })
}
