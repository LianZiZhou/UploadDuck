import type { Duplex } from 'node:stream'
import { BackendError } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import { printable, string, uint32, uint64, uint8, WireReader } from './wire.ts'

/** File attributes of SFTP version 3. Times are seconds. */
export interface Attributes { size?: number; uid?: number; gid?: number; mode?: number; atime?: number; mtime?: number }
export interface DirectoryEntry { name: Buffer; longname: Buffer; attributes: Attributes }
export interface RequestOptions {
  signal?: AbortSignal
  /** Path for error messages. */
  path?: string
  /** The server may take any time to answer. */
  slow?: boolean
}

export const OPEN = { read: 0x01, write: 0x02, create: 0x08, truncate: 0x10 } as const
export const STATUS = { ok: 0, eof: 1, failure: 4 } as const
/** File type bits of `mode`. */
export const TYPE_MASK = 0o170000, TYPE_DIRECTORY = 0o040000, TYPE_LINK = 0o120000

const REQUEST = {
  init: 1, open: 3, close: 4, read: 5, write: 6, lstat: 7, fstat: 8, setstat: 9, fsetstat: 10, opendir: 11, readdir: 12,
  remove: 13, mkdir: 14, rmdir: 15, realpath: 16, stat: 17, rename: 18, readlink: 19, symlink: 20, extended: 200,
} as const
const RESPONSE = { version: 2, status: 101, handle: 102, data: 103, name: 104, attrs: 105, extended: 201 } as const
const ATTR = { size: 0x01, owner: 0x02, permissions: 0x04, times: 0x08 } as const

/** Every server has to accept requests of this size. */
const BASE_LENGTH = 32768
/** Larger requests do not make transfers faster. */
const MAX_LENGTH = 255 * 1024
/** Type and request number, or the version. */
const MIN_PACKET = 5
const MAX_PACKET = 16 * 1024 * 1024

interface Pending { resolve(reply: { type: number; body: WireReader }): void; reject(e: BackendError): void; path: string | undefined; slow: boolean }

/** Client side of the SSH File Transfer Protocol, version 3 (draft-ietf-secsh-filexfer-02) with the extensions of OpenSSH. */
export class SftpClient {
  readonly #channel: Duplex
  readonly #pending = new Map<number, Pending>()
  readonly #timeout: number
  #nextId = 0
  #chunks: Buffer[] = []
  #buffered = 0
  #failure: BackendError | undefined
  /** Runs while answers are outstanding, restarted by any incoming data. */
  #watchdog: NodeJS.Timeout | undefined
  /** Name and version (or data) of the extensions offered by the server. */
  readonly extensions = new Map<string, string>()
  readLength = BASE_LENGTH
  writeLength = BASE_LENGTH

  private constructor(channel: Duplex, timeout: number) {
    this.#channel = channel
    this.#timeout = timeout
    channel.on('data', (chunk: Buffer) => this.#receive(chunk))
    channel.on('error', () => {})
    channel.on('close', () => this.fail(new BackendError('connection-lost', 'The server closed the SFTP channel')))
  }

  /** Negotiates the version and limits on a channel with the `sftp` subsystem. `timeout` is in milliseconds. */
  static async start(channel: Duplex, timeout: number, signal?: AbortSignal): Promise<SftpClient> {
    const client = new SftpClient(channel, timeout)
    const { type, body } = await client.#exchange(-1, uint8(REQUEST.init), [uint32(3)], { ...(signal && { signal }) })
    if (type !== RESPONSE.version) throw new BackendError('interoperability', 'The server did not start the SFTP subsystem')
    body.uint32() // version
    while (body.remaining) client.extensions.set(body.text(), body.text())
    if (client.extensions.has('limits@openssh.com')) {
      const limits = await client.extended('limits@openssh.com', [], { ...(signal && { signal }) })
      limits.uint64() // packet length
      client.readLength = limitTo(limits.uint64())
      client.writeLength = limitTo(limits.uint64())
    }
    return client
  }

  /** Why the channel cannot be used any more. */
  get failure(): BackendError | undefined { return this.#failure }
  /** Ends all outstanding requests. */
  fail(reason: BackendError): void {
    this.#failure ??= reason
    clearTimeout(this.#watchdog)
    for (const request of this.#pending.values()) request.reject(this.#failure)
    this.#pending.clear()
    this.#channel.destroy()
  }

  // ---- files
  async open(path: Buffer, flags: number, attributes: Attributes = {}, options: RequestOptions = {}): Promise<Buffer> {
    return this.#handle(REQUEST.open, [string(path), uint32(flags), encodeAttributes(attributes)], options)
  }
  opendir(path: Buffer, options?: RequestOptions): Promise<Buffer> { return this.#handle(REQUEST.opendir, [string(path)], options) }
  /** Is not cancelled by a signal, as the handle would stay open. Servers backed by an object store take their time to finish an upload. */
  close(handle: Buffer, path?: string): Promise<void> { return this.#simple(REQUEST.close, [string(handle)], { slow: true, ...(path !== undefined && { path }) }) }
  /** Undefined at the end of the file. May return less than requested. */
  async read(handle: Buffer, offset: number, length: number, options?: RequestOptions): Promise<Buffer | undefined> {
    const reply = await this.#request(REQUEST.read, [string(handle), uint64(offset), uint32(length)], { ...options, eof: true })
    const data = reply && expectType(reply, RESPONSE.data).string()
    // Would shift everything that follows.
    if (data && data.length > length) throw new BackendError('interoperability', 'The server sent more data than requested', { ...(options?.path !== undefined && { path: options.path }) })
    return data
  }
  write(handle: Buffer, offset: number, data: Uint8Array, options?: RequestOptions): Promise<void> {
    return this.#simple(REQUEST.write, [uint32(handle.length), handle, uint64(offset), uint32(data.length), data], options)
  }
  /** Undefined at the end of the directory, for which some servers send an empty list. */
  async readdir(handle: Buffer, options?: RequestOptions): Promise<DirectoryEntry[] | undefined> {
    const reply = await this.#request(REQUEST.readdir, [string(handle)], { ...options, eof: true })
    const entries = reply && decodeNames(expectType(reply, RESPONSE.name))
    return entries?.length ? entries : undefined
  }

  // ---- attributes
  lstat(path: Buffer, options?: RequestOptions): Promise<Attributes> { return this.#attributes(REQUEST.lstat, path, options) }
  stat(path: Buffer, options?: RequestOptions): Promise<Attributes> { return this.#attributes(REQUEST.stat, path, options) }
  fstat(handle: Buffer, options?: RequestOptions): Promise<Attributes> { return this.#attributes(REQUEST.fstat, handle, options) }
  setstat(path: Buffer, attributes: Attributes, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.setstat, [string(path), encodeAttributes(attributes)], options) }
  fsetstat(handle: Buffer, attributes: Attributes, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.fsetstat, [string(handle), encodeAttributes(attributes)], options) }

  // ---- names
  remove(path: Buffer, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.remove, [string(path)], options) }
  rmdir(path: Buffer, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.rmdir, [string(path)], options) }
  mkdir(path: Buffer, attributes: Attributes, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.mkdir, [string(path), encodeAttributes(attributes)], options) }
  rename(from: Buffer, to: Buffer, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.rename, [string(from), string(to)], options) }
  /** The meaning of the two names depends on the server: OpenSSH expects the target first, the draft the link. */
  symlink(first: Buffer, second: Buffer, options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.symlink, [string(first), string(second)], options) }
  realpath(path: Buffer, options?: RequestOptions): Promise<Buffer> { return this.#name(REQUEST.realpath, path, options) }
  readlink(path: Buffer, options?: RequestOptions): Promise<Buffer> { return this.#name(REQUEST.readlink, path, options) }

  // ---- extensions
  /** For extensions that answer with data. */
  async extended(name: string, fields: Buffer[], options?: RequestOptions): Promise<WireReader> {
    return expectType(await this.#request(REQUEST.extended, [string(name), ...fields], options), RESPONSE.extended)
  }
  /** For extensions that answer with a status. */
  extendedStatus(name: string, fields: Buffer[], options?: RequestOptions): Promise<void> { return this.#simple(REQUEST.extended, [string(name), ...fields], options) }

  // ---- requests
  async #simple(type: number, fields: Uint8Array[], options?: RequestOptions): Promise<void> { await this.#request(type, fields, { ...options, status: true }) }
  async #attributes(type: number, target: Buffer, options?: RequestOptions): Promise<Attributes> {
    return decodeAttributes(expectType(await this.#request(type, [string(target)], options), RESPONSE.attrs))
  }
  async #name(type: number, path: Buffer, options?: RequestOptions): Promise<Buffer> {
    const name = decodeNames(expectType(await this.#request(type, [string(path)], options), RESPONSE.name))[0]?.name
    if (!name) throw new BackendError('interoperability', 'The server answered without a name')
    return name
  }
  async #handle(type: number, fields: Buffer[], options: RequestOptions = {}): Promise<Buffer> {
    // A handle that arrives after the cancellation has to be closed.
    const { signal, ...rest } = options
    const reply = this.#request(type, fields, rest).then(r => expectType(r, RESPONSE.handle).string())
    if (!signal) return reply
    return new Promise((resolve, reject) => {
      const onAbort = () => { reject(new BackendError('canceled')); reply.then(h => this.close(h)).catch(() => {}) }
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      reply.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  /** Resolves with the reply, or with undefined for a successful status or the expected end of file. */
  async #request(type: number, fields: Uint8Array[], options: RequestOptions & { status?: boolean; eof?: boolean } = {}): Promise<{ type: number; body: WireReader } | undefined> {
    const id = this.#nextId = (this.#nextId + 1) >>> 0
    const reply = await this.#exchange(id, Buffer.concat([uint8(type), uint32(id)]), fields, options)
    if (reply.type !== RESPONSE.status) {
      if (options.status) throw new BackendError('interoperability', `Unexpected SFTP response ${reply.type}`)
      return reply
    }
    const status = reply.body.uint32()
    // Servers of the first drafts send neither message nor language.
    const message = reply.body.remaining > 4 ? printable(reply.body.text()) : ''
    if ((status === STATUS.ok && options.status) || (status === STATUS.eof && options.eof)) return undefined
    throw statusError(status, message, options.path)
  }

  #exchange(id: number, head: Buffer, fields: Uint8Array[], options: RequestOptions): Promise<{ type: number; body: WireReader }> {
    return new Promise((resolve, reject) => {
      const { signal, path, slow = false } = options
      if (signal?.aborted) return reject(new BackendError('canceled'))
      if (this.#failure) return reject(this.#failure)
      // The reply to a cancelled request is ignored.
      const onAbort = () => reject(new BackendError('canceled'))
      const done = () => signal?.removeEventListener('abort', onAbort)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, { path, slow, resolve: r => { done(); resolve(r) }, reject: e => { done(); reject(e) } })
      if (!this.#watchdog) this.#watch()
      const length = fields.reduce((n, f) => n + f.length, head.length)
      this.#channel.write(Buffer.concat([uint32(length), head, ...fields], 4 + length))
    })
  }

  #watch(): void {
    clearTimeout(this.#watchdog)
    this.#watchdog = undefined
    if (!this.#pending.size) return
    this.#watchdog = setTimeout(() => {
      this.#watchdog = undefined
      if ([...this.#pending.values()].some(p => p.slow)) this.#watch()
      else this.fail(new BackendError('connection-timeout', 'The server does not answer any more'))
    }, this.#timeout)
  }

  #receive(chunk: Buffer): void {
    this.#chunks.push(chunk)
    this.#buffered += chunk.length
    for (;;) {
      const length = this.#buffered < 4 ? undefined : this.#peekLength()
      if (length !== undefined && (length > MAX_PACKET || length < MIN_PACKET)) return this.fail(new BackendError('interoperability', 'The server sent invalid SFTP data. A login script that prints text can cause this.'))
      if (length === undefined || this.#buffered < 4 + length) break
      const packet = new WireReader(this.#take(4 + length).subarray(4))
      const type = packet.uint8()
      const id = type === RESPONSE.version ? -1 : packet.uint32()
      const request = this.#pending.get(id)
      this.#pending.delete(id)
      request?.resolve({ type, body: packet })
    }
    if (this.#watchdog && this.#pending.size) this.#watchdog.refresh()
    else this.#watch()
  }
  #peekLength(): number {
    if (this.#chunks[0]!.length < 4) this.#chunks = [Buffer.concat(this.#chunks)]
    return this.#chunks[0]!.readUInt32BE()
  }
  #take(length: number): Buffer {
    const first = this.#chunks[0]!
    const whole = first.length >= length ? first : Buffer.concat(this.#chunks)
    this.#chunks = whole === first ? this.#chunks.slice(1) : []
    if (whole.length > length) this.#chunks.unshift(whole.subarray(length))
    this.#buffered -= length
    return whole.subarray(0, length)
  }
}

const limitTo = (announced: number): number => announced ? Math.min(announced, MAX_LENGTH) : BASE_LENGTH

function expectType(reply: { type: number; body: WireReader } | undefined, type: number): WireReader {
  if (reply?.type !== type) throw new BackendError('interoperability', `Unexpected SFTP response ${reply?.type ?? 'status'}`)
  return reply.body
}

function decodeNames(body: WireReader): DirectoryEntry[] {
  return Array.from({ length: body.uint32() }, () => ({ name: body.string(), longname: body.string(), attributes: decodeAttributes(body) }))
}

function decodeAttributes(body: WireReader): Attributes {
  const flags = body.uint32()
  const attributes: Attributes = {}
  if (flags & ATTR.size) attributes.size = body.uint64()
  if (flags & ATTR.owner) { attributes.uid = body.uint32(); attributes.gid = body.uint32() }
  if (flags & ATTR.permissions) attributes.mode = body.uint32()
  if (flags & ATTR.times) { attributes.atime = body.uint32(); attributes.mtime = body.uint32() }
  if (flags & 0x80000000) for (let n = body.uint32(); n > 0; n--) { body.string(); body.string() }
  return attributes
}

function encodeAttributes(a: Attributes): Buffer {
  const owner = a.uid !== undefined && a.gid !== undefined
  const times = a.atime !== undefined && a.mtime !== undefined
  const flags = (a.size !== undefined ? ATTR.size : 0) | (owner ? ATTR.owner : 0) | (a.mode !== undefined ? ATTR.permissions : 0) | (times ? ATTR.times : 0)
  return Buffer.concat([
    uint32(flags), ...a.size !== undefined ? [uint64(a.size)] : [], ...owner ? [uint32(a.uid!), uint32(a.gid!)] : [],
    ...a.mode !== undefined ? [uint32(a.mode)] : [], ...times ? [uint32(a.atime!), uint32(a.mtime!)] : [],
  ])
}

/** Codes up to 8 belong to version 3, but some servers send those of later versions regardless. */
const STATUS_ERRORS: Record<number, [BackendErrorCode, string]> = {
  1: ['interoperability', 'Unexpected end of file'], 2: ['not-found', 'No such file or directory'], 3: ['access-denied', 'Permission denied'], 4: ['interoperability', 'The server reported a failure without giving a reason'],
  5: ['interoperability', 'Bad message'], 6: ['connection-lost', 'No connection'], 7: ['connection-lost', 'Connection lost'], 8: ['unsupported', 'The server does not support this operation'],
  9: ['interoperability', 'Invalid handle'], 10: ['not-found', 'No such path'], 11: ['conflict', 'The file already exists'], 12: ['access-denied', 'The file system is write protected'],
  13: ['interoperability', 'No media'], 14: ['quota-exceeded', 'No space left on the file system'], 15: ['quota-exceeded', 'The quota is exceeded'], 16: ['invalid-argument', 'Unknown user or group'],
  17: ['locked', 'The file is locked'], 18: ['conflict', 'The directory is not empty'], 19: ['conflict', 'Not a directory'], 20: ['invalid-filename', 'Invalid file name'], 21: ['interoperability', 'Too many symbolic links'],
}

function statusError(status: number, message: string, path: string | undefined): BackendError {
  const [code, text] = STATUS_ERRORS[status] ?? STATUS_ERRORS[4]!
  // Version 3 has no codes for these; only the message tells.
  const refined: BackendErrorCode = status !== STATUS.failure ? code
    : /no space|disk full|quota/i.test(message) ? 'quota-exceeded' : /already exists|file exists|not empty/i.test(message) ? 'conflict' : code
  const useful = message && !/^(failure|error|unknown error)\.?$/i.test(message)
  return new BackendError(refined, useful ? message : text, { status, ...(path !== undefined && { path }) })
}
