import { randomUUID } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { BackendError } from '../../core/errors.ts'
import { errno } from './errors.ts'
import { removeTree, whenReleased } from './remove.ts'

/** Name in the same folder for a file that is only needed for a moment. Unfinished downloads end the same way. */
export function beside(path: string): string {
  // File systems limit names to 255 characters or bytes.
  return join(dirname(path), `${[...basename(path)].slice(0, 40).join('')}.${randomUUID()}.duckpart`)
}

/** Renames `from` to `to`, which exists. Where that takes several steps, the old one is kept until the new one is in place. */
export async function replace(from: string, to: string, signal?: AbortSignal): Promise<void> {
  if ((await lstat(from)).isFile() && (await lstat(to)).isFile()) return whenReleased(() => rename(from, to), signal)
  const aside = beside(to)
  await whenReleased(() => rename(to, aside), signal)
  try { await whenReleased(() => rename(from, to)) } catch (e) { await whenReleased(() => rename(aside, to)); throw e }
  await removeTree(aside)
}

export async function writeAll(file: FileHandle, data: Uint8Array, position: number): Promise<void> {
  for (let done = 0; done < data.length;) done += (await file.write(data, done, data.length - done, position + done)).bytesWritten
}

async function copyRange(from: FileHandle, to: FileHandle, start: number, end: number): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(0, end - start)))
  for (let position = start; position < end;) {
    const { bytesRead } = await from.read(buffer, 0, Math.min(buffer.length, end - position), position)
    if (bytesRead === 0) throw new BackendError('local-io', 'A temporary file became shorter')
    await writeAll(to, buffer.subarray(0, bytesRead), position)
    position += bytesRead
  }
}

/**
 * Replaces the contents of the open file at `path` after `fill` has stored all of the new ones in a temporary file, so
 * that a failure leaves the old ones alone. They are copied over, because renaming the temporary file would lose hard
 * links, permissions, attributes and alternate data streams.
 */
export async function replaceContents(file: FileHandle, path: string, fill: (file: FileHandle) => Promise<void>): Promise<void> {
  const temporary = beside(await realpath(path).catch(() => path))
  let source: FileHandle
  try { source = await open(temporary, 'wx+', 0o600) } catch (e) {
    // Without the right to create files in the folder there is no safer way than writing to the file itself.
    if (['EACCES', 'EPERM', 'EROFS'].includes(errno(e))) return fill(file)
    throw e
  }
  let keep = false
  try {
    await fill(source)
    const { size } = await source.stat(), { size: old } = await file.stat()
    // The part that takes up more space comes first, while the old contents are still whole.
    try { await copyRange(source, file, old, size) } catch (e) { await file.truncate(old); throw e }
    keep = true
    await copyRange(source, file, 0, Math.min(old, size))
    await file.truncate(size)
    // Otherwise a power failure could take both files. Not every file system knows this request.
    await file.sync().catch(e => { if (!['EINVAL', 'ENOTSUP', 'ENOSYS'].includes(errno(e))) throw e })
    keep = false
  } catch (e) {
    if (keep) throw new BackendError('local-io', `The file was damaged while it was replaced. Its new contents are in ${basename(temporary)}`, { cause: e })
    throw e
  } finally {
    await source.close()
    if (!keep) await whenReleased(() => unlink(temporary)).catch(() => undefined)
  }
}
