import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import type { Union } from './model.ts'

/** An endpoint-specific failure together with its tagged union. */
export class DropboxError extends BackendError {
  readonly union: Union
  /** Tags from the outside to the inside, e.g. `path`, `conflict`, `file`. */
  readonly tags: string[]
  constructor(union: Union, code: BackendErrorCode, message: string | undefined, options: { path?: string; status?: number }) {
    super(code, message, options)
    this.union = union
    this.tags = tagsOf(union)
  }
}

const NOT_ALLOWED = 'You do not have permission to change this item'
const FULL = 'There is not enough space left in the Dropbox account'
const MAIL = 'The e-mail address of the Dropbox account has to be verified first'
const LIMIT = 'The operation involves too many files and folders'

const CODES: Record<string, [BackendErrorCode, string?]> = {
  // Lookup
  not_found: ['not-found'],
  malformed_path: ['invalid-filename', 'Dropbox does not accept the path'],
  not_file: ['not-found', 'The path does not refer to a file'],
  not_folder: ['not-found', 'The path does not refer to a folder'],
  restricted_content: ['access-denied', 'The file cannot be transferred because the content is restricted'],
  unsupported_content_type: ['unsupported', 'The operation is not supported for this type of content'],
  unsupported_file: ['unsupported', 'Online documents cannot be downloaded. Open the file in the web browser instead'],
  locked: ['locked'],
  lock_conflict: ['locked', 'The file is locked by another user'],
  cannot_be_locked: ['unsupported', 'The file cannot be locked'],
  file_not_shared: ['unsupported', 'Only files in shared folders can be locked'],
  // Write
  conflict: ['conflict', 'There is already a file or folder with the same name'],
  no_write_permission: ['access-denied', NOT_ALLOWED],
  access_restricted: ['access-denied', 'A team administrator restricts this operation'],
  team_folder: ['access-denied', 'Team folders cannot be moved or deleted'],
  operation_suppressed: ['access-denied', 'The operation is not allowed at this path'],
  insufficient_space: ['quota-exceeded', FULL],
  insufficient_quota: ['quota-exceeded', FULL],
  team_folder_insufficient_space: ['quota-exceeded', 'The team folder has reached its storage limit'],
  team_folder_insufficient_quota: ['quota-exceeded', 'The team folder has reached its storage limit'],
  member_folder_insufficient_space: ['quota-exceeded', 'The member folder has reached its storage limit'],
  member_folder_insufficient_quota: ['quota-exceeded', 'The member folder has reached its storage limit'],
  upload_traffic_limit_reached: ['quota-exceeded', 'The monthly upload traffic limit is reached'],
  disallowed_name: ['invalid-filename', 'Dropbox does not save the file or folder because of its name'],
  too_many_write_operations: ['retriable', 'There are too many write operations in the Dropbox account'],
  too_many_files: ['invalid-argument', LIMIT],
  internal_error: ['retriable'],
  // Move and copy
  cant_copy_shared_folder: ['unsupported', 'Shared folders cannot be copied'],
  cant_nest_shared_folder: ['unsupported', 'Shared folders cannot be moved into another shared folder'],
  cant_move_shared_folder: ['unsupported', 'The shared folder cannot be moved to this location'],
  cant_move_folder_into_itself: ['invalid-argument', 'A folder cannot be moved into itself'],
  duplicated_or_nested_paths: ['invalid-argument', 'The source and target paths overlap'],
  cant_transfer_ownership: ['access-denied', 'Moving the item would transfer its ownership'],
  cant_move_into_family: ['access-denied', 'The item cannot be moved into the Family Room folder'],
  // Upload
  content_hash_mismatch: ['checksum-mismatch'],
  payload_too_large: ['invalid-argument', 'A single request must not exceed 150 MiB'],
  too_large: ['invalid-argument', 'The file exceeds the maximum size supported by Dropbox'],
  encryption_not_supported: ['unsupported', 'The folder requires encryption, which is not available to applications'],
  incorrect_offset: ['interoperability', 'The upload session continues at a different offset'],
  concurrent_session_missing_data: ['interoperability', 'Not all parts of the file were uploaded'],
  concurrent_session_invalid_offset: ['invalid-argument', 'Parts have to start at a multiple of 4 MiB'],
  concurrent_session_invalid_data_size: ['invalid-argument', 'The size of parts has to be a multiple of 4 MiB'],
  // Revisions
  invalid_revision: ['not-found', 'The version does not exist or cannot be restored'],
  in_progress: ['retriable', 'The file is still being restored'],
  reset: ['retriable', 'The folder listing has to be started again'],
  // Shared links and file requests
  shared_link_already_exists: ['conflict', 'There is already a shared link'],
  shared_link_not_found: ['not-found', 'The shared link does not exist'],
  shared_link_access_denied: ['access-denied', 'You are not allowed to access the shared link'],
  invalid_settings: ['invalid-argument', 'Dropbox does not accept the settings of the shared link'],
  not_authorized: ['access-denied', 'The Dropbox account does not allow these settings for shared links'],
  email_not_verified: ['access-denied', MAIL],
  email_unverified: ['access-denied', MAIL],
  access_denied: ['access-denied', 'You are not allowed to share this item'],
  permission_denied: ['access-denied', 'You are not allowed to list the links of this item'],
  banned_member: ['access-denied', 'Dropbox has blocked shared links for this account'],
  not_allowed: ['access-denied', 'You are not allowed to create a link for this file'],
  disabled_for_team: ['access-denied', 'File requests are disabled for the team'],
  no_permission: ['access-denied'],
  app_lacks_access: ['access-denied', 'The folder is not accessible to this application'],
  not_a_folder: ['invalid-argument', 'Files can only be requested for a folder'],
  invalid_location: ['unsupported', 'File requests are not available for this folder'],
  validation_error: ['invalid-argument', 'Dropbox does not accept the file request'],
  rate_limit: ['quota-exceeded', 'The maximum number of file requests is reached'],
  // Account
  expired_access_token: ['expired-token'],
  invalid_access_token: ['expired-token', 'Dropbox does not accept the access token'],
  missing_scope: ['access-denied', 'The permission required for this operation has not been granted to the application'],
  user_suspended: ['access-denied', 'The Dropbox account is suspended'],
  invalid_account_type: ['access-denied', 'The operation is not available for this type of Dropbox account'],
  team_access_denied: ['access-denied', 'The team does not have access to this operation'],
  // The root namespace changes when the user joins or leaves a team.
  invalid_root: ['retriable', 'The root folder of the Dropbox account has changed'],
}

function tagsOf(union: Union): string[] {
  const tags: string[] = []
  for (let node: unknown = union; node && typeof node === 'object' && '.tag' in node;) {
    const { '.tag': tag, ...members } = node as Union
    tags.push(tag)
    // `upload` wraps the reason in a structure.
    node = members[tag] ?? members['reason']
  }
  return tags
}

/** Maps the innermost tag that is known. */
export function unionError(union: Union, options: { path?: string; status?: number; message?: string } = {}): DropboxError {
  const { message, ...rest } = options
  const known = tagsOf(union).findLast(tag => Object.hasOwn(CODES, tag))
  const [code, text] = known === undefined ? ['unknown' as const, `Dropbox reported the error ${tagsOf(union).join('/')}`] : CODES[known]!
  return new DropboxError(union, code, message ?? text, rest)
}

function parse(body: Buffer): { error?: unknown; user_message?: unknown } | undefined {
  try {
    const json: unknown = JSON.parse(body.toString('utf8'))
    return json && typeof json === 'object' ? json : undefined
  } catch { return undefined }
}

/** Maps an unsuccessful response. Bodies are JSON or plain text. */
export function responseError(response: HttpResponse, body: Buffer, path?: string): BackendError {
  const { status } = response
  const options = { status, ...(path !== undefined && { path }) }
  const json = parse(body)
  const user = json?.user_message as string | { text?: string } | undefined
  const message = (typeof user === 'string' ? user : user?.text) || undefined
  if (status === 429) {
    // Zero, sent for contention on a namespace, leaves the delay to the client.
    const seconds = Number(response.header('retry-after')) || Number((json?.error as { retry_after?: number } | undefined)?.retry_after) || 0
    return new BackendError('retriable', message ?? 'Dropbox limits the number of requests', { ...options, ...(seconds > 0 && { retryAfter: seconds * 1000 }) })
  }
  if (json?.error && typeof json.error === 'object' && '.tag' in json.error) {
    return unionError(json.error as Union, { ...options, ...(message !== undefined && { message }) })
  }
  if (status === 401) return new BackendError('expired-token', message, options)
  // Rejected arguments are described in plain text.
  const text = status === 400 && !json ? body.toString('utf8', 0, 500).trim() : ''
  return new BackendError(httpStatusToCode(status), message || text || `Dropbox replied with ${status} ${response.statusText}`.trim(), options)
}
