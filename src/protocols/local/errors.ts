import type { BackendErrorCode } from '../../core/errors.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { fromNativePath } from './paths.ts'

// The local disk is the remote side here, so the codes differ from those for transfer sources and targets.
const CODES: Record<string, BackendErrorCode> = {
  ENOENT: 'not-found', ENOTDIR: 'not-found', ENXIO: 'not-found', ENODEV: 'not-found',
  EACCES: 'access-denied', EPERM: 'access-denied', EROFS: 'access-denied',
  EEXIST: 'conflict', ENOTEMPTY: 'conflict', EBUSY: 'locked', ETXTBSY: 'locked',
  ENOSPC: 'quota-exceeded', EDQUOT: 'quota-exceeded', ENAMETOOLONG: 'invalid-filename', EILSEQ: 'invalid-filename',
  EINVAL: 'invalid-argument', EISDIR: 'invalid-argument', ELOOP: 'invalid-argument', EFBIG: 'unsupported',
  EXDEV: 'unsupported', ENOSYS: 'unsupported', ENOTSUP: 'unsupported', EOPNOTSUPP: 'unsupported',
  EMFILE: 'retriable', ENFILE: 'retriable', EAGAIN: 'retriable',
}

export function errno(e: unknown): string {
  const code = (e as { code?: unknown } | undefined)?.code
  return typeof code === 'string' ? code : ''
}

/** The file that a failed operation was about. It can be one deep inside of the folder that the user selected. */
function subjectOf(e: unknown, path: string): string {
  const { path: from, dest, syscall } = e as { path?: unknown; dest?: unknown; syscall?: unknown }
  if (typeof from !== 'string' || (dest !== undefined && syscall !== 'copyfile')) return path
  try { return fromNativePath(from) } catch { return path }
}

export function localError(e: unknown, path: string): BackendError {
  const code = CODES[errno(e)]
  if (e instanceof BackendError || code === undefined) return toBackendError(e, { path, fallback: 'local-io' })
  return new BackendError(code, undefined, { path: subjectOf(e, path), status: errno(e), cause: e })
}

/** Runs one file system operation with cancellation check and error mapping. */
export async function attempt<T>(path: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  throwIfAborted(signal)
  try { return await fn() } catch (e) { throw signal?.aborted ? new BackendError('canceled') : localError(e, path) }
}
