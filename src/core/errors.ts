/** All failures raised by sessions and services. The UI decides on retry/prompt behaviour from `code` only. */
export type BackendErrorCode =
  | 'login-failure'          // wrong credentials: prompt again
  | 'login-canceled'         // user dismissed a login prompt
  | 'expired-token'          // refresh or re-login, then retry
  | 'connection-refused'
  | 'connection-timeout'
  | 'connection-lost'        // socket closed or reset: reconnect and retry
  | 'resolve-failed'         // DNS
  | 'host-key-rejected'
  | 'certificate-rejected'
  | 'ssl-failure'
  | 'proxy-failure'
  | 'not-found'
  | 'access-denied'
  | 'conflict'               // target exists / parent missing
  | 'locked'
  | 'quota-exceeded'
  | 'checksum-mismatch'
  | 'retriable'              // throttled or temporary server failure; see `retryAfter`
  | 'interoperability'       // unexpected protocol response
  | 'invalid-argument'
  | 'invalid-filename'
  | 'unsupported'
  | 'local-access-denied'
  | 'local-not-found'
  | 'local-io'
  | 'vault-failure'          // Cryptomator: wrong passphrase, corrupted data
  | 'canceled'
  | 'unknown'

const TITLES: Record<BackendErrorCode, string> = {
  'login-failure': 'Login failed', 'login-canceled': 'Login canceled', 'expired-token': 'Session expired',
  'connection-refused': 'Connection refused', 'connection-timeout': 'Connection timed out',
  'connection-lost': 'Connection lost', 'resolve-failed': 'DNS lookup failed',
  'host-key-rejected': 'Host key verification failed', 'certificate-rejected': 'Certificate rejected',
  'ssl-failure': 'Secure connection failed', 'proxy-failure': 'Proxy connection failed',
  'not-found': 'File not found', 'access-denied': 'Access denied', 'conflict': 'Conflict', 'locked': 'File is locked',
  'quota-exceeded': 'Insufficient disk space', 'checksum-mismatch': 'Checksum mismatch',
  'retriable': 'Server is busy', 'interoperability': 'Interoperability failure',
  'invalid-argument': 'Invalid argument', 'invalid-filename': 'Invalid file name', 'unsupported': 'Unsupported',
  'local-access-denied': 'Local access denied', 'local-not-found': 'Local file not found', 'local-io': 'Disk error',
  'vault-failure': 'Vault failure', 'canceled': 'Canceled', 'unknown': 'Unexpected error',
}

export interface BackendErrorOptions {
  title?: string
  /** Affected remote or local path. */
  path?: string
  /** HTTP status, FTP reply code, SSH/SMB status ... */
  status?: number | string
  /** Milliseconds to wait before retrying. */
  retryAfter?: number
  cause?: unknown
}

/** Structured-clone friendly form used across IPC. */
export interface SerializedError {
  name: 'BackendError'
  code: BackendErrorCode
  title: string
  message: string
  path?: string
  status?: number | string
  retryAfter?: number
}

export class BackendError extends Error {
  override readonly name = 'BackendError'
  readonly code: BackendErrorCode
  readonly title: string
  readonly path?: string
  readonly status?: number | string
  readonly retryAfter?: number

  constructor(code: BackendErrorCode, message?: string, options: BackendErrorOptions = {}) {
    super(message || TITLES[code], options.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
    this.title = options.title ?? TITLES[code]
    if (options.path !== undefined) this.path = options.path
    if (options.status !== undefined) this.status = options.status
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter
  }

  /** Network-level or throttling failures that are worth repeating automatically. */
  get retriable(): boolean {
    return this.code === 'retriable' || this.code === 'connection-lost' || this.code === 'connection-timeout'
      || this.code === 'connection-refused' || this.code === 'expired-token'
  }

  toJSON(): SerializedError {
    return {
      name: 'BackendError', code: this.code, title: this.title, message: this.message,
      ...(this.path !== undefined && { path: this.path }),
      ...(this.status !== undefined && { status: this.status }),
      ...(this.retryAfter !== undefined && { retryAfter: this.retryAfter }),
    }
  }

  static fromJSON(e: SerializedError): BackendError {
    return new BackendError(e.code, e.message, {
      title: e.title,
      ...(e.path !== undefined && { path: e.path }),
      ...(e.status !== undefined && { status: e.status }),
      ...(e.retryAfter !== undefined && { retryAfter: e.retryAfter }),
    })
  }
}

const ERRNO: Record<string, BackendErrorCode> = {
  ECONNREFUSED: 'connection-refused', ETIMEDOUT: 'connection-timeout', ESOCKETTIMEDOUT: 'connection-timeout',
  ECONNRESET: 'connection-lost', EPIPE: 'connection-lost', ECONNABORTED: 'connection-lost', ENETDOWN: 'connection-lost',
  // Outgoing connections fail like this while the system has no free port left.
  EADDRINUSE: 'connection-refused', EADDRNOTAVAIL: 'connection-refused',
  ENETUNREACH: 'connection-refused', EHOSTUNREACH: 'connection-refused', EHOSTDOWN: 'connection-refused',
  ENOTFOUND: 'resolve-failed', EAI_AGAIN: 'resolve-failed', EAI_FAIL: 'resolve-failed',
  ENOENT: 'local-not-found', EACCES: 'local-access-denied', EPERM: 'local-access-denied',
  ENOSPC: 'local-io', EIO: 'local-io', EMFILE: 'local-io', EBUSY: 'local-io', ENOTEMPTY: 'conflict', EEXIST: 'conflict',
}

/** Maps any thrown value to a BackendError. BackendErrors pass through unchanged. */
export function toBackendError(e: unknown, options: BackendErrorOptions & { fallback?: BackendErrorCode } = {}): BackendError {
  if (e instanceof BackendError) return e
  const { fallback = 'unknown', ...rest } = options
  const err = e as { name?: string; code?: unknown; message?: string } | undefined
  if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return new BackendError('canceled', undefined, { ...rest, cause: e })
  const code = typeof err?.code === 'string' ? err.code : ''
  const message = err?.message ?? String(e)
  if (code in ERRNO) return new BackendError(ERRNO[code]!, message, { ...rest, status: rest.status ?? code, cause: e })
  if (/^(ERR_SSL|ERR_TLS|EPROTO|CERT_|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED)/.test(code)) {
    return new BackendError('ssl-failure', message, { ...rest, status: rest.status ?? code, cause: e })
  }
  return new BackendError(fallback, message, { ...rest, cause: e })
}

export function isCanceled(e: unknown): boolean {
  const err = e as { name?: string; code?: unknown } | undefined
  return (e instanceof BackendError && (e.code === 'canceled' || e.code === 'login-canceled'))
    || err?.name === 'AbortError' || err?.code === 'ABORT_ERR'
}

/** Default mapping of HTTP status codes. Protocols refine it with their own error bodies. */
export function httpStatusToCode(status: number): BackendErrorCode {
  switch (status) {
    case 400: return 'invalid-argument'
    case 401: return 'login-failure'
    case 403: return 'access-denied'
    case 404: case 410: return 'not-found'
    case 405: case 501: return 'unsupported'
    case 408: return 'connection-timeout'
    case 409: case 412: return 'conflict'
    case 416: return 'invalid-argument'
    case 423: return 'locked'
    case 429: case 500: case 502: case 503: case 504: return 'retriable'
    case 402: case 507: return 'quota-exceeded'
    default: return 'interoperability'
  }
}
