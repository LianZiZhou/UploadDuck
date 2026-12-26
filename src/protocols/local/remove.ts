import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { mapLimit, sleep, throwIfAborted } from '../../core/util/async.ts'
import { errno } from './errors.ts'

const WINDOWS = process.platform === 'win32'
/** Small files that are deleted or copied at the same time. */
export const PARALLEL = 16
const BUSY = ['EPERM', 'EACCES', 'EBUSY']
const FULL = ['ENOTEMPTY', 'EEXIST']

/** Virus scanners and indexers open new files for a moment, during which Windows refuses to rename or delete them. */
export async function whenReleased<T>(fn: () => Promise<T>, signal?: AbortSignal, codes = BUSY): Promise<T> {
  for (let delay = 10; ; delay *= 2) {
    try { return await fn() } catch (e) {
      if (!WINDOWS || delay > 160 || !codes.includes(errno(e))) throw e
      await sleep(delay, signal)
    }
  }
}

/** Deletes a file, link, or folder with its contents. Links and mount points are never followed. */
export async function removeTree(path: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  if (!(await lstat(path)).isDirectory()) return whenReleased(() => unlink(path), signal)
  // Node takes mount points for ordinary folders. They are recognised by this attempt, which only ordinary folders answer
  // with their not being empty: Windows removes the mount point and leaves the disk behind it alone, UNIX refuses.
  try { return await whenReleased(() => rmdir(path), signal) } catch (e) { if (!FULL.includes(errno(e))) throw e }
  const entries = await readdir(path, { withFileTypes: true })
  const child = (name: string) => removeTree(join(path, name), signal).catch(e => { if (errno(e) !== 'ENOENT') throw e })
  // Folders one after the other, so that the parallelism does not multiply with the depth.
  await mapLimit(entries.filter(e => !e.isDirectory()), PARALLEL, e => child(e.name))
  for (const e of entries) if (e.isDirectory()) await child(e.name)
  await whenReleased(() => rmdir(path), signal, [...BUSY, ...FULL])
}
