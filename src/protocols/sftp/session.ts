import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import iconv from 'iconv-lite'
import type { Host, ItemAttributes, ListOptions, OpOptions, PathRef, ProtocolDescriptor, ReadOptions, RemoteItem, SessionContext, SessionFeatures, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { dirname, isDescendant, isFolder, joinPath, makeItem, normalizePath } from '../../core/util/paths.ts'
import { connectSsh } from './connect.ts'
import { OPEN, SftpClient, STATUS, TYPE_DIRECTORY, TYPE_LINK, TYPE_MASK } from './sftp.ts'
import type { Attributes, DirectoryEntry } from './sftp.ts'
import { probeShell, Shell } from './shell.ts'
import { SftpReadStream, writeAll } from './transfer.ts'
import { openChannel } from './transport.ts'
import type { Transport } from './transport.ts'
import { string, uint32, uint64, uint8, WireReader } from './wire.ts'

/** Unanswered requests for operations on many files. */
const PARALLEL = 32
const MAX_READDIR = 8
/** Time without any answer after which the connection counts as lost. Waking a disk may take a while. */
const REQUEST_TIMEOUT = 60_000

export class SftpSession extends BaseSession {
  readonly #encoding: string
  #transport: Transport | undefined
  #sftp: SftpClient | undefined
  #shell: Shell | undefined
  #features: SessionFeatures | undefined
  #home = '/'
  /** Names learned from listings; the protocol itself only knows numbers. */
  readonly #users = new Map<number, string>()
  readonly #groups = new Map<number, string>()

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#encoding = host.encoding || 'UTF-8'
  }

  /** Requests carry numbers, so that any number of operations can share the connection. */
  override get concurrent(): boolean { return true }
  get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected')
    return this.#features
  }

  protected async open(signal?: AbortSignal): Promise<void> {
    if (!iconv.encodingExists(this.#encoding)) throw new BackendError('invalid-argument', `Unknown character set ${this.#encoding}`)
    const options = signal ? { signal } : {}
    const transport = this.#transport = await connectSsh(this.host, this.descriptor, this.context, signal)
    transport.onClose(reason => { this.markDisconnected(); this.#sftp?.fail(reason) })
    const start = async () => {
      const channel = await openChannel(transport, (client, callback) => client.subsys('sftp', callback), signal).catch(e => {
        const error = toBackendError(e)
        throw error.code === 'unsupported' ? new BackendError('unsupported', 'The server does not offer SFTP', { cause: e }) : error
      })
      const sftp = this.#sftp = await SftpClient.start(channel, Math.max(REQUEST_TIMEOUT, this.context.options.getNumber('connection.timeout.seconds', 30) * 1000), signal)
      this.#home = normalizePath(this.#decode(await sftp.realpath(this.#encode('.'), options)))
    }
    // In this order, as servers may allow a single channel only.
    const [, info] = await Promise.all([start(), this.context.options.getBoolean('ssh.shell.enable', true) ? probeShell(transport, signal) : undefined])
    const sftp = this.#sftp!
    if (info) {
      // They do not see the same files when the SFTP server is confined to a folder.
      const sharesFiles = info.home !== undefined && (info.home === this.#home || typeOf(await this.#exists(sftp, info.home, options) ?? {}) === 'directory')
      this.#shell = new Shell(transport, info, sharesFiles, path => this.#encode(path))
    }
    this.#features = this.#createFeatures(sftp, this.#shell)
  }

  protected async shutdown(): Promise<void> {
    this.#sftp?.fail(new BackendError('connection-lost', 'The connection was closed'))
    await this.#transport?.close()
    this.#transport = this.#sftp = this.#shell = undefined
  }

  async ping(signal?: AbortSignal): Promise<void> {
    if (!this.#sftp) throw new BackendError('connection-lost', 'Not connected')
    await this.#sftp.realpath(this.#encode('.'), signal ? { signal } : {})
  }

  // ---- names
  #encode(path: string): Buffer {
    const encoded = iconv.encode(path, this.#encoding)
    if (path.includes('\0') || this.#decode(encoded) !== path) throw new BackendError('invalid-filename', `The name cannot be represented in the character set ${this.#encoding}`, { path })
    return encoded
  }
  #decode(name: Buffer): string { return iconv.decode(name, this.#encoding, { stripBOM: false }) }
  /** Encodes the path of a request and notes it in the transcript. */
  #path(operation: string, path: string): Buffer {
    this.context.transcript('request', `${operation} ${path}`)
    return this.#encode(path)
  }

  // ---- items
  #item(path: string, a: Attributes, link: Pick<RemoteItem, 'linkTarget' | 'linkTargetType'> = {}, type = typeOf(a)): RemoteItem {
    const attributes: ItemAttributes = {}
    if (a.size !== undefined && type !== 'directory') attributes.size = a.size
    if (a.mtime !== undefined) attributes.modified = a.mtime * 1000
    if (a.atime !== undefined) attributes.accessed = a.atime * 1000
    if (a.mode !== undefined) attributes.mode = a.mode & 0o7777
    if (a.uid !== undefined) attributes.owner = this.#users.get(a.uid) ?? String(a.uid)
    if (a.gid !== undefined) attributes.group = this.#groups.get(a.gid) ?? String(a.gid)
    return makeItem(path, type, attributes, link)
  }

  async #entry(sftp: SftpClient, directory: string, entry: DirectoryEntry, options: OpOptions): Promise<RemoteItem> {
    const { attributes } = entry
    const longname = this.#decode(entry.longname)
    const [, kind, owner, group] = /^([-a-zA-Z])[-rwxsStTlL]{9}\S*\s+\S+\s+(\S+)\s+(\S+)\s/.exec(longname) ?? []
    if (owner && attributes.uid !== undefined) this.#users.set(attributes.uid, owner)
    if (group && attributes.gid !== undefined) this.#groups.set(attributes.gid, group)
    const path = joinPath(directory, this.#decode(entry.name))
    const type = attributes.mode === undefined ? kind === 'd' ? 'directory' : kind === 'l' ? 'symlink' : 'file' : typeOf(attributes)
    return type === 'symlink' ? this.#link(sftp, path, attributes, options) : this.#item(path, attributes, {}, type)
  }

  async #link(sftp: SftpClient, path: string, link: Attributes, options: OpOptions): Promise<RemoteItem> {
    const encoded = this.#encode(path)
    // Broken links and targets without permission stay unresolved.
    const optional = <T>(p: Promise<T>) => p.catch((e: BackendError) => { if (options.signal?.aborted || e.retriable) throw e; return undefined })
    const [target, attributes] = await Promise.all([optional(sftp.readlink(encoded, options)), optional(sftp.stat(encoded, options))])
    // Reading a link returns the contents of its target, so that size counts.
    return this.#item(path, attributes?.size === undefined ? link : { ...link, size: attributes.size }, {
      ...(target && { linkTarget: this.#decode(target) }), ...(attributes && { linkTargetType: typeOf(attributes) === 'directory' ? 'directory' : 'file' }),
    }, 'symlink')
  }

  async #stat(sftp: SftpClient, path: string, options: OpOptions = {}): Promise<RemoteItem> {
    const attributes = await sftp.lstat(this.#path('LSTAT', path), { ...options, path })
    await this.#lookupNames(sftp, attributes, options)
    return typeOf(attributes) === 'symlink' ? this.#link(sftp, path, attributes, options) : this.#item(path, attributes)
  }

  /** Only listings contain names. OpenSSH 8.9 and later can translate numbers. */
  async #lookupNames(sftp: SftpClient, { uid, gid }: Attributes, options: OpOptions): Promise<void> {
    if (uid === undefined || gid === undefined || (this.#users.has(uid) && this.#groups.has(gid)) || !sftp.extensions.has('users-groups-by-id@openssh.com')) return
    const reply = await sftp.extended('users-groups-by-id@openssh.com', [string(uint32(uid)), string(uint32(gid))], options)
    for (const [names, id] of [[this.#users, uid], [this.#groups, gid]] as const) {
      const list = new WireReader(reply.string())
      names.set(id, (list.remaining && list.text()) || String(id))
    }
  }

  async #exists(sftp: SftpClient, path: string, options: OpOptions = {}): Promise<Attributes | undefined> {
    return sftp.lstat(this.#encode(path), options).catch((e: BackendError) => { if (e.code === 'not-found') return undefined; throw e })
  }
  /** Version 3 reports most problems as an unspecific failure. */
  async #explain(sftp: SftpClient, e: unknown, path: string, code: 'conflict' | 'quota-exceeded'): Promise<BackendError> {
    const error = toBackendError(e, { path })
    if (error.status !== STATUS.failure || error.code !== 'interoperability') return error
    const applies = code === 'conflict' ? await this.#exists(sftp, path).catch(() => undefined) : (await this.#quota(sftp, dirname(path)).catch(() => undefined))?.available === 0
    return !applies ? error : code === 'conflict' ? this.#conflict(path) : new BackendError(code, undefined, { path, status: STATUS.failure, cause: e })
  }
  /** Names that only differ in case mean the same file on some systems. Then a listing does not show the other name. */
  async #isSameFile(sftp: SftpClient, a: string, b: string, options: OpOptions): Promise<boolean> {
    if (a === b) return true
    if (a.toLowerCase() !== b.toLowerCase() || !await this.#exists(sftp, b, options)) return false
    for await (const items of this.#list(sftp, { path: dirname(b), type: 'directory' }, signalOf(options))) if (items.some(i => i.path === b)) return false
    return true
  }
  #conflict(path: string): BackendError { return new BackendError('conflict', 'A file with this name already exists', { path }) }

  // ---- features
  #createFeatures(sftp: SftpClient, shell: Shell | undefined): SessionFeatures {
    const { extensions } = sftp
    const canCopy = extensions.has('copy-data') || extensions.has('copy-file')
    const cp = shell?.has('cp') ?? false
    const archive = shell?.archive()
    return {
      home: async () => ({ path: this.#home, type: 'directory' }),
      list: (directory, options) => this.#list(sftp, directory, options),
      stat: (item, options) => this.#stat(sftp, item.path, options),
      read: (file, options) => this.#read(sftp, file, options),
      write: (file, source, options) => this.#write(sftp, file, source, options),
      mkdir: async (directory, options) => {
        const { path } = directory
        const o = { ...signalOf(options), path }
        const mode = options?.mode === undefined ? undefined : options.mode & 0o7777
        await sftp.mkdir(this.#path('MKDIR', path), mode === undefined ? {} : { mode }, o).catch(async e => { throw await this.#explain(sftp, e, path, 'conflict') })
        const item = await this.#stat(sftp, path, signalOf(options))
        // The server applies its umask.
        if (mode === undefined || item.attributes.mode === mode) return item
        await sftp.setstat(this.#encode(path), { mode }, o)
        return { ...item, attributes: { ...item.attributes, mode } }
      },
      symlink: async (link, target, options) => {
        await this.#symlink(sftp, link.path, target, options)
        return this.#stat(sftp, link.path, options)
      },
      move: { recursive: true, supported: () => true, run: (source, target, options) => this.#move(sftp, source, target, options) },
      ...(canCopy || cp) && { copy: { recursive: cp, supported: source => cp || !isFolder(source), run: (source, target, options) => this.#copy(sftp, shell, source, target, options) } },
      delete: { recursive: false, run: (items, options) => this.#delete(sftp, items, options) },
      permissions: {
        set: async ({ path }, mode, options) => sftp.setstat(this.#path('CHMOD ' + mode.toString(8), path), { mode: mode & 0o7777 }, { ...options, path }),
        setOwner: async (item, owner, options) => this.#setOwnership(sftp, item, 'owner', owner, options),
        setGroup: async (item, group, options) => this.#setOwnership(sftp, item, 'group', group, options),
      },
      timestamps: { set: async ({ path }, { modified }, options) => {
        if (modified === undefined) return
        await sftp.setstat(this.#path('UTIME', path), timesOf(modified), { ...options, path })
      } },
      ...extensions.has('statvfs@openssh.com') && { quota: options => this.#quota(sftp, options?.path?.path ?? this.#home, signalOf(options)) },
      ...shell && { command: (command, onOutput, options) => shell.command(command, onOutput, options) },
      ...shell?.checksums.length && { checksum: (file, algorithm, options) => shell.checksum(file, algorithm, options?.signal) },
      ...archive && { archive },
    }
  }

  async *#list(sftp: SftpClient, directory: PathRef, options?: ListOptions): AsyncGenerator<RemoteItem[]> {
    const { path } = directory
    const o = { ...signalOf(options), path }
    const handle = await sftp.opendir(this.#path('LIST', path), o)
    try {
      const requests: Promise<DirectoryEntry[] | undefined>[] = []
      // Large folders take many requests. Other servers may not expect more than one for the same handle.
      const most = OPENSSH.test(this.#transport?.auth.serverVersion ?? '') ? MAX_READDIR : 1
      for (let parallel = Math.min(2, most); ; parallel = Math.min(parallel * 2, most)) {
        while (requests.length < parallel) {
          const request = sftp.readdir(handle, o)
          request.catch(() => {})
          requests.push(request)
        }
        const entries = await requests.shift()
        if (!entries) return
        const items = await mapLimit(entries.filter(e => !['.', '..'].includes(e.name.toString('latin1'))), PARALLEL, e => this.#entry(sftp, path, e, signalOf(options)))
        if (items.length) yield items
      }
    } finally {
      sftp.close(handle).catch(() => {})
    }
  }

  async #read(sftp: SftpClient, file: PathRef, options: ReadOptions = {}): Promise<Readable> {
    const { path } = file
    const { signal, offset = 0, length } = options
    const handle = await sftp.open(this.#path('READ', path), OPEN.read, {}, { ...signalOf(options), path })
    const size = sftp.fstat(handle).then(a => a.size, () => undefined)
    return new SftpReadStream(sftp, handle, {
      path, offset, size, pending: this.context.options.getNumber('sftp.read.maxunconfirmed', 64), ...(length !== undefined && { length }), ...(signal && { signal }),
    })
  }

  async #write(sftp: SftpClient, file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { path } = file
    const { signal, append = false, size, mode, modified } = options
    const encoded = this.#path(append ? 'APPEND' : 'WRITE', path)
    const o = { ...signalOf(options), path }
    const changes: Attributes = { ...(mode !== undefined && { mode: mode & 0o7777 }), ...(modified !== undefined && timesOf(modified)) }
    try {
      const offset = append ? options.offset ?? (await this.#exists(sftp, path, o))?.size ?? 0 : 0
      // Appending uses explicit offsets, as some servers do not implement the flag.
      const handle = await sftp.open(encoded, OPEN.write | OPEN.create | (append ? 0 : OPEN.truncate), mode === undefined ? {} : { mode: mode & 0o7777 }, o)
      try {
        if (append && ((await sftp.fstat(handle, o)).size ?? 0) > offset) await sftp.fsetstat(handle, { size: offset }, o)
        const written = await writeAll(sftp, handle, source, { path, offset, pending: this.context.options.getNumber('sftp.write.maxunconfirmed', 64), ...(signal && { signal }) })
        if (size !== undefined && written !== size) throw new BackendError('interoperability', `Expected ${size} bytes, got ${written}`, { path })
      } catch (e) {
        sftp.close(handle).catch(() => {})
        throw e
      }
      // One round trip for everything that is left; requests for the same handle are processed in order.
      const changed = Object.keys(changes).length ? sftp.fsetstat(handle, changes, { path }).then(() => true, () => false) : true
      const attributes = sftp.fstat(handle, { path }).catch(() => undefined)
      // Some servers report a full disk only now.
      await sftp.close(handle, path)
      if (!await changed) {
        // The contents are complete, and not every server allows this.
        await sftp.setstat(encoded, changes, o).catch(e => { throwIfAborted(signal); this.context.log.warn('Attributes of the uploaded file were not changed', { path, reason: toBackendError(e).message }) })
      }
      return { ref: { path, type: 'file' }, attributes: this.#item(path, await changed && await attributes || await sftp.stat(encoded, o)).attributes }
    } catch (e) {
      source.destroy()
      throwIfAborted(signal)
      throw await this.#explain(sftp, e, path, 'quota-exceeded')
    }
  }

  async #symlink(sftp: SftpClient, path: string, target: string, options: OpOptions = {}): Promise<void> {
    const [link, encodedTarget] = [this.#path('SYMLINK', path), this.#encode(target)]
    const version = this.#transport?.auth.serverVersion ?? ''
    const o = { ...signalOf(options), path }
    const create = (standard: boolean) => sftp.symlink(...standard ? [link, encodedTarget] as const : [encodedTarget, link] as const, o)
    if (await this.#exists(sftp, path, o)) throw this.#conflict(path)
    if (STANDARD_SYMLINK.test(version)) return create(true)
    const result = await create(false).then(() => undefined, e => { throwIfAborted(options.signal); return toBackendError(e) })
    if (OPENSSH.test(version) || await this.#exists(sftp, path, o)) { if (result) throw result; return }
    // The server follows the draft and has created a link with the name of the target, unless that exists.
    if (!result && (await sftp.readlink(encodedTarget, o).catch(() => undefined))?.equals(link)) await sftp.remove(encodedTarget, o)
    await create(true)
  }

  async #move(sftp: SftpClient, source: PathRef, target: PathRef, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    const o = { ...signalOf(options), path: source.path }
    const [from, to] = [this.#path('RENAME', source.path), this.#path('  TO', target.path)]
    const same = await this.#isSameFile(sftp, source.path, target.path, o)
    const existing = same ? undefined : await this.#exists(sftp, target.path, o)
    if (existing && !options.overwrite) throw this.#conflict(target.path)
    // Replaces a file in one step. The request of the protocol itself fails when the target exists.
    if ((existing || same) && sftp.extensions.has('posix-rename@openssh.com')) await sftp.extendedStatus('posix-rename@openssh.com', [string(from), string(to)], o)
    else if (!existing) await sftp.rename(from, to, o)
    else await this.#replace(sftp, to, target.path, existing, o, () => sftp.rename(from, to, o))
    return this.#stat(sftp, target.path, signalOf(options))
  }

  /** Puts the existing file aside until `create` has succeeded. */
  async #replace(sftp: SftpClient, target: Buffer, path: string, existing: Attributes, options: OpOptions, create: () => Promise<void>): Promise<void> {
    // Fails unless the folder is empty.
    if (typeOf(existing) === 'directory') { await sftp.rmdir(target, options); return create() }
    const aside = this.#encode(temporaryName(path))
    await sftp.rename(target, aside, options)
    try { await create() } catch (e) {
      await sftp.rename(aside, target)
      throw e
    }
    await sftp.remove(aside)
  }

  async #copy(sftp: SftpClient, shell: Shell | undefined, source: PathRef, target: PathRef, options: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    const o = { ...signalOf(options), path: source.path }
    const [from, to] = [this.#path('COPY', source.path), this.#path('  TO', target.path)]
    if (await this.#isSameFile(sftp, source.path, target.path, o)) throw new BackendError('conflict', 'Source and target are the same file', { path: target.path })
    if (isDescendant(target.path, source.path) || isDescendant(source.path, target.path)) throw new BackendError('conflict', 'A folder cannot be copied into itself', { path: target.path })
    const existing = await this.#exists(sftp, target.path, o)
    if (existing && (!options.overwrite || (typeOf(existing) === 'directory') !== isFolder(source))) throw this.#conflict(target.path)
    // Writing to a link would change its target, which may be the source.
    if (existing && typeOf(existing) === 'symlink') await sftp.remove(to, { ...o, path: target.path })
    if (isFolder(source) || !(sftp.extensions.has('copy-data') || sftp.extensions.has('copy-file'))) {
      if (!shell?.has('cp')) throw new BackendError('unsupported', undefined, { path: source.path })
      const [a, b, t] = [source.path, target.path, temporaryName(target.path)].map(p => shell.quote(p))
      // The old folder is kept until the copy is complete.
      await shell.run(existing && isFolder(source) ? `cp -R ${a} ${t} && rm -rf ${b} && mv ${t} ${b} || { rm -rf ${t}; exit 1; }` : `cp -R ${a} ${b}`, o)
    } else if (sftp.extensions.has('copy-data')) {
      const { mode } = await sftp.stat(from, o)
      const input = await sftp.open(from, OPEN.read, {}, o)
      try {
        const output = await sftp.open(to, OPEN.write | OPEN.create | OPEN.truncate, mode === undefined ? {} : { mode: mode & 0o7777 }, { ...o, path: target.path })
        // A length of 0 stands for the rest of the file.
        const copied = sftp.extendedStatus('copy-data', [string(input), uint64(0), uint64(0), string(output), uint64(0)], { ...o, slow: true })
        const closed = sftp.close(output, target.path)
        closed.catch(() => {})
        await copied
        await closed
      } finally { sftp.close(input).catch(() => {}) }
    } else await sftp.extendedStatus('copy-file', [string(from), string(to), uint8(options.overwrite ? 1 : 0)], { ...o, slow: true })
    return this.#stat(sftp, target.path, signalOf(options))
  }

  async #delete(sftp: SftpClient, items: PathRef[], options: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
    const o = signalOf(options)
    let files: PathRef[] = []
    const flush = async () => {
      const batch = files
      files = []
      await mapLimit(batch, PARALLEL, async item => {
        await sftp.remove(this.#path('DELETE', item.path), { ...o, path: item.path })
        options.onDeleted?.(item)
      })
    }
    // Folders have to wait for their contents.
    for (const item of items) {
      if (!isFolder(item)) { files.push(item); continue }
      await flush()
      const { path } = item
      await sftp.rmdir(this.#path('RMDIR', path), { ...o, path }).catch(e => {
        throw e.status === STATUS.failure ? new BackendError('conflict', 'The folder is not empty or cannot be deleted', { path, status: STATUS.failure, cause: e }) : e
      })
      options.onDeleted?.(item)
    }
    await flush()
  }

  /** The protocol takes numbers. Names that no listing has shown are left to the shell. */
  async #setOwnership(sftp: SftpClient, { path }: PathRef, kind: 'owner' | 'group', name: string, options: OpOptions = {}): Promise<void> {
    const command = kind === 'owner' ? 'chown' : 'chgrp'
    const encoded = this.#path(`${command.toUpperCase()} ${name}`, path)
    const id = /^\d+$/.test(name) ? Number(name) : [...kind === 'owner' ? this.#users : this.#groups].find(([, n]) => n === name)?.[0]
    if (id !== undefined) {
      const { uid, gid } = await sftp.stat(encoded, { ...options, path })
      if (uid === undefined || gid === undefined) throw new BackendError('unsupported', 'The server does not report owners', { path })
      return sftp.setstat(encoded, kind === 'owner' ? { uid: id, gid } : { uid, gid: id }, { ...options, path })
    }
    if (!this.#shell?.sharesFiles) throw new BackendError('invalid-argument', kind === 'owner' ? `The server does not know the user ${name}. Enter the numeric id instead.` : `The server does not know the group ${name}. Enter the numeric id instead.`, { path })
    await this.#shell.run(`${command} -- ${this.#shell.quote(name)} ${this.#shell.quote(path)}`, { ...options, path })
  }

  async #quota(sftp: SftpClient, path: string, options: OpOptions = {}): Promise<{ used: number; available: number }> {
    const reply = await sftp.extended('statvfs@openssh.com', [string(this.#encode(path))], { ...options, path })
    reply.uint64() // preferred block size
    const [unit, blocks, free, available] = [reply.uint64(), reply.uint64(), reply.uint64(), reply.uint64()]
    return { used: (blocks - free) * unit, available: available * unit }
  }
}

const OPENSSH = /^OpenSSH/
/** Servers that follow the draft, which names the link before its target. Most copy the reversed order of OpenSSH. */
const STANDARD_SYMLINK = /^AsyncSSH/

const temporaryName = (path: string): string => `${path}.${randomUUID().slice(0, 8)}.tmp`
function timesOf(modified: number): Attributes {
  // Both dates have to be set together, as unsigned 32 bit numbers.
  const mtime = Math.min(Math.max(Math.floor(modified / 1000), 0), 0xffffffff)
  return { atime: mtime, mtime }
}
const signalOf = (options: OpOptions | undefined): OpOptions => options?.signal ? { signal: options.signal } : {}
function typeOf({ mode = 0 }: Attributes): 'file' | 'directory' | 'symlink' {
  const type = mode & TYPE_MASK
  return type === TYPE_DIRECTORY ? 'directory' : type === TYPE_LINK ? 'symlink' : 'file'
}
