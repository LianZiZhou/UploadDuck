import type { Stats } from 'node:fs'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readdir, readlink, realpath, stat, symlink, unlink, utimes } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { BackendError } from '../../core/errors.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { errno } from './errors.ts'
import { fromNativePath } from './paths.ts'
import { PARALLEL, removeTree, whenReleased } from './remove.ts'
import { beside, replace } from './replace.ts'
import { fileSystem, streamNames } from './windows.ts'

const WINDOWS = process.platform === 'win32'
/** From this size on, copying takes long enough that it has to be cancelable. */
const LARGE = 64 * 1024 * 1024

/** Two names of one file: hard links, spellings that a case-insensitive file system does not distinguish, or paths through a link. */
export async function sameFile(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([lstat(a, { bigint: true }), lstat(b, { bigint: true })])
  return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino // some network drives report no inode
}

/** Whether `path`, which need not exist, lies below `folder`, whatever the spelling and whatever links lead there. */
export async function isInside(path: string, folder: string): Promise<boolean> {
  const start = dirname(path)
  for (let parent = await realpath(start).catch(() => start); ; parent = dirname(parent)) {
    if (await sameFile(parent, folder)) return true
    if (parent === dirname(parent)) return false
  }
}

/** Node only copies the main contents. Others hold for example the mark of the web, without which Windows runs a downloaded program unasked. */
async function copyStreams(source: string, target: string, signal?: AbortSignal): Promise<void> {
  for (const name of await streamNames(source, signal)) {
    try { await pipeline(createReadStream(`${source}:${name}`), createWriteStream(`${target}:${name}`), signal ? { signal } : {}) } catch (e) {
      if (!['ENOENT', 'EINVAL'].includes(errno(e))) throw e // file systems other than NTFS have no streams
    }
  }
}

async function copyLarge(source: string, target: string, stats: Stats, signal?: AbortSignal): Promise<void> {
  const chunk = { highWaterMark: 1024 * 1024 }
  const output = createWriteStream(target, { ...chunk, flags: 'wx', mode: stats.mode })
  let created = false
  output.once('open', () => { created = true })
  try {
    await pipeline(createReadStream(source, chunk), output, signal ? { signal } : {})
    if (WINDOWS) await copyStreams(source, target, signal)
  } catch (e) {
    if (created) await whenReleased(() => unlink(target)).catch(() => undefined)
    throw e
  }
}

async function copyContent(source: string, target: string, stats: Stats, signal?: AbortSignal): Promise<void> {
  const { COPYFILE_EXCL, COPYFILE_FICLONE, COPYFILE_FICLONE_FORCE } = constants
  // ReFS (Dev Drive) clones blocks, but only when Windows itself copies the file.
  if (stats.size < LARGE || (WINDOWS && await fileSystem(target) === 'ReFS')) await copyFile(source, target, COPYFILE_FICLONE | COPYFILE_EXCL)
  else {
    try { await copyFile(source, target, COPYFILE_FICLONE_FORCE | COPYFILE_EXCL) } catch (e) {
      if (errno(e) === 'EEXIST') throw e
      await copyLarge(source, target, stats, signal)
    }
  }
  await utimes(target, stats.atimeMs / 1000, stats.mtimeMs / 1000)
}

async function copyChildren(source: string, target: string, overwrite: boolean, signal?: AbortSignal): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true })
  const child = (name: string) => copyTree(join(source, name), join(target, name), overwrite, signal)
  await mapLimit(entries.filter(e => !e.isDirectory()), PARALLEL, e => child(e.name))
  for (const e of entries) if (e.isDirectory()) await child(e.name)
}

/** Copies to a place where nothing is yet. */
async function copyNew(source: string, target: string, stats: Stats, signal?: AbortSignal): Promise<void> {
  if (stats.isSymbolicLink()) await link(await readlink(source), target, await isFolder(source))
  else if (stats.isDirectory()) {
    const mode = stats.mode & 0o7777
    await mkdir(target, { mode: mode | 0o700 })
    await copyChildren(source, target, false, signal)
    if (!WINDOWS) await chmod(target, mode)
    await utimes(target, stats.atimeMs / 1000, stats.mtimeMs / 1000)
  } else if (stats.isFile()) await copyContent(source, target, stats, signal)
  else throw new BackendError('unsupported', 'Devices, pipes and sockets cannot be copied', { path: source })
}

/** Copies a file, link, or folder with its contents. With `overwrite` files are replaced and folders are merged. */
export async function copyTree(source: string, target: string, overwrite: boolean, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  const stats = await lstat(source)
  const existing = await lstat(target).catch(e => { if (errno(e) !== 'ENOENT') throw e; return undefined })
  if (!existing) return copyNew(source, target, stats, signal)
  if (!overwrite) throw Object.assign(new Error('Target exists'), { code: 'EEXIST', path: target })
  if (stats.isDirectory() && existing.isDirectory()) return copyChildren(source, target, true, signal)
  const temporary = beside(target)
  try {
    await copyNew(source, temporary, stats, signal)
    await replace(temporary, target, signal)
  } catch (e) {
    await removeTree(temporary).catch(() => undefined)
    throw e
  }
}

const isFolder = (path: string) => stat(path).then(s => s.isDirectory(), () => false)

/**
 * Creates a symbolic link. Windows needs to know the kind of the target and reserves links for developers and
 * administrators; everyone may create junctions, which do the same for local folders.
 */
export async function link(target: string, path: string, folder?: boolean): Promise<void> {
  if (!WINDOWS) return symlink(target, path)
  const resolved = /^([a-z]:|\\)/i.test(target) ? target : join(path, '..', target)
  const directory = folder || await isFolder(resolved)
  try { await symlink(target, path, directory ? 'dir' : 'file') } catch (e) {
    if (errno(e) !== 'EPERM') throw e
    if (!directory) throw new BackendError('access-denied', 'Windows allows links to files only in Developer Mode or for administrators', { path: fromNativePath(path), cause: e })
    await symlink(resolved, path, 'junction')
  }
}
