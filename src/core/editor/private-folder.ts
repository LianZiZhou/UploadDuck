import { chmod, lstat, mkdir, stat } from 'node:fs/promises'
import { BackendError, toBackendError } from '../errors.ts'

/**
 * Creates a folder for copies of remote files that nobody else can read, and returns its path. The parent may be shared by
 * all users, so somebody else can have put a folder or link of this name there: that is refused.
 */
export async function privateFolder(path: string): Promise<string> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 })
    const user = process.getuid?.()
    // Windows: folders below the profile are private already.
    if (user === undefined) return path
    const own = await lstat(path), folder = own.isSymbolicLink() ? await stat(path) : own
    if (own.uid !== user || folder.uid !== user) throw new BackendError('local-access-denied', 'The folder for temporary files belongs to another user', { path })
    if (folder.mode & 0o077) await chmod(path, 0o700)
    return path
  } catch (e) { throw toBackendError(e, { path, fallback: 'local-io' }) }
}
