import type { BackendError, BackendErrorCode } from '../core/errors.ts'
import { redactText } from '../core/logging/index.ts'
import { printable } from './format.ts'

export function describeError(error: BackendError): string {
  const { title, message, path } = error
  const text = redactText(message === title || message.startsWith(title) ? message : `${title}: ${message}`)
  return path === undefined || text.includes(path) ? text : `${text} (${printable(path)})`
}

const CODES: Partial<Record<BackendErrorCode, number>> = {
  'connection-refused': 3, 'connection-timeout': 3, 'connection-lost': 3, 'resolve-failed': 3, 'proxy-failure': 3, 'ssl-failure': 3,
  'login-failure': 4, 'login-canceled': 4, 'expired-token': 4, 'host-key-rejected': 4, 'certificate-rejected': 4, 'vault-failure': 4,
  'not-found': 5, 'local-not-found': 5,
}
/** 1 stands for everything else, see the help text. */
export function exitCode(code: BackendErrorCode): number { return CODES[code] ?? 1 }
