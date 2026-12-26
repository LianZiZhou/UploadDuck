import type { PathRef, RemoteItem } from '../contracts/item.ts'
import type {
  AclFeature, ArchiveFeature, CdnFeature, CopyFeature, DeleteFeature, EncryptionFeature, ListOptions, LockFeature, MetadataFeature, MoveFeature,
  MultipartFeature, MultipartUpload, OpOptions, PermissionFeature, RestoreFeature, Session, SessionFeatures, ShareFeature, StorageClassFeature,
  TimestampFeature, VersioningFeature,
} from '../contracts/session.ts'
import { BackendError } from '../errors.ts'
import { globToRegExp } from '../util/glob.ts'
import { isDescendant, isFolder, joinPath } from '../util/paths.ts'
import * as parts from './multipart.ts'
import * as operations from './operations.ts'
import { vaultFailure } from './primitives.ts'
import { signalOf } from './vault.ts'
import type { Io, Vault } from './vault.ts'

/** Clear text in one chunk; the Unified Vault Format has a little less. */
const MAX_CHUNK = 32 * 1024

/** Vaults known to the service. */
export interface Registry {
  /** Unlocked vault that contains `path` or starts there. */
  at(path: string): Vault | undefined
  unlocked(): Vault[]
  /** Rejects paths in a vault that is not open, or is reached in another spelling, where clear text would be stored. */
  guard(features: SessionFeatures, path: string, options?: OpOptions): Promise<void>
  /** See `VaultService`. */
  protect(features: SessionFeatures, paths: string[], options?: OpOptions): Promise<void>
  /** The folder is gone, and with it all vaults at or below it. */
  removed(path: string): void
}

/**
 * All keys have to be listed, optional ones as well: additions to the contract can neither bypass the encryption nor get
 * lost unnoticed. Conditional spreads would hide a missing key from the compiler.
 */
type Complete<T> = { [K in keyof Required<T>]: T[K] }

export function wrapSession(session: Session, registry: Registry): Session {
  return {
    get host() { return session.host },
    get descriptor() { return session.descriptor },
    get connected() { return session.connected },
    get concurrent() { return session.concurrent },
    get encrypted() { return session.encrypted },
    get features() { return wrapFeatures({ features: session.features, concurrent: session.concurrent }, registry) },
    connect: signal => session.connect(signal),
    close: () => session.close(),
    ping: session.ping && (signal => session.ping!(signal)),
  } satisfies Complete<Session>
}

type RemoveOptions = OpOptions & { onDeleted?: (item: PathRef) => void }

function wrapFeatures(io: Io, registry: Registry): SessionFeatures {
  const f = io.features
  const active = registry.unlocked().length > 0
  const writable = !!(f.write && f.mkdir && f.delete)
  /** The vault of an entry; the folder of the vault itself is an ordinary one. */
  const inside = (ref: PathRef): Vault | undefined => {
    const vault = registry.at(ref.path)
    return vault && ref.path !== vault.directory.path ? vault : undefined
  }
  const unsupported = (ref: PathRef) => new BackendError('unsupported', 'This is not possible inside of a vault.', { path: ref.path })
  /** Stands for an entry where the server only needs to know what kind of path it is. */
  const placeholder = (vault: Vault, name: 'source' | 'target'): PathRef => vault.ref(joinPath(vault.layout.root.path, name))
  /** Remote file or folder with the attributes of an entry. */
  const carrier = async (ref: PathRef, options?: OpOptions): Promise<PathRef> => (await carriers(ref, options))[0]!
  const carriers = async (ref: PathRef, options?: OpOptions): Promise<PathRef[]> => {
    const vault = inside(ref)
    return vault ? operations.carriers(vault, io, ref, options) : [ref]
  }
  const each = async (ref: PathRef, options: OpOptions | undefined, run: (raw: PathRef) => Promise<void>) => {
    const targets = await carriers(ref, options)
    await operations.located(ref.path, async () => { for (const raw of targets) await run(raw) })
  }

  const features: Complete<SessionFeatures> = {
    home: options => f.home(options),
    async *list(directory, options) {
      const vault = registry.at(directory.path)
      yield* vault ? vault.list(io, directory.path, options) : f.list(directory, options)
    },
    async stat(ref, options) {
      const vault = inside(ref)
      return vault ? operations.stat(vault, io, ref, options) : f.stat(ref, options)
    },
    async read(ref, options) {
      const vault = inside(ref)
      return vault ? operations.read(vault, io, ref, options) : f.read(ref, options)
    },
    // Chunks are authenticated one by one, whatever the server or its protocol can tell about ranges.
    ranges: f.ranges && (async (ref, options) => inside(ref) ? true : f.ranges!(ref, options)),
    write: f.write && (async (ref, source, options) => {
      const vault = inside(ref)
      if (vault) return operations.write(vault, io, ref, source, options)
      await registry.guard(f, ref.path, options)
      return f.write!(ref, source, options)
    }),
    // A gap in the encrypted file makes its whole chunk unreadable. The second chunk covers the header and what encryption adds.
    writeWindow: f.writeWindow && f.writeWindow + 2 * MAX_CHUNK,
    marksIncomplete: f.marksIncomplete,
    mkdir: f.mkdir && (async (ref, options) => {
      const vault = inside(ref)
      if (vault) return operations.mkdir(vault, io, ref, options)
      await registry.guard(f, ref.path, options)
      return f.mkdir!(ref, options)
    }),
    touch: f.touch && (async (ref, options) => {
      const vault = inside(ref)
      if (vault) return operations.touch(vault, io, ref, options ?? {})
      await registry.guard(f, ref.path, options)
      return f.touch!(ref, options)
    }),
    symlink: f.symlink || (active && writable) ? async (ref, target, options) => {
      const vault = inside(ref)
      if (vault) return operations.symlink(vault, io, ref, target, options)
      await registry.guard(f, ref.path, options)
      if (!f.symlink) throw new BackendError('unsupported', 'This server has links in vaults only.', { path: ref.path })
      return f.symlink(ref, target, options)
    } : undefined,
    move: f.move || (active && writable) ? {
      recursive: f.move?.recursive ?? true,
      supported(source, target) {
        const vault = inside(source)
        if (vault !== inside(target)) return false
        if (!vault) return f.move?.supported(source, target) ?? false
        // Folders and links are moved by writing their small files anew.
        return writable && (isFolder(source) || source.type === 'symlink' || (f.move?.supported(placeholder(vault, 'source'), placeholder(vault, 'target')) ?? false))
      },
      async run(source, target, options) {
        const vault = inside(source)
        if (vault !== inside(target)) throw unsupported(source)
        if (vault) return operations.move(vault, io, source, target, options)
        await registry.guard(f, target.path, options)
        await registry.protect(f, [source.path], options)
        if (!f.move) throw new BackendError('unsupported', undefined, { path: source.path })
        const item = await f.move.run(source, target, options)
        registry.removed(source.path)
        return item
      },
    } satisfies Complete<MoveFeature> : undefined,
    copy: f.copy && ({
      recursive: f.copy.recursive,
      supported(source, target) {
        const vault = inside(source)
        if (vault !== inside(target)) return false
        if (!vault) return f.copy!.supported(source, target)
        return writable && vault.layout.content.copyable && f.copy!.supported(placeholder(vault, 'source'), placeholder(vault, 'target'))
      },
      async run(source, target, options) {
        const vault = inside(source)
        if (vault !== inside(target) || vault?.layout.content.copyable === false) throw unsupported(source)
        if (vault) return operations.copy(vault, io, source, target, options)
        await registry.guard(f, target.path, options)
        return f.copy!.run(source, target, options)
      },
    } satisfies Complete<CopyFeature>),
    delete: f.delete && ({
      recursive: f.delete.recursive,
      run: (items, options) => remove(items, 'run', options),
      trash: f.delete.trash && ((items, options) => remove(items, 'trash', options)),
    } satisfies Complete<DeleteFeature>),
    multipart: f.multipart && wrapMultipart(f.multipart),

    permissions: f.permissions && ({
      set: (ref, mode, options) => each(ref, options, raw => f.permissions!.set(raw, mode, options)),
      setOwner: f.permissions.setOwner && ((ref, owner, options) => each(ref, options, raw => f.permissions!.setOwner!(raw, owner, options))),
      setGroup: f.permissions.setGroup && ((ref, group, options) => each(ref, options, raw => f.permissions!.setGroup!(raw, group, options))),
    } satisfies Complete<PermissionFeature>),
    timestamps: f.timestamps && ({ set: (ref, times, options) => each(ref, options, raw => f.timestamps!.set(raw, times, options)) } satisfies Complete<TimestampFeature>),
    acl: f.acl && ({
      get: async (ref, options) => f.acl!.get(await carrier(ref, options), options),
      set: (ref, acl, options) => each(ref, options, raw => f.acl!.set(raw, acl, options)),
      roles: ref => f.acl!.roles(stand(ref)),
      grantees: ref => f.acl!.grantees(stand(ref)),
      canned: f.acl.canned,
    } satisfies Complete<AclFeature>),
    // Metadata is stored in the clear, and often holds the content type.
    metadata: f.metadata && ({
      get: async (ref, options) => inside(ref) ? {} : f.metadata!.get(ref, options),
      async set(ref, metadata, options) {
        if (inside(ref)) throw unsupported(ref)
        return f.metadata!.set(ref, metadata, options)
      },
      suggestions: f.metadata.suggestions,
    } satisfies Complete<MetadataFeature>),
    storageClass: f.storageClass && ({
      options: ref => f.storageClass!.options(ref && stand(ref)),
      get: async (ref, options) => f.storageClass!.get(await carrier(ref, options), options),
      set: (ref, storageClass, options) => each(ref, options, raw => f.storageClass!.set(raw, storageClass, options)),
    } satisfies Complete<StorageClassFeature>),
    encryption: f.encryption && ({
      options: (ref, options) => f.encryption!.options(ref && stand(ref), options),
      get: async (ref, options) => f.encryption!.get(await carrier(ref, options), options),
      set: (ref, setting, options) => each(ref, options, raw => f.encryption!.set(raw, setting, options)),
    } satisfies Complete<EncryptionFeature>),
    // Checksums of the server describe the encrypted file, those of the caller the clear text.
    checksum: f.checksum && (async (ref, algorithm, options) => inside(ref) ? undefined : f.checksum!(ref, algorithm, options)),
    checksumAlgorithm: active ? undefined : f.checksumAlgorithm,

    location: f.location,
    versioning: f.versioning && ({
      config: f.versioning.config,
      deletable: f.versioning.deletable,
      async versions(ref, options) {
        const vault = inside(ref)
        return vault ? operations.versions(vault, io, ref, options) : f.versioning!.versions(ref, options)
      },
      revert: f.versioning.revert && (async (version, options) => f.versioning!.revert!(await carrier(version, options), options)),
    } satisfies Complete<VersioningFeature>),
    lifecycle: f.lifecycle,
    logging: f.logging,
    transferAcceleration: f.transferAcceleration,

    search: f.search && ((directory, query, options) => search(directory, query, options)),
    quota: f.quota && (options => f.quota!({ ...options, ...(options?.path && { path: registry.at(options.path.path)?.directory ?? options.path }) })),
    lock: f.lock && ({
      lock: async (ref, options) => f.lock!.lock(await carrier(ref, options), options),
      unlock: async (ref, token, options) => f.lock!.unlock(await carrier(ref, options), token, options),
    } satisfies Complete<LockFeature>),
    // Recipients of a link could not read the files, and files they send would arrive unencrypted.
    share: f.share && ({
      password: f.share.password,
      maxDays: f.share.maxDays,
      recipientSearch: f.share.recipientSearch,
      download: f.share.download && {
        supported: ref => !inside(ref) && f.share!.download!.supported(ref),
        async create(ref, options) { if (inside(ref)) throw unsupported(ref); return f.share!.download!.create(ref, options) },
      },
      upload: f.share.upload && {
        supported: ref => !registry.at(ref.path) && f.share!.upload!.supported(ref),
        async create(ref, options) { if (registry.at(ref.path)) throw unsupported(ref); return f.share!.upload!.create(ref, options) },
      },
      recipients: f.share.recipients && (async (ref, options) => inside(ref) ? [] : f.share!.recipients!(ref, options)),
    } satisfies Complete<ShareFeature>),
    urls: f.urls && (async (item, options) => inside(item) ? [] : f.urls!(item, options)),
    command: f.command && (async (command, onOutput, options) => {
      const vault = options?.cwd && inside(options.cwd)
      const cwd = vault ? vault.ref((await vault.use(() => vault.folder(io, options!.cwd!.path, options))).path, 'directory') : options?.cwd
      return f.command!(command, onOutput, { ...signalOf(options), ...(cwd && { cwd }) })
    }),
    archive: f.archive && ({
      formats: f.archive.formats,
      async create(items, target, format, options) {
        const blocked = items.find(inside) ?? (registry.at(target.path) && target)
        if (blocked) throw unsupported(blocked)
        await registry.guard(f, target.path, options)
        return f.archive!.create(items, target, format, options)
      },
      async expand(archive, options) {
        if (registry.at(archive.path)) throw unsupported(archive)
        return f.archive!.expand(archive, options)
      },
      canExpand: archive => !registry.at(archive.path) && f.archive!.canExpand(archive),
    } satisfies Complete<ArchiveFeature>),
    restore: f.restore && ({
      supported: item => f.restore!.supported({ ...item, ...stand(item) }),
      restore: async (ref, days, options) => f.restore!.restore(await carrier(ref, options), days, options),
    } satisfies Complete<RestoreFeature>),
    // Announces names and sizes of the clear text.
    bulk: active ? undefined : f.bulk,
    cdn: f.cdn && ({
      name: f.cdn.name,
      supports: f.cdn.supports,
      methods: volume => f.cdn!.methods(volume),
      read: (volume, method, options) => f.cdn!.read(volume, method, options),
      write: (volume, distribution, options) => f.cdn!.write(volume, distribution, options),
      purge: f.cdn.purge && (async (volume, method, files, options) => f.cdn!.purge!(volume, method, (await Promise.all(files.map(i => carriers(i, options)))).flat(), options)),
    } satisfies Complete<CdnFeature>),
  }
  return features

  function stand(ref: PathRef): PathRef {
    const vault = inside(ref)
    return vault ? placeholder(vault, 'source') : ref
  }

  async function remove(items: PathRef[], how: 'run' | 'trash', options?: RemoveOptions): Promise<void> {
    // Where contents are deleted one by one, a folder is empty when its turn comes. The caller has asked before.
    if (how === 'trash' || f.delete!.recursive) await registry.protect(f, items.filter(i => !inside(i)).map(i => i.path), options)
    // Children come before their folders, so the order of the items has to be kept.
    const run = (refs: PathRef[], o?: RemoveOptions) => how === 'run' ? f.delete!.run(refs, o) : f.delete!.trash!(refs, o)
    for (let from = 0; from < items.length;) {
      const vault = registry.at(items[from]!.path)
      let to = from + 1
      while (to < items.length && registry.at(items[to]!.path) === vault) to++
      const group = items.slice(from, to)
      if (vault) await operations.remove(vault, io, group, run, options)
      else await run(group, options)
      for (const i of group) if (isFolder(i)) registry.removed(i.path)
      from = to
    }
  }

  async function *search(directory: PathRef, query: string, options?: ListOptions): AsyncGenerator<RemoteItem[]> {
    const pattern = globToRegExp(query)
    async function *walk(vault: Vault, path: string): AsyncGenerator<RemoteItem[]> {
      const folders: string[] = []
      // Nobody concludes from a search that a file is missing.
      for await (const items of vault.list(io, path, { ...options, onUnreadable: options?.onUnreadable ?? (() => { /* logged */ }) })) {
        folders.push(...items.filter(isFolder).map(i => i.path))
        const found = items.filter(i => pattern.test(i.name))
        if (found.length) yield found
      }
      for (const folder of folders) yield* walk(vault, folder)
    }
    const vault = registry.at(directory.path)
    if (vault) { yield* walk(vault, directory.path); return }
    for await (const items of f.search!(directory, query, options)) {
      const visible = items.filter(i => !inside(i))
      if (visible.length) yield visible
    }
    for (const v of registry.unlocked()) if (isDescendant(v.directory.path, directory.path)) yield* walk(v, v.directory.path)
  }

  function wrapMultipart(m: MultipartFeature): MultipartFeature {
    const possible = parts.partsPossible(m)
    /** The vault an upload belongs to. An encrypted upload must not go on in the clear after its vault was locked. */
    const owner = async (upload: MultipartUpload): Promise<Vault | undefined> => {
      const vault = inside(upload.file)
      if (!vault && parts.isEncrypted(upload)) throw vaultFailure('The vault has to be unlocked to continue this upload.', { path: upload.file.path })
      if (!vault) await registry.guard(f, upload.file.path)
      return vault
    }
    // Parts end on chunk boundaries. The limits hold for all files while a vault is open; `partSize` is exact for one file.
    const chunk = active && possible ? Math.max(...registry.unlocked().map(v => v.layout.content.chunkSize)) : undefined
    const wrapped: Complete<MultipartFeature> = {
      threshold: m.threshold,
      minPartSize: chunk ? Math.ceil(m.minPartSize / chunk) * chunk : m.minPartSize,
      maxParts: m.maxParts,
      partMultiple: chunk ?? m.partMultiple,
      parallel: m.parallel,
      checksum: m.checksum,
      partSize(size, file) {
        const vault = file ? inside(file) : possible ? registry.unlocked()[0] : undefined
        return vault ? parts.partSize(vault.layout.content, m, size, placeholder(vault, 'target')) : m.partSize(size, file)
      },
      supported(file) {
        const vault = inside(file)
        return vault ? possible && (m.supported?.(placeholder(vault, 'target')) ?? true) : m.supported?.(file) ?? true
      },
      async create(file, options) {
        const vault = inside(file)
        if (vault && !possible) throw unsupported(file)
        if (vault) return parts.createUpload(vault, io, file, options)
        await registry.guard(f, file.path, options)
        return m.create(file, options)
      },
      // The header of an upload is only known to the client that started it.
      pending: m.pending && (async (file, options) => inside(file) ? [] : m.pending!(file, options)),
      async uploadPart(upload, number, source, part) {
        const vault = await owner(upload)
        return vault ? parts.uploadPart(vault, io, upload, number, source, part) : m.uploadPart(upload, number, source, part)
      },
      listParts: m.listParts && (async (upload, options) => {
        const vault = await owner(upload)
        return vault ? parts.listParts(vault, io, upload, options) : m.listParts!(upload, options)
      }),
      async complete(upload, uploaded, options) {
        const vault = await owner(upload)
        return vault ? parts.completeUpload(vault, io, upload, uploaded, options) : m.complete(upload, uploaded, options)
      },
      abort: async (upload, options) => parts.isEncrypted(upload) ? parts.abortUpload(inside(upload.file), io, upload, options) : m.abort(upload, options),
    }
    return wrapped
  }
}
