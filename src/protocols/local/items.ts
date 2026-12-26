import type { Dirent, Stats } from 'node:fs'
import { lstat, opendir, readlink, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ItemAttributes, ItemType, ListOptions, RemoteItem } from '../../core/contracts/index.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { joinPath, makeItem } from '../../core/util/paths.ts'
import type { Accounts } from './accounts.ts'
import { attempt, errno, localError } from './errors.ts'
import { fromNativePath, isVolume, toNativePath } from './paths.ts'
import { drives, hiddenNames } from './windows.ts'

const WINDOWS = process.platform === 'win32'
const CHUNK = 256
const PARALLEL = 16

async function attributesOf(stats: Stats, accounts: Accounts): Promise<ItemAttributes> {
  return {
    ...(stats.isFile() && { size: stats.size }),
    modified: Math.trunc(stats.mtimeMs), accessed: Math.trunc(stats.atimeMs),
    // File systems without creation dates report zero.
    ...(stats.birthtimeMs > 0 && { created: Math.trunc(stats.birthtimeMs) }),
    // Windows permissions are not UNIX modes; the only thing Node derives from them is the read-only attribute.
    ...(WINDOWS ? (stats.mode & 0o200) === 0 && !stats.isDirectory() && { writable: false } : {
      mode: stats.mode & 0o7777, owner: await accounts.name('user', stats.uid), group: await accounts.name('group', stats.gid),
    }),
  }
}

/** Link targets in the notation of remote paths, so that they can be resolved and used for a new link. */
function linkTargetOf(target: string): string {
  if (!WINDOWS) return target
  try { return fromNativePath(target) } catch { return target.replaceAll('\\', '/') }
}

/** Describes one file, folder or link from the disk. */
export async function readItem(path: string, accounts: Accounts): Promise<RemoteItem> {
  const native = toNativePath(path)
  const stats = await lstat(native)
  const attributes = await attributesOf(stats, accounts)
  if (isVolume(path)) return makeItem(path, 'volume', attributes)
  if (!stats.isSymbolicLink()) return makeItem(path, stats.isDirectory() ? 'directory' : 'file', attributes)
  const raw = await readlink(native).catch(() => undefined)
  const target = await stat(native).catch(() => undefined)
  return makeItem(path, 'symlink', { ...attributes, ...(target?.isFile() && { size: target.size }) }, {
    ...(raw !== undefined && { linkTarget: linkTargetOf(raw) }),
    ...(target && { linkTargetType: target.isDirectory() ? 'directory' as const : 'file' as const }),
  })
}

function typeOf(entry: Dirent): ItemType {
  return entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file'
}

/** Yields the children of a folder; `/` on Windows yields the drives. */
export async function* listItems(directory: string, accounts: Accounts, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
  const { signal } = options
  throwIfAborted(signal)
  if (WINDOWS && directory === '/') {
    yield (await drives()).map(drive => makeItem('/' + drive, 'volume'))
    return
  }
  const native = toNativePath(directory)
  const hidden = WINDOWS ? hiddenNames(native, signal) : undefined
  const describe = async (entry: Dirent): Promise<RemoteItem | undefined> => {
    const path = joinPath(directory, entry.name)
    let item: RemoteItem
    try { item = await readItem(path, accounts) } catch (e) {
      // Deleted in the meantime, unless the name is not valid Unicode: then Node cannot open the file, but it exists.
      if (errno(e) === 'ENOENT' && !entry.name.includes('\ufffd')) return undefined
      item = makeItem(path, typeOf(entry), { readable: false }) // in use by the system, for example the page file
    }
    if ((await hidden)?.has(entry.name)) item.attributes.hidden = true
    return item
  }
  const describeAll = async (entries: Dirent[]) => {
    const items = await mapLimit(entries, PARALLEL, entry => { throwIfAborted(signal); return describe(entry) })
    return items.filter(item => item !== undefined)
  }
  const entries = await attempt(directory, signal, () => opendir(native, { bufferSize: CHUNK }))
  try {
    let batch: Dirent[] = []
    for await (const entry of entries) {
      batch.push(entry)
      if (batch.length < CHUNK) continue
      yield await describeAll(batch)
      batch = []
    }
    if (batch.length > 0) yield await describeAll(batch)
  } catch (e) {
    throw localError(e, directory)
  }
}
