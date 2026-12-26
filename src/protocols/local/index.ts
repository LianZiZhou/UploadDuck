import { constants, lstatSync, statSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { chmod, chown, lstat, mkdir, open, rename, stat, statfs, unlink, utimes } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type {
  Checksum, ChecksumAlgorithm, CopyFeature, DeleteFeature, MkdirOptions, MoveFeature, OpOptions, PathRef, PermissionFeature, ProtocolModule,
  Quota, ReadOptions, RemoteItem, SessionFeatures, TimestampFeature, WriteAttributes, WriteOptions, WriteResult,
} from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { createHasher } from '../../core/util/checksum.ts'
import { isRoot, makeItem, refOf } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import { Accounts } from './accounts.ts'
import { descriptors } from './descriptor.ts'
import { attempt, errno } from './errors.ts'
import { listItems, readItem } from './items.ts'
import { assertCreatable, fromNativePath, isVolume, toNativePath } from './paths.ts'
import { removeTree, whenReleased } from './remove.ts'
import { beside, replace, replaceContents, writeAll } from './replace.ts'
import { FileReader } from './stream.ts'
import { copyTree, isInside, link, sameFile } from './tree.ts'

const WINDOWS = process.platform === 'win32'

/** Volumes and the root itself cannot be moved, replaced or deleted. */
function assertChangeable(path: string): void {
  if (!belowVolume({ path, type: 'directory' })) throw new BackendError('unsupported', 'A drive cannot be moved or deleted', { path })
}

function belowVolume(...refs: PathRef[]): boolean {
  return refs.every(({ path }) => !isRoot(path) && !isVolume(path))
}

/** Whether files can be renamed from one place to the other, which only works inside one file system. */
function sameVolume(source: PathRef, target: PathRef): boolean {
  if (!belowVolume(source, target)) return false
  try {
    const from = toNativePath(source.path), to = toNativePath(target.path)
    // Folders can be mount points, so comparing drive letters is not enough. Missing files are reported by the operation.
    return lstatSync(from).dev === statSync(dirname(to)).dev
  } catch (e) {
    return errno(e) === 'ENOENT'
  }
}

async function exists(native: string): Promise<boolean> {
  try { await lstat(native); return true } catch (e) { if (errno(e) === 'ENOENT') return false; throw e }
}

function assertRegular(file: boolean, path: string): void {
  if (!file) throw new BackendError('unsupported', 'This is not a regular file', { path })
}

/** Renames a file to another path that already leads to it. */
async function renameOntoItself(from: string, to: string, target: string, overwrite: boolean): Promise<void> {
  const fold = (name: string) => name.normalize('NFC').toLowerCase()
  if (fold(from) === fold(to)) return whenReleased(() => rename(from, to))
  // Hard links are two names, of which one has to go. Otherwise it is the only one, reached through a link or in another
  // spelling, and must not be deleted. It turns out as soon as the old name is out of the way.
  const aside = beside(from)
  await whenReleased(() => rename(from, aside))
  try {
    if (!await exists(to)) return await rename(aside, to)
    if (!overwrite) throw targetExists(target)
    await ((await lstat(aside)).nlink > 1 ? unlink(aside) : rename(aside, to))
  } catch (e) {
    await rename(aside, from)
    throw e
  }
}

function targetExists(path: string): BackendError {
  return new BackendError('conflict', 'A file with this name already exists', { path })
}

/** Writes `source` into an open file from `offset` on, where the file ends afterwards. */
async function receive(file: FileHandle, path: string, source: Readable, offset: number, options: WriteOptions): Promise<void> {
  const { signal, size, checksum } = options
  const hasher = checksum && offset === 0 ? createHasher(checksum.algorithm) : undefined
  let position = offset
  await pipeline(source, async (chunks: AsyncIterable<Buffer>) => {
    for await (const chunk of chunks) {
      // What is there already only goes when something takes its place.
      if (position === offset) await file.truncate(offset)
      hasher?.update(chunk)
      await writeAll(file, chunk, position)
      position += chunk.length
    }
  }, signal ? { signal } : {})
  await file.truncate(position)
  if (size !== undefined && position - offset !== size) {
    throw new BackendError('interoperability', `Expected ${size} bytes but received ${position - offset}`, { path })
  }
  if (hasher && hasher.digest() !== checksum!.hash.toLowerCase()) {
    await file.truncate(0) // a resumed upload would take the file for complete
    throw new BackendError('checksum-mismatch', undefined, { path })
  }
}

/** Everyone who may write to a file can change its contents, but only the owner these. The caller sees in the attributes what was not possible. */
async function setAttributes(file: FileHandle, { mode, modified }: WriteAttributes): Promise<void> {
  const permitted = (e: unknown) => { if (!['EPERM', 'EACCES'].includes(errno(e))) throw e }
  if (mode !== undefined && !WINDOWS) await file.chmod(mode).catch(permitted)
  if (modified !== undefined) await file.utimes(Date.now() / 1000, modified / 1000).catch(permitted)
}

class LocalSession extends BaseSession {
  readonly #accounts = new Accounts()

  override get concurrent(): boolean { return true }
  protected async open(): Promise<void> { /* the disk is always there */ }
  protected async shutdown(): Promise<void> { /* nothing is kept open */ }

  readonly features: SessionFeatures = {
    home: async () => ({ path: fromNativePath(homedir()), type: 'directory' }),
    list: (directory, options) => listItems(directory.path, this.#accounts, options),
    stat: (ref, options) => this.#stat(ref.path, options),
    read: (file, options) => this.#read(file, options),
    checksum: (file, algorithm, options) => this.#checksum(file, algorithm, options),
    quota: options => this.#quota(options),
    ...(!this.host.readOnly && {
      write: (file: PathRef, source: Readable, options: WriteOptions) => this.#write(file, source, options),
      mkdir: (directory: PathRef, options?: MkdirOptions) => this.#mkdir(directory, options),
      touch: (file: PathRef, options?: WriteAttributes & OpOptions) => this.#touch(file, options),
      symlink: (ref: PathRef, target: string, options?: OpOptions) => this.#symlink(ref, target, options),
      move: { supported: sameVolume, recursive: true, run: (...args) => this.#move(...args) } satisfies MoveFeature,
      copy: { supported: belowVolume, recursive: true, run: (...args) => this.#copy(...args) } satisfies CopyFeature,
      delete: { recursive: true, run: (items, options) => this.#delete(items, options) } satisfies DeleteFeature,
      timestamps: { set: (item, times, options) => this.#setTimes(item, times, options) } satisfies TimestampFeature,
      ...(!WINDOWS && { permissions: this.#permissions() }),
    }),
  }

  #stat(path: string, options: OpOptions = {}): Promise<RemoteItem> {
    return attempt(path, options.signal, async () => WINDOWS && isRoot(path) ? makeItem('/', 'directory') : readItem(path, this.#accounts))
  }

  async #read(file: PathRef, options: ReadOptions = {}): Promise<Readable> {
    const { offset = 0, length = Infinity, signal } = options
    const native = toNativePath(file.path)
    return attempt(file.path, signal, async () => {
      // Opening a pipe would block until somebody writes to it.
      assertRegular((await stat(native)).isFile(), file.path)
      if (length === 0) return emptyStream()
      const handle = await open(native, 'r')
      if (signal?.aborted) { await handle.close(); throw new BackendError('canceled') }
      return new FileReader(handle, file.path, offset, length, signal)
    })
  }

  /** What has arrived of a new file before a failure stays, so that the upload can be resumed. An existing one is replaced at the end. */
  async #write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { path } = file
    try {
      assertCreatable(path)
      const native = toNativePath(path)
      await attempt(path, options.signal, async () => {
        const found = await stat(native).catch(() => undefined)
        if (found) assertRegular(found.isFile(), path)
        // Not truncating while opening also keeps hidden files writable, which Windows would refuse to replace.
        const handle = await open(native, constants.O_WRONLY | constants.O_CREAT, options.mode ?? 0o666)
        try {
          const { size: present } = await handle.stat()
          const offset = options.append ? options.offset ?? present : 0
          if (offset > present) throw new BackendError('conflict', `Cannot append at ${offset}, the file has only ${present} bytes`, { path })
          const fill = (target: FileHandle) => receive(target, path, source, offset, options)
          await (offset === 0 && present > 0 ? replaceContents(handle, native, fill) : fill(handle))
          await setAttributes(handle, options)
        } finally { await handle.close() }
      })
    } catch (e) {
      source.destroy()
      throw e
    }
    const item = await this.#stat(path)
    return { ref: { path, type: 'file' }, attributes: item.attributes }
  }

  async #mkdir(directory: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
    const { path } = directory
    assertCreatable(path)
    const native = toNativePath(path)
    await attempt(path, options.signal, async () => {
      await mkdir(native, options.mode === undefined ? undefined : { mode: options.mode })
      if (options.mode !== undefined && !WINDOWS) await chmod(native, options.mode)
    })
    return this.#stat(path, options)
  }

  async #touch(file: PathRef, options: WriteAttributes & OpOptions = {}): Promise<RemoteItem> {
    const { path } = file
    assertCreatable(path)
    const native = toNativePath(path)
    await attempt(path, options.signal, async () => {
      const handle = await open(native, 'wx', options.mode ?? 0o666)
      try { await setAttributes(handle, options) } finally { await handle.close() }
    })
    return this.#stat(path, options)
  }

  async #symlink(ref: PathRef, target: string, options: OpOptions = {}): Promise<RemoteItem> {
    assertCreatable(ref.path)
    const native = toNativePath(ref.path)
    const raw = !WINDOWS ? target : target.startsWith('/') ? toNativePath(target) : target.replaceAll('/', '\\')
    await attempt(ref.path, options.signal, () => link(raw, native))
    return this.#stat(ref.path, options)
  }

  async #move(source: PathRef, target: PathRef, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    const { signal, overwrite = false } = options
    const { from, to } = await this.#route('moved', source, target, signal)
    await attempt(target.path, signal, async () => {
      if (!await exists(to)) return whenReleased(() => rename(from, to), signal)
      if (await sameFile(from, to)) return renameOntoItself(from, to, target.path, overwrite)
      if (!overwrite) throw targetExists(target.path)
      await replace(from, to, signal)
    })
    return this.#stat(target.path)
  }

  /** Checks the ends of a move or copy and returns their native paths. */
  async #route(how: 'moved' | 'copied', source: PathRef, target: PathRef, signal?: AbortSignal): Promise<{ from: string; to: string }> {
    assertChangeable(source.path)
    assertChangeable(target.path)
    assertCreatable(target.path)
    const from = toNativePath(source.path), to = toNativePath(target.path)
    const stats = await attempt(source.path, signal, () => lstat(from))
    await attempt(target.path, signal, async () => {
      if (stats.isDirectory() && await isInside(to, from)) throw new BackendError('invalid-argument', how === 'moved' ? 'A folder cannot be moved into itself' : 'A folder cannot be copied into itself', { path: target.path })
      if (await exists(to) && await isInside(from, to)) throw new BackendError('invalid-argument', 'A folder cannot be replaced by something inside of it', { path: target.path })
    })
    return { from, to }
  }

  async #copy(source: PathRef, target: PathRef, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    const { signal, overwrite = false } = options
    const { from, to } = await this.#route('copied', source, target, signal)
    await attempt(target.path, signal, async () => {
      if (await exists(to) && await sameFile(from, to)) throw new BackendError('conflict', 'A file cannot be copied onto itself', { path: target.path })
      await copyTree(from, to, overwrite, signal)
    })
    return this.#stat(target.path)
  }

  async #delete(items: PathRef[], options: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
    for (const item of items) {
      const { path, type } = item
      assertChangeable(path)
      const native = toNativePath(path)
      await attempt(path, options.signal, async () => {
        // Something else may have taken the place of the item since it was listed.
        if (type !== 'directory' && (await lstat(native)).isDirectory()) throw new BackendError('conflict', 'The file has been replaced by a folder', { path })
        await removeTree(native, options.signal)
      })
      options.onDeleted?.(refOf(item))
    }
  }

  /** Node cannot change creation dates; they are ignored next to a modification date and refused alone. */
  async #setTimes(item: PathRef, times: { modified?: number; created?: number }, options: OpOptions = {}): Promise<void> {
    const { modified } = times
    if (modified === undefined) {
      if (times.created !== undefined) throw new BackendError('unsupported', 'Creation dates of local files cannot be changed', { path: item.path })
      return
    }
    const native = toNativePath(item.path)
    await attempt(item.path, options.signal, async () => utimes(native, (await stat(native)).atimeMs / 1000, modified / 1000))
  }

  #permissions(): PermissionFeature {
    const own = (item: PathRef, user: number, group: number, signal?: AbortSignal) => attempt(item.path, signal, () => chown(toNativePath(item.path), user, group))
    return {
      set: (item, mode, options) => attempt(item.path, options?.signal, () => chmod(toNativePath(item.path), mode)),
      setOwner: async (item, owner, options) => own(item, await this.#accounts.id('user', owner), -1, options?.signal),
      setGroup: async (item, group, options) => own(item, -1, await this.#accounts.id('group', group), options?.signal),
    }
  }

  async #checksum(file: PathRef, algorithm: ChecksumAlgorithm = 'sha256', options: OpOptions = {}): Promise<Checksum | undefined> {
    const hasher = createHasher(algorithm)
    for await (const chunk of await this.#read(file, options)) hasher.update(chunk as Buffer)
    return { algorithm, hash: hasher.digest() }
  }

  #quota(options: OpOptions & { path?: PathRef } = {}): Promise<Quota> {
    const path = options.path && !(WINDOWS && isRoot(options.path)) ? options.path.path : fromNativePath(homedir())
    return attempt(path, options.signal, async () => {
      const { bsize, blocks, bfree, bavail } = await statfs(toNativePath(path))
      return { used: (blocks - bfree) * bsize, available: bavail * bsize }
    })
  }
}

export const protocol: ProtocolModule = {
  descriptors,
  resumeUpload: true,
  createSession: (host, descriptor, context) => new LocalSession(host, descriptor, context),
}
