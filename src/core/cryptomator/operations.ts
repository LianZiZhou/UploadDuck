import type { Readable } from 'node:stream'
import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type { DeleteFeature, MkdirOptions, OpOptions, ReadOptions, WriteOptions, WriteResult } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, makeItem } from '../util/paths.ts'
import { emptyStream, readAll } from '../util/streams.ts'
import { sealedSize } from './content.ts'
import type { FileKey, NodeType } from './content.ts'
import { entryPath } from './layout.ts'
import type { Slot } from './layout.ts'
import { decryptStream, encryptStream } from './streams.ts'
import { isNotFound, signalOf, withClearPath } from './vault.ts'
import type { Entry, Io, Vault } from './vault.ts'

const DELETE_BATCH = 500
/** Every chunk is authenticated here, so the protocol need not be able to do that for a part of a file. */
const RANGE = { unverified: true }

/** Runs `fn` with errors that name the clear-text path. */
export async function located<T>(path: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch (e) { throw withClearPath(e, path) }
}
/** The same for an operation inside of `vault`, which keeps its keys until the operation has ended. */
export function within<T>(vault: Vault, path: string, fn: () => Promise<T>): Promise<T> { return located(path, () => vault.use(fn)) }

async function openHeader(vault: Vault, io: Io, content: PathRef, options?: OpOptions): Promise<FileKey> {
  const cipher = vault.layout.content
  const bytes = await readAll(await io.features.read(content, { offset: 0, length: cipher.headerSize, ...RANGE, ...signalOf(options) }), cipher.headerSize).catch((e: unknown) => { throw toBackendError(e) })
  return cipher.openHeader(bytes, 'file')
}

export async function read(vault: Vault, io: Io, ref: PathRef, options: ReadOptions = {}): Promise<Readable> {
  const { signal, offset = 0, length } = options
  const cipher = vault.layout.content
  const step = cipher.chunkSize + cipher.overhead
  if (length === 0) { await within(vault, ref.path, () => vault.get(io, ref.path, ref.type, options)); return emptyStream() }
  const open = async (content: PathRef): Promise<Readable> => {
    const first = Math.floor(offset / cipher.chunkSize)
    const skip = offset % cipher.chunkSize
    const chunks = length === undefined ? undefined : Math.ceil((skip + length) / cipher.chunkSize)
    const common = { path: ref.path, skip, ...(length !== undefined && { length }) }
    if (first === 0) {
      const source = await io.features.read(content, { ...signalOf(options), ...(chunks !== undefined && { offset: 0, length: cipher.headerSize + chunks * step, ...RANGE }) })
      return decryptStream(source, cipher, common, signal)
    }
    const file = await openHeader(vault, io, content, options)
    try {
      const source = await io.features.read(content, { offset: cipher.headerSize + first * step, ...RANGE, ...signalOf(options), ...(chunks !== undefined && { length: chunks * step }) })
      return decryptStream(source, cipher, { ...common, file, first }, signal)
    } catch (e) {
      // The clear text ends exactly where the requested range starts.
      if (e instanceof BackendError && e.status === 416) return emptyStream()
      throw e
    }
  }
  // The keys are needed until the last chunk has been decrypted.
  const release = vault.hold()
  const find = () => located(ref.path, async () => {
    try {
      return await open(await vault.content(io, ref, options))
    } catch (e) {
      if (!isNotFound(e) || ref.type === 'symlink' || ref.versionId !== undefined) throw e
      // The caller may not know that this is a link.
      if ((await vault.find(io, ref.path, 'symlink', options))?.type !== 'symlink') throw e
      return open(await vault.content(io, { path: ref.path, type: 'symlink' }, options))
    }
  })
  try { return (await find()).once('close', release) } catch (e) { release(); throw e }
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

/** Runs `store` with the place for the contents of a file. */
export async function target<T>(vault: Vault, io: Io, ref: PathRef, options: OpOptions | undefined, store: (content: PathRef, slot: Slot) => Promise<T>): Promise<T> {
  const slot = await vault.slot(io, ref.path, 'file', options)
  return vault.fill(io, slot, async () => {
    // All types share the container of a shortened name, so contents could end up next to the id of a folder.
    const present = slot.container === undefined ? undefined : await vault.find(io, ref.path, 'file', options)
    if (present && present.type !== 'file') throw new BackendError('conflict', undefined, { path: ref.path })
    if (present) await vault.repairLongName(io, slot, options)
    else if (slot.long) await vault.prepare(io, slot, options)
    const result = await store(await vault.content(io, { ...ref, type: 'file' }, options), slot)
    await vault.confirm(io, ref.path, slot, options)
    return result
  })
}

export function writeResult(vault: Vault, path: string, slot: Slot, result: WriteResult, size: number): WriteResult {
  const { ref, attributes } = result
  const { path: _, type: __, name: ___, attributes: clear, ...ids } = vault.fileItem(path, { ...ref, attributes }, slot)
  return { ref: { path, type: 'file', ...ids }, attributes: { ...clear, size } }
}

export function write(vault: Vault, io: Io, ref: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
  const cipher = vault.layout.content
  return within(vault, ref.path, async () => {
    vault.renew()
    if (ref.type === 'symlink') {
      const link = await vault.content(io, ref, options)
      return store(link, { path: link.path })
    }
    return target(vault, io, ref, options, store)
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
      // Some servers continue at the end of the file whatever they are told. The mixture could not be decrypted.
      if (resumed && (await io.features.stat(content, signalOf(options))).attributes.size !== sealedSize(cipher, offset + encrypted.clear)) {
        throw new BackendError('interoperability', 'The server has not continued the file at the right position. Upload it again.')
      }
      return writeResult(vault, ref.path, slot, result, offset + encrypted.clear)
    } finally { encrypted.destroy() }
  }

  /**
   * Only complete chunks of an interrupted upload can be kept: the authentication of the last one is missing, and
   * completing it would vouch for data that nobody has checked. The caller learns where it can go on, which is never behind the
   * position it has asked for: it may know that the data is not reliable from there on.
   */
  async function resume(content: PathRef, offset: number): Promise<FileKey> {
    const { size = 0 } = (await io.features.stat(content, signalOf(options))).attributes
    const complete = Math.max(0, Math.floor((size - cipher.headerSize) / (cipher.chunkSize + cipher.overhead))) * cipher.chunkSize
    if (offset % cipher.chunkSize !== 0 || offset > complete) {
      throw new BackendError('conflict', 'The upload cannot be continued at this position of the encrypted file.', { path: ref.path, status: `resume:${Math.min(complete, offset - offset % cipher.chunkSize)}` })
    }
    return openHeader(vault, io, content, options)
  }
}

export function stat(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<RemoteItem> {
  return within(vault, ref.path, async () => {
    if (ref.versionId === undefined) return vault.item(io, ref.path, await vault.get(io, ref.path, ref.type, options), options)
    const slot = await vault.slot(io, ref.path, 'file', options)
    return vault.fileItem(ref.path, await io.features.stat(await vault.content(io, ref, options), signalOf(options)), slot)
  })
}

/** Previous versions of a file. */
export function versions(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<RemoteItem[]> {
  return within(vault, ref.path, async () => {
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
  return within(vault, ref.path, async () => {
    vault.renew()
    // Object stores do not mind if a folder exists. A new id for it would make its contents unreachable.
    await rejectExisting(vault, io, { path: ref.path, type: 'directory' }, options)
    await vault.createFolder(io, ref.path, options)
    if (options?.mode !== undefined && io.features.permissions) await io.features.permissions.set(vault.ref((await vault.folder(io, ref.path, options)).path, 'directory'), options.mode, signalOf(options))
    return vault.item(io, ref.path, await vault.get(io, ref.path, 'directory', options), options)
  })
}

export function symlink(vault: Vault, io: Io, ref: PathRef, linkTarget: string, options?: OpOptions): Promise<RemoteItem> {
  return within(vault, ref.path, async () => {
    vault.renew()
    await rejectExisting(vault, io, { path: ref.path, type: 'symlink' }, options)
    const parent = await vault.folder(io, dirname(ref.path), options)
    await vault.writeLink(io, parent, basename(ref.path), linkTarget, options)
    await vault.confirm(io, ref.path, vault.layout.slot(parent, basename(ref.path), 'symlink'), options)
    return vault.item(io, ref.path, await vault.get(io, ref.path, 'symlink', options), options)
  })
}

type RemoveOptions = OpOptions & { onDeleted?: (item: PathRef) => void }
/** `run` removes the remote files: deletion or trash of the server. */
export function remove(vault: Vault, io: Io, items: PathRef[], run: DeleteFeature['run'], options: RemoveOptions = {}): Promise<void> {
  return vault.use(() => removeAll(vault, io, items, run, options))
}
async function removeAll(vault: Vault, io: Io, items: PathRef[], run: DeleteFeature['run'], options: RemoveOptions): Promise<void> {
  vault.renew()
  const batch: PathRef[] = []
  /** Items whose last remote file is part of the batch. */
  const finished = new Map<string, PathRef>()
  const report = (path: string) => { const item = finished.get(path); if (item) { finished.delete(path); options.onDeleted?.(item) } }
  const flush = async () => {
    if (!batch.length) return
    const refs = batch.splice(0)
    try { await run(refs, { ...signalOf(options), onDeleted: raw => report(raw.path) }) } catch (e) { await vault.tidyAll(io, refs); throw e } finally { vault.forgetFolders() }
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
export function carriers(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<PathRef[]> {
  return within(vault, ref.path, () => findCarriers(vault, io, ref, options))
}
async function findCarriers(vault: Vault, io: Io, ref: PathRef, options?: OpOptions): Promise<PathRef[]> {
  vault.renew()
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
/** A folder below itself could not be reached any more. Links can hide that, and so can another client that has moved a folder. */
async function checkTarget(vault: Vault, io: Io, source: PathRef, type: NodeType, to: PathRef, options?: OpOptions): Promise<void> {
  if (type !== 'directory') return
  const itself = (await vault.lineage(io, source.path, options)).at(-1)!
  if (isDescendant(to.path, source.path) || (await vault.lineage(io, dirname(to.path), options)).some(f => f.path === itself.path)) {
    throw new BackendError('invalid-argument', 'A folder cannot be placed into itself.', { path: source.path })
  }
}

/** The full name of a shortened entry is inside of its container, where a rename of the container would not change it. */
const namedInside = (slot: Slot) => slot.container !== undefined && slot.long !== undefined && !slot.long.beside

/** Renames or moves inside one vault. Folders keep their id, so their contents stay where they are. */
export function move(vault: Vault, io: Io, source: PathRef, to: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  return within(vault, source.path, async () => {
    // In a folder that is gone, the entry would be out of reach under both names.
    vault.forgetFolders()
    const entry = await vault.get(io, source.path, source.type, options)
    const slot = await vault.slot(io, to.path, entry.type, options)
    if (entryPath(slot) !== entryPath(entry.slot)) {
      await checkTarget(vault, io, source, entry.type, to, options)
      // A damaged link must not cost the entry that it would replace.
      if (entry.type === 'symlink') await vault.readLink(io, entry.slot.path, options)
      await replaceTarget(vault, io, to, entry.type, options.overwrite ?? false, options)
      try { await relocate(vault, io, source, entry, to, slot, options) } finally { vault.forgetFolders() }
    }
    return vault.item(io, to.path, await vault.get(io, to.path, entry.type, options), options)
  })
}

async function relocate(vault: Vault, io: Io, source: PathRef, { slot: from, type }: Entry, to: PathRef, slot: Slot, options: RelocateOptions): Promise<void> {
  const { move } = io.features
  const overwrite = options.overwrite ? { overwrite: true } : {}
  const place = (s: Slot) => vault.ref(entryPath(s), s.container === undefined ? 'file' : 'directory')
  if (!namedInside(from) && !namedInside(slot) && move?.supported(place(from), place(slot)) && (from.container === undefined || move.recursive)) {
    // One step on the server: there is no moment with two names or none.
    if (slot.long) await vault.prepare(io, { path: slot.path, long: slot.long }, options)
    try {
      await move.run(from.container === undefined && type === 'file' ? await vault.content(io, { ...source, type }, options) : place(from), place(slot), { ...signalOf(options), ...(type === 'file' && overwrite) })
    } catch (e) { await vault.tidy(io, from, true); throw e }
    if (from.long?.beside) await io.features.delete!.run([vault.ref(from.long.path)], signalOf(options))
    return
  }
  if (type === 'file') {
    try {
      await target(vault, io, { path: to.path, type }, options, async content => { await move!.run(await vault.content(io, { ...source, type }, options), content, { ...signalOf(options), ...overwrite }) })
    } finally {
      // What is left of the old name is empty once the file has the new one, also when only the answer got lost.
      await vault.tidy(io, from, true)
    }
    return
  }
  if (type === 'directory') await vault.link(io, await vault.folder(io, dirname(to.path), options), to.path, await vault.folder(io, source.path, options), options)
  else await vault.writeLink(io, await vault.folder(io, dirname(to.path), options), basename(to.path), await vault.readLink(io, from.path, options), options)
  // The new entry is complete before the old one goes: an interruption leaves two names, never none.
  try { await vault.discardEntry(io, from, options) } catch (e) {
    // Whoever deletes one of two names of a folder deletes the contents of both.
    if (await vault.isComplete(io, from)) await vault.discardEntry(io, slot)
    else await vault.tidy(io, from, true)
    throw e
  }
}

/** Copies inside one vault without decrypting the contents. Folders are copied with everything below them. */
export function copy(vault: Vault, io: Io, source: PathRef, to: PathRef, options: RelocateOptions = {}): Promise<RemoteItem> {
  return within(vault, source.path, async () => {
    vault.renew()
    const entry = await vault.get(io, source.path, source.type, options)
    await checkTarget(vault, io, source, entry.type, to, options)
    if (entry.type === 'directory') {
      // Fails before anything is created when some entries cannot be read.
      const children: RemoteItem[] = []
      for await (const items of vault.list(io, source.path, options)) children.push(...items)
      const created = await mkdir(vault, io, { path: to.path, type: 'directory' }, options)
      for (const child of children) await copy(vault, io, child, { path: joinPath(to.path, child.name), type: child.type }, options)
      return created
    }
    const link = entry.type === 'symlink' ? await vault.readLink(io, entry.slot.path, options) : undefined
    await replaceTarget(vault, io, to, entry.type, options.overwrite ?? false, options)
    if (link !== undefined) {
      await vault.writeLink(io, await vault.folder(io, dirname(to.path), options), basename(to.path), link, options)
    } else {
      await target(vault, io, { path: to.path, type: 'file' }, options, async content => {
        await io.features.copy!.run(await vault.content(io, { ...source, type: 'file' }, options), content, { ...signalOf(options), ...(options.overwrite && { overwrite: true }) })
      })
    }
    return vault.item(io, to.path, await vault.get(io, to.path, entry.type, options), options)
  })
}
