import type { BackendErrorCode, BackendErrorOptions } from '../../core/errors.ts'
import { BackendError } from '../../core/errors.ts'

/** NTSTATUS values that the client acts upon. */
export const Status = {
  SUCCESS: 0,
  PENDING: 0x00000103,
  BUFFER_OVERFLOW: 0x80000005,
  NO_MORE_FILES: 0x80000006,
  STOPPED_ON_SYMLINK: 0x8000002d,
  INVALID_PARAMETER: 0xc000000d,
  NO_SUCH_FILE: 0xc000000f,
  INVALID_DEVICE_REQUEST: 0xc0000010,
  END_OF_FILE: 0xc0000011,
  MORE_PROCESSING_REQUIRED: 0xc0000016,
  ACCESS_DENIED: 0xc0000022,
  OBJECT_NAME_NOT_FOUND: 0xc0000034,
  OBJECT_NAME_COLLISION: 0xc0000035,
  OBJECT_PATH_NOT_FOUND: 0xc000003a,
  LOGON_FAILURE: 0xc000006d,
  FILE_IS_A_DIRECTORY: 0xc00000ba,
  NOT_SUPPORTED: 0xc00000bb,
  NETWORK_NAME_DELETED: 0xc00000c9,
  BAD_NETWORK_NAME: 0xc00000cc,
  DIRECTORY_NOT_EMPTY: 0xc0000101,
  CANCELLED: 0xc0000120,
  CANNOT_DELETE: 0xc0000121,
  FILE_CLOSED: 0xc0000128,
  USER_SESSION_DELETED: 0xc0000203,
  PATH_NOT_COVERED: 0xc0000257,
  NETWORK_SESSION_EXPIRED: 0xc000035c,
} as const

const TABLE: Record<number, readonly [name: string, code: BackendErrorCode, message?: string]> = {
  0x80000005: ['BUFFER_OVERFLOW', 'interoperability'],
  0x80000006: ['NO_MORE_FILES', 'not-found'],
  0x8000002d: ['STOPPED_ON_SYMLINK', 'not-found', 'The link cannot be followed'],
  0xc0000001: ['UNSUCCESSFUL', 'unknown'],
  0xc0000002: ['NOT_IMPLEMENTED', 'unsupported'],
  0xc0000003: ['INVALID_INFO_CLASS', 'unsupported'],
  0xc0000008: ['INVALID_HANDLE', 'connection-lost'],
  0xc000000d: ['INVALID_PARAMETER', 'invalid-argument'],
  0xc000000e: ['NO_SUCH_DEVICE', 'not-found'],
  0xc000000f: ['NO_SUCH_FILE', 'not-found'],
  0xc0000010: ['INVALID_DEVICE_REQUEST', 'unsupported'],
  0xc0000011: ['END_OF_FILE', 'invalid-argument', 'Unexpected end of file'],
  0xc0000016: ['MORE_PROCESSING_REQUIRED', 'interoperability'],
  0xc0000022: ['ACCESS_DENIED', 'access-denied'],
  0xc0000033: ['OBJECT_NAME_INVALID', 'invalid-filename'],
  0xc0000034: ['OBJECT_NAME_NOT_FOUND', 'not-found'],
  0xc0000035: ['OBJECT_NAME_COLLISION', 'conflict', 'A file or folder with this name already exists'],
  0xc0000039: ['OBJECT_PATH_INVALID', 'not-found'],
  0xc000003a: ['OBJECT_PATH_NOT_FOUND', 'not-found'],
  0xc000003b: ['OBJECT_PATH_SYNTAX_BAD', 'invalid-filename'],
  0xc0000043: ['SHARING_VIOLATION', 'locked', 'The file is in use'],
  0xc0000044: ['QUOTA_EXCEEDED', 'quota-exceeded'],
  0xc0000054: ['FILE_LOCK_CONFLICT', 'locked'],
  0xc0000055: ['LOCK_NOT_GRANTED', 'locked'],
  0xc0000056: ['DELETE_PENDING', 'not-found', 'The file is being deleted'],
  0xc000005e: ['NO_LOGON_SERVERS', 'retriable', 'No domain controller is available to check the login'],
  0xc0000061: ['PRIVILEGE_NOT_HELD', 'access-denied'],
  0xc0000064: ['NO_SUCH_USER', 'login-failure'],
  0xc000006a: ['WRONG_PASSWORD', 'login-failure'],
  0xc000006c: ['PASSWORD_RESTRICTION', 'login-failure'],
  0xc000006d: ['LOGON_FAILURE', 'login-failure', 'The user name or password is wrong'],
  0xc000006e: ['ACCOUNT_RESTRICTION', 'login-failure', 'Account restrictions prevent this login. Accounts with a blank password cannot log in over the network'],
  0xc000006f: ['INVALID_LOGON_HOURS', 'login-failure', 'The account is not allowed to log in at this time'],
  0xc0000070: ['INVALID_WORKSTATION', 'login-failure', 'The account is not allowed to log in from this computer'],
  0xc0000071: ['PASSWORD_EXPIRED', 'login-failure', 'The password has expired'],
  0xc0000072: ['ACCOUNT_DISABLED', 'login-failure', 'The account is disabled'],
  0xc000007f: ['DISK_FULL', 'quota-exceeded'],
  0xc000009a: ['INSUFFICIENT_RESOURCES', 'retriable'],
  0xc00000a2: ['MEDIA_WRITE_PROTECTED', 'access-denied', 'The volume is write-protected'],
  0xc00000ac: ['PIPE_NOT_AVAILABLE', 'retriable'],
  0xc00000b0: ['PIPE_DISCONNECTED', 'connection-lost'],
  0xc00000b5: ['IO_TIMEOUT', 'retriable'],
  0xc00000ba: ['FILE_IS_A_DIRECTORY', 'conflict', 'A folder with this name already exists'],
  0xc00000bb: ['NOT_SUPPORTED', 'unsupported'],
  0xc00000be: ['BAD_NETWORK_PATH', 'not-found'],
  0xc00000c9: ['NETWORK_NAME_DELETED', 'connection-lost', 'The share is no longer available'],
  0xc00000ca: ['NETWORK_ACCESS_DENIED', 'access-denied'],
  0xc00000cc: ['BAD_NETWORK_NAME', 'not-found', 'The share does not exist'],
  0xc00000d0: ['REQUEST_NOT_ACCEPTED', 'retriable', 'The server does not accept more connections'],
  0xc00000d4: ['NOT_SAME_DEVICE', 'unsupported'],
  0xc0000101: ['DIRECTORY_NOT_EMPTY', 'conflict', 'The folder is not empty'],
  0xc0000103: ['NOT_A_DIRECTORY', 'not-found', 'Not a folder'],
  0xc0000106: ['NAME_TOO_LONG', 'invalid-filename', 'The file name is too long'],
  0xc000011f: ['TOO_MANY_OPENED_FILES', 'retriable'],
  0xc0000120: ['CANCELLED', 'canceled'],
  0xc0000121: ['CANNOT_DELETE', 'access-denied'],
  0xc0000128: ['FILE_CLOSED', 'connection-lost'],
  0xc000014b: ['PIPE_BROKEN', 'connection-lost'],
  0xc000015b: ['LOGON_TYPE_NOT_GRANTED', 'login-failure', 'The account is not allowed to log in over the network'],
  0xc0000193: ['ACCOUNT_EXPIRED', 'login-failure', 'The account has expired'],
  0xc0000203: ['USER_SESSION_DELETED', 'connection-lost'],
  0xc0000205: ['INSUFF_SERVER_RESOURCES', 'retriable'],
  0xc000020c: ['CONNECTION_DISCONNECTED', 'connection-lost'],
  0xc000020d: ['CONNECTION_RESET', 'connection-lost'],
  0xc0000224: ['PASSWORD_MUST_CHANGE', 'login-failure', 'The password must be changed before the first login'],
  0xc0000225: ['NOT_FOUND', 'not-found'],
  0xc0000234: ['ACCOUNT_LOCKED_OUT', 'login-failure', 'The account is locked after too many failed logins'],
  0xc0000257: ['PATH_NOT_COVERED', 'not-found', 'The DFS link cannot be resolved'],
  0xc0000275: ['NOT_A_REPARSE_POINT', 'invalid-argument'],
  0xc000026d: ['DFS_UNAVAILABLE', 'retriable'],
  0xc000035c: ['NETWORK_SESSION_EXPIRED', 'connection-lost'],
  0xc0000418: ['NTLM_BLOCKED', 'unsupported', 'The server does not accept NTLM authentication and Kerberos is not supported'],
  0xc0000466: ['SERVER_UNAVAILABLE', 'retriable'],
  0xc0000467: ['FILE_NOT_AVAILABLE', 'retriable'],
  0xc000a100: ['HASH_NOT_SUPPORTED', 'unsupported'],
}

export function statusName(status: number): string {
  const name = TABLE[status]?.[0]
  return name ? `STATUS_${name}` : status === 0 ? 'STATUS_SUCCESS' : `0x${status.toString(16).padStart(8, '0')}`
}

/** Failure reported by the server. */
export class SmbError extends BackendError {
  readonly ntstatus: number
  /** Error data of the response, e.g. the target of a symbolic link. */
  readonly data: Buffer
  constructor(ntstatus: number, options: BackendErrorOptions & { data?: Buffer } = {}) {
    const { data, ...rest } = options
    const known = TABLE[ntstatus]
    super(known?.[1] ?? 'unknown', known?.[2] ?? (known ? undefined : `The server reported error ${statusName(ntstatus)}`), { ...rest, status: statusName(ntstatus) })
    this.ntstatus = ntstatus
    this.data = data ?? Buffer.alloc(0)
  }
}

export function hasStatus(e: unknown, ...statuses: number[]): e is SmbError {
  return e instanceof SmbError && statuses.includes(e.ntstatus)
}
