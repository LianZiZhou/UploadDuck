import type { Readable } from 'node:stream'
import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { DeleteFeature, MkdirOptions, OpOptions, ReadOptions, WriteOptions, WriteResult } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, makeItem } from '../util/paths.ts'
import { emptyStream, readAll } from '../util/streams.ts'
import { sealedSize } from './content.ts'
import type { FileKey, NodeType } from './content.ts'
import type { Slot } from './layout.ts'
import { decryptStream, encryptStream } from './streams.ts'
import { isNotFound, signalOf, withClearPath } from './vault.ts'
import type { Io, Vault } from './vault.ts'

const DELETE_BATCH = 500

/** Runs `fn` with errors that name the clear-text path. */
export async function located<T>(path: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch (e) { throw withClearPath(e, path) }
}

async function openHeader(vault: Vault, io: Io, content: PathRef, options?: OpOptions): Promise<FileKey> {
  const cipher = vault.layout.content
  const bytes = await readAll(await io.features.read(content, { offset: 0, length: cipher.headerSize, ...signalOf(options) })).catch((e: unknown) => { throw toBackendError(e) })
  return cipher.openHeader(bytes, 'file')
}

export async function read(vault: Vault, io: Io, ref: PathRef, options: ReadOptions = {}): Promise<Readable> {
  const { signal, offset = 0, length } = options
  const cipher = vault.layout.content
  const step = cipher.chunkSize + cipher.overhead
  if (length === 0) { await vault.get(io, ref.path, ref.type, options); return emptyStream() }
  const open = async (content: PathRef): Promise<Readable> => {
    const first = Math.floor(offset / cipher.chunkSize)
    const skip = offset % cipher.chunkSize
    const chunks = length === undefined ? undefined : Math.ceil((skip + length) / cipher.chunkSize)
    const common = { path: ref.path, skip, ...(length !== undefined && { length }) }
    if (first === 0) {
      const source = await io.features.read(content, { ...signalOf(options), ...(chunks !== undefined && { offset: 0, length: cipher.headerSize + chunks * step }) })
      return decryptStream(source, cipher, common, signal)
    }
    const file = await openHeader(vault, io, content, options)
    try {
      const source = await io.features.read(content, { offset: cipher.headerSize + first * step, ...signalOf(options), ...(chunks !== undefined && { length: chunks * step }) })
      return decryptStream(source, cipher, { ...common, file, first }, signal)
    } catch (e) {
      // The clear text ends exactly where the requested range starts.
      if (e instanceof BackendError && e.status === 416) return emptyStream()
      throw e
    }
  }
  return located(ref.path, async () => {
    try {
      return await open(await vault.content(io, ref, options))
    } catch (e) {
      if (!isNotFound(e) || ref.type === 'symlink' || ref.versionId !== undefined) throw e
      // The caller may not know that this is a link.
      if ((await vault.find(io, ref.path, 'symlink', options))?.type !== 'symlink') throw e
      return open(await vault.content(io, { path: ref.path, type: 'symlink' }, options))
    }
  })
}

/** Options for the encrypted file. Names, types, checksums and metadata of the clear text stay here. */
export function encryptedOptions(vault: Vault, options: WriteOptions): WriteOptions {
  const { size, modified, created, mode, acl, storageClass, encryption, exists, lockToken } = options
  return {
    contentType: 'application/octet-stream',
    ...signalOf(options),
    ...(size !== undefined && { size: sealedSize(vault.layout.content, size) }),
    ...(modified !== undefined && { modified }),
    ...(created !== undefined && { created }),
    ...(mode !== undefined && { mode }),
    ...(acl && { acl }),
    ...(storageClass !== undefined && { storageClass }),
    ...(encryption && { encryption }),
    ...(exists !== undefined && { exists }),
    ...(lockToken !== undefined && { lockToken }),
  }
}

/** Prepares the place for the contents of a file and returns it. */
export async function target(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<{ content: PathRef; slot: Slot }> {
  const slot = await vault.slot(io, ref.path, 'file', options)
  if (slot.container) {
    // All types share the container of a shortened name, so contents could end up next to the id of a folder.
    const present = await vault.find(io, ref.path, 'file', options)
    if (present && present.type !== 'file') throw new BackendError('conflict', undefined, { path: ref.path })
    if (!present) await vault.prepare(io, slot, options)
  } else if (slot.long) {
    await vault.prepare(io, slot, options)
  }
  return { content: await vault.content(io, { ...ref, type: 'file' }, options), slot }
}

export function writeResult(vault: Vault, path: string, slot: Slot, result: WriteResult, size: number): WriteResult {
  const { ref, attributes } = result
  const { path: _, type: __, name: ___, attributes: clear, ...ids } = vault.fileItem(path, { ...ref, attributes }, slot)
  return { ref: { path, type: 'file', ...ids }, attributes: { ...clear, size } }
}

export function write(vault: Vault, io: Io, ref: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const cipher = vault.layout.content
  return located(ref.path, async () => {
    if (ref.type === 'symlink') {
      const link = await vault.content(io, ref, options)
      return store(link, { path: link.path })
    }
    const { content, slot } = await target(vault, io, ref, options)
    return store(content, slot)
  })

  async function store(content: PathRef, slot: Slot): Promise<WriteResult> {
    const offset = options.append ? options.offset ?? 0 : 0
    const resumed = offset > 0 ? await resume(content, offset) : undefined
    const { header, file } = resumed ? { file: resumed, header: undefined } : cipher.createHeader('file')
    const encrypted = encryptStream(source, cipher, { file, first: offset / cipher.chunkSize, ...(header && { header }), ...(options.size !== undefined && { size: options.size }) }, options.signal)
    try {
      const position = resumed ? cipher.headerSize + offset / cipher.chunkSize * (cipher.chunkSize + cipher.overhead) : 0
      const size = options.size === undefined ? undefined : sealedSize(cipher, offset + options.size) - position
      const { size: _, ...rest } = encryptedOptions(vault, options)
      const result = await io.features.write!(content, encrypted, { ...rest, ...(size !== undefined && { size }), ...(resumed && { append: true, offset: position }) })
      return writeResult(vault, ref.path, slot, result, offset + encrypted.clear)
    } finally { encrypted.destroy() }
  }

  /**
   * Only complete chunks of an interrupted upload can be kept: the authentication of the last one is missing, and
   * completing it would vouch for data that nobody has checked. The caller learns where it can go on.
   */
  async function resume(content: PathRef, offset: number): Promise<FileKey> {
    const { size = 0 } = (await io.features.stat(content, signalOf(options))).attributes
    const complete = Math.max(0, Math.floor((size - cipher.headerSize) / (cipher.chunkSize + cipher.overhead))) * cipher.chunkSize
    if (offset % cipher.chunkSize !== 0 || offset > complete) {
      throw new BackendError('conflict', 'The upload cannot be continued at this position of the encrypted file.', { path: ref.path, status: `resume:${complete}` })
    }
    return openHeader(vault, io, content, options)
  }
}

export function stat(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<RemoteItem> {
  return located(ref.path, async () => {
    if (ref.versionId === undefined) return vault.item(io, ref.path, await vault.get(io, ref.path, ref.type, options), options)
    const slot = await vault.slot(io, ref.path, 'file', options)
    return vault.fileItem(ref.path, await io.features.stat(await vault.content(io, ref, options), signalOf(options)), slot)
  })
}

/** Previous versions of a file. */
export function versions(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<RemoteItem[]> {
  return located(ref.path, async () => {
    const slot = await vault.slot(io, ref.path, 'file', options)
    const { versionId: _, ...current } = await vault.content(io, ref, options)
    return (await io.features.versioning!.versions(current, options)).map(v => vault.fileItem(ref.path, v, slot))
  })
}

export async function touch(vault: Vault, io: Io, ref: PathRef, options: WriteOptions): Promise<RemoteItem> {
  const { ref: { path, type, ...ids }, attributes } = await write(vault, io, ref, emptyStream(), { ...options, size: 0 })
  return { ...makeItem(path, type, attributes), ...ids }
}

async function rejectExisting(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<void> {
  if (await vault.find(io, ref.path, ref.type, options)) throw new BackendError('conflict', undefined, { path: ref.path })
}

export function mkdir(vault: Vault, io: Io, ref: PathRef, options?: MkdirOptions): Promise<RemoteItem> {
  return located(ref.path, async () => {
    // Object stores do not mind if a folder exists. A new id for it would make its contents unreachable.
    await rejectExisting(vault, io, { path: ref.path, type: 'directory' }, options)
    const parent = await vault.folder(io, dirname(ref.path), options)
    const folder = vault.layout.newFolder()
    await vault.createStorage(io, folder, options)
    await vault.link(io, parent, ref.path, folder, options)
    if (options?.mode !== undefined && io.features.permissions) await io.features.permissions.set(vault.ref(folder.path, 'directory'), options.mode, signalOf(options))
    return vault.item(io, ref.path, await vault.get(io, ref.path, 'directory', options), options)
  })
}

export function symlink(vault: Vault, io: Io, ref: PathRef, linkTarget: string, options?: OpOptions): Promise<RemoteItem> {
  return located(ref.path, async () => {
    await rejectExisting(vault, io, { path: ref.path, type: 'symlink' }, options)
    await vault.writeLink(io, await vault.folder(io, dirname(ref.path), options), basename(ref.path), linkTarget, options)
    return vault.item(io, ref.path, await vault.get(io, ref.path, 'symlink', options), options)
  })
}

type RemoveOptions = OpOptions & { onDeleted?: (item: PathRef) => void }
/** `run` removes the remote files: deletion or trash of the server. */
export async function remove(vault: Vault, io: Io, items: PathRef[], run: DeleteFeature['run'], options: RemoveOptions = {}): Promise<void> {
  const batch: PathRef[] = []
  /** Items whose last remote file is part of the batch. */
  const finished = new Map<string, PathRef>()
  const report = (path: string) => { const item = finished.get(path); if (item) { finished.delete(path); options.onDeleted?.(item) } }
  const flush = async () => {
    if (!batch.length) return
    try { await run(batch.splice(0), { ...signalOf(options), onDeleted: raw => report(raw.path) }) } finally { vault.forgetFolders() }
    for (const path of [...finished.keys()]) report(path)
  }
  for (const item of items) {
    // Its children may be waiting in the batch and must not be found again.
    if (isFolder(item)) await flush()
    await located(item.path, async () => {
      // The vault itself is removed as it is stored, including what does not show up in it.
      const stored = item.path === vault.directory.path ? vault.tree(io, item.path, options) : vault.remains(io, item, options)
      for await (const raw of stored) {
        if (batch.length >= DELETE_BATCH) await flush()
        batch.push(raw)
      }
    })
    finished.set(batch.at(-1)!.path, item)
  }
  await flush()
}

/** Remote refs that attributes of an entry have to be set on. */
export async function carriers(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<PathRef[]> {
  if (ref.type === 'symlink') return [vault.ref((await vault.slot(io, ref.path, 'symlink', options)).path)]
  if (!isFolder(ref)) return [await vault.content(io, ref, options)]
  const { container } = await vault.slot(io, ref.path, 'directory', options)
  const storage = vault.ref((await vault.folder(io, ref.path, options)).path, 'directory')
  return container ? [vault.ref(container, 'directory'), storage] : [storage]
}

/** Clears the way for a move or copy, or rejects with `conflict`. */
async function replaceTarget(vault: Vault, io: Io, ref: PathRef, type: NodeType, overwrite: boolean, options?: OpOptions): Promise<void> {
  const present = await vault.find(io, ref.path, type, options)
  if (!present) return
  if (!overwrite || present.type === 'directory' || type === 'directory') throw new BackendError('conflict', undefined, { path: ref.path })
  // Contents are replaced in place; everything else would be left over.
  if (type !== 'file' || present.type !== 'file') await remove(vault, io, [{ path: ref.path, type: present.type }], (i, o) => io.features.delete!.run(i, o), options)
}

type RelocateOptions = OpOptions & { overwrite?: boolean }
function checkTarget(source: PathRef, to: PathRef): void {
  if (isDescendant(to.path, source.path)) throw new BackendError('invalid-argument', 'A folder cannot be placed into itself.', { path: source.path })
}

/** Renames or moves inside one vault. Folders keep their id, so their contents stay where they are. */
export function move(vault: Vault, io: Io, source: PathRef, to: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  return located(source.path, async () => {
    checkTarget(source, to)
    const entry = await vault.get(io, source.path, source.type, options)
    const parent = await vault.folder(io, dirname(to.path), options)
    const name = basename(to.path)
    const slot = vault.layout.slot(parent, name, entry.type)
    if (slot.path !== entry.slot.path) {
      await replaceTarget(vault, io, to, entry.type, options.overwrite ?? false, options)
      if (entry.type === 'file') {
        const { content } = await target(vault, io, { path: to.path, type: 'file' }, options)
        await io.features.move!.run(await vault.content(io, { ...source, type: 'file' }, options), content, { ...signalOf(options), ...(options.overwrite && { overwrite: true }) })
        if (entry.slot.container) await discard(entry.slot.container)
      } else {
        const data = entry.type === 'directory' ? await vault.folder(io, source.path, options) : await vault.readLink(io, entry.slot.path, options)
        if (typeof data === 'string') await vault.writeLink(io, parent, name, data, options)
        else await vault.link(io, parent, to.path, data, options)
        // The new entry is complete before the old one goes: an interruption leaves two names, never none.
        if (entry.slot.container) await discard(entry.slot.container)
        else await io.features.delete!.run([vault.ref(entry.slot.path)], signalOf(options))
      }
      vault.forgetFolders()
    }
    return vault.item(io, to.path, await vault.get(io, to.path, entry.type, options), options)
  })

  async function discard(container: string): Promise<void> {
    const refs: PathRef[] = []
    for await (const ref of vault.tree(io, container, options)) refs.push(ref)
    await io.features.delete!.run(refs, signalOf(options))
  }
}

/** Copies inside one vault without decrypting the contents. Folders are copied with everything below them. */
export function copy(vault: Vault, io: Io, source: PathRef, to: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  return located(source.path, async () => {
    checkTarget(source, to)
    const entry = await vault.get(io, source.path, source.type, options)
    if (entry.type === 'directory') {
      const created = await mkdir(vault, io, { path: to.path, type: 'directory' }, options)
      const children: RemoteItem[] = []
      for await (const items of vault.list(io, source.path, options)) children.push(...items)
      for (const child of children) await copy(vault, io, child, { path: joinPath(to.path, child.name), type: child.type }, options)
      return created
    }
    await replaceTarget(vault, io, to, entry.type, options.overwrite ?? false, options)
    if (entry.type === 'symlink') {
      await vault.writeLink(io, await vault.folder(io, dirname(to.path), options), basename(to.path), await vault.readLink(io, entry.slot.path, options), options)
    } else {
      const { content } = await target(vault, io, { path: to.path, type: 'file' }, options)
      await io.features.copy!.run(await vault.content(io, { ...source, type: 'file' }, options), content, { ...signalOf(options), ...(options.overwrite && { overwrite: true }) })
    }
    return vault.item(io, to.path, await vault.get(io, to.path, entry.type, options), options)
  })
}
