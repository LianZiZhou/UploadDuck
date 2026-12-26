import type { BackendErrorCode } from '../../core/errors.ts'
import { BackendError } from '../../core/errors.ts'

/** Codes are `-mmmmnnn`, where `nnn` is the errno of the failed system call on the server. */
export const NO_ROWS_FOUND = -808000
/** No replica can be opened, for example because all of them are locked. */
export const HIERARCHY_ERROR = -1803000

type Entry = readonly [code: number, name: string, message?: string]
const TABLE: Partial<Record<BackendErrorCode, readonly Entry[]>> = {
  'login-failure': [
    [-826000, 'CAT_INVALID_AUTHENTICATION', 'The user name or password is not correct.'],
    [-827000, 'CAT_INVALID_USER', 'The user does not exist in this zone.'],
    [-832000, 'CAT_INVALID_CLIENT_USER', 'The user does not exist in this zone.'],
    [-840000, 'CAT_PASSWORD_EXPIRED', 'The password has expired.'],
    [-993000, 'PAM_AUTH_PASSWORD_FAILED', 'The user name or password is not correct.'],
    [-178000, 'AUTHENTICATION_ERROR', 'Authentication failed.'],
    [-300000, 'USER_AUTH_SCHEME_ERR'], [-301000, 'USER_AUTH_STRING_EMPTY'],
  ],
  'not-found': [
    [NO_ROWS_FOUND, 'CAT_NO_ROWS_FOUND', 'The file or folder does not exist, or you have no access to it.'],
    [-814000, 'CAT_UNKNOWN_COLLECTION', 'The folder does not exist.'],
    [-817000, 'CAT_UNKNOWN_FILE', 'The file does not exist.'],
    [-310000, 'USER_FILE_DOES_NOT_EXIST', 'The file does not exist.'],
    [-358000, 'OBJ_PATH_DOES_NOT_EXIST', 'The file or folder does not exist.'],
    [-836000, 'CAT_NOT_A_DATAOBJ_AND_NOT_A_COLLECTION', 'The file or folder does not exist.'],
    [-56000, 'SYS_SPEC_COLL_OBJ_NOT_EXIST'], [-164000, 'SYS_REPLICA_DOES_NOT_EXIST'], [-166000, 'SYS_NO_GOOD_REPLICA', 'No intact replica of the file is available.'],
    [-170000, 'NOT_A_COLLECTION'],
  ],
  'access-denied': [
    [-818000, 'CAT_NO_ACCESS_PERMISSION', 'You do not have permission for this operation.'],
    [-830000, 'CAT_INSUFFICIENT_PRIVILEGE_LEVEL', 'This operation requires administrator privileges.'],
    [-10000, 'SYS_USER_NOT_ALLOWED_TO_CONN', 'The user is not allowed to connect.'],
    [-13000, 'SYS_NO_API_PRIV', 'You do not have permission for this operation.'],
    [-36000, 'SYS_NO_PATH_PERMISSION'], [-39000, 'SYS_PROXYUSER_NO_PRIV'], [-40000, 'SYS_NO_DATA_OBJ_PERMISSION'], [-41000, 'SYS_DELETE_DISALLOWED', 'The server does not allow this file to be deleted.'],
    [-121000, 'SYS_USER_NO_PERMISSION'], [-169000, 'SYS_NOT_ALLOWED'], [-350000, 'USER_ACCESS_DENIED'],
    [-354000, 'CANT_RM_NON_EMPTY_HOME_COLL', 'Home folders cannot be deleted while they contain files.'],
    [-890000, 'CAT_TICKET_INVALID', 'The ticket is not valid.'], [-891000, 'CAT_TICKET_EXPIRED', 'The ticket has expired.'], [-892000, 'CAT_TICKET_USES_EXCEEDED'], [-893000, 'CAT_TICKET_USER_EXCLUDED'],
    [-894000, 'CAT_TICKET_HOST_EXCLUDED'], [-895000, 'CAT_TICKET_GROUP_EXCLUDED'], [-896000, 'CAT_TICKET_WRITE_USES_EXCEEDED'], [-897000, 'CAT_TICKET_WRITE_BYTES_EXCEEDED'],
  ],
  'conflict': [
    [-809000, 'CATALOG_ALREADY_HAS_ITEM_BY_THAT_NAME', 'An item with this name already exists.'],
    [-833000, 'CAT_NAME_EXISTS_AS_COLLECTION', 'A folder with this name already exists.'],
    [-834000, 'CAT_NAME_EXISTS_AS_DATAOBJ', 'A file with this name already exists.'],
    [-312000, 'OVERWRITE_WITHOUT_FORCE_FLAG', 'The file already exists.'],
    [-821000, 'CAT_COLLECTION_NOT_EMPTY', 'The folder is not empty.'], [-79000, 'SYS_COLLECTION_NOT_EMPTY', 'The folder is not empty.'],
    [-120000, 'SYS_PHY_PATH_INUSE'], [-339000, 'SAME_SRC_DEST_PATHS_ERR', 'Source and target are the same.'], [-837000, 'CAT_RECURSIVE_MOVE', 'A folder cannot be moved into itself.'],
  ],
  'locked': [
    [-406000, 'LOCKED_DATA_OBJECT_ACCESS', 'The file is being modified by another connection.'],
    [-405000, 'INTERMEDIATE_REPLICA_ACCESS', 'The file is being modified by another connection.'],
    [-168000, 'SYS_REPLICA_INACCESSIBLE', 'The file is being modified by another connection.'],
  ],
  'quota-exceeded': [
    [-110000, 'SYS_RESC_QUOTA_EXCEEDED', 'The quota of the storage resource is exceeded.'],
    [-400000, 'USER_INSUFFICIENT_FREE_INODES'],
  ],
  'checksum-mismatch': [
    [-314000, 'USER_CHKSUM_MISMATCH', 'The checksum of the stored file does not match.'],
    [-27000, 'SYS_COPY_LEN_ERR', 'The stored file is incomplete.'], [-401000, 'USER_FILE_SIZE_MISMATCH', 'The stored file is incomplete.'],
  ],
  'retriable': [
    [-38000, 'SYS_AGENT_INIT_ERR'], [-105000, 'SYS_RESC_IS_DOWN', 'The storage resource is down.'], [-115000, 'SYS_SOCK_READ_TIMEDOUT'], [-118000, 'SYS_MAX_CONNECT_COUNT_EXCEEDED', 'The server has too many connections.'],
    [-9000, 'SYS_EXCEED_CONNECT_CNT', 'The server has too many connections.'], [-803000, 'CAT_CONNECT_ERR', 'The server cannot reach its catalog.'], [-1116000, 'REMOTE_IRODS_CONNECT_ERR'],
  ],
  'invalid-argument': [
    [-32000, 'SYS_INVALID_RESC_INPUT', 'The storage resource does not exist.'], [-78000, 'SYS_RESC_DOES_NOT_EXIST', 'The storage resource does not exist.'],
    [-361000, 'USER_INVALID_RESC_INPUT', 'The storage resource cannot be used. Specify the root of a resource hierarchy.'], [-831000, 'CAT_INVALID_RESOURCE'], [-852000, 'CAT_UNKNOWN_RESOURCE'],
    [-26000, 'SYS_INVALID_ZONE_NAME', 'The zone does not exist.'], [-828000, 'CAT_INVALID_ZONE', 'The zone does not exist.'],
    [-130000, 'SYS_INVALID_INPUT_PARAM'], [-816000, 'CAT_INVALID_ARGUMENT'], [-829000, 'CAT_INVALID_GROUP'], [-994000, 'PAM_AUTH_PASSWORD_INVALID_TTL', 'The server does not accept the configured PAM time to live.'],
  ],
  'invalid-filename': [
    [-31000, 'SYS_INVALID_FILE_PATH'], [-306000, 'USER_STRLEN_TOOLONG', 'The path is too long.'], [-308000, 'USER_PACKSTRUCT_INPUT_ERR', 'The path is too long.'],
    [-317000, 'USER_INPUT_PATH_ERR'], [-346000, 'USER_PATH_EXCEEDS_MAX', 'The path is too long.'],
  ],
  'unsupported': [
    [-12000, 'SYS_UNMATCHED_API_NUM', 'The server does not support this operation.'], [-66000, 'SYS_NOT_SUPPORTED'], [-109000, 'SYS_CROSS_ZONE_MV_NOT_SUPPORTED', 'Files cannot be moved between zones.'],
    [-380000, 'USER_HASH_TYPE_MISMATCH', 'The server does not accept checksums of this type.'],
  ],
  'unknown': [
    [HIERARCHY_ERROR, 'HIERARCHY_ERROR', 'No storage resource can serve this file at the moment.'],
  ],
  'ssl-failure': [
    [-1824000, 'CLIENT_NEGOTIATION_ERROR'], [-1825000, 'SERVER_NEGOTIATION_ERROR'], [-2102000, 'SSL_INIT_ERROR'], [-2103000, 'SSL_HANDSHAKE_ERROR'], [-2105000, 'SSL_CERT_ERROR'],
  ],
}

const BY_CODE = new Map(Object.entries(TABLE).flatMap(([category, entries]) =>
  entries.map(([code, name, message]) => [code, { category: category as BackendErrorCode, name, message }] as const)))

/** Linux errno values that say more than the failed call. */
const ERRNO: Record<number, readonly [BackendErrorCode, string]> = {
  1: ['access-denied', 'Operation not permitted'], 2: ['not-found', 'No such file or directory'], 13: ['access-denied', 'Permission denied'],
  17: ['conflict', 'File exists'], 28: ['quota-exceeded', 'No space left on device'], 36: ['invalid-filename', 'File name too long'], 122: ['quota-exceeded', 'Disk quota exceeded'],
}

/** Error code without the errno part. */
export function baseCode(status: number): number { return Math.trunc(status / 1000) * 1000 }

export function irodsError(status: number, detail?: string, path?: string): BackendError {
  const known = BY_CODE.get(baseCode(status))
  const errno = ERRNO[-(status % 1000)]
  const category = known?.category ?? errno?.[0] ?? 'unknown'
  const parts = [known?.message ?? errno?.[1], detail].filter(Boolean)
  const message = `${parts.length ? parts.join('\n') + '\n' : ''}(iRODS error ${status}${known ? ` ${known.name}` : ''})`
  return new BackendError(category, message, { status, ...(path !== undefined && { path }) })
}

export function hasStatus(e: unknown, code: number): boolean {
  return e instanceof BackendError && typeof e.status === 'number' && baseCode(e.status) === code
}
