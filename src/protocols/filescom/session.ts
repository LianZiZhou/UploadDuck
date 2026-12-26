import { pipeline } from 'node:stream'
import type { Readable } from 'node:stream'
import type { SessionContext } from '../../core/contracts/context.ts'
import type { Host, ProtocolDescriptor } from '../../core/contracts/host.ts'
import type { Checksum, ChecksumAlgorithm, PathRef, RemoteItem } from '../../core/contracts/item.ts'
import type { ListOptions, OpOptions, ReadOptions, SessionFeatures, ShareOptions, UrlEntry } from '../../core/contracts/session.ts'
import { BackendError } from '../../core/errors.ts'
import { rangeHeader } from '../../core/net/http.ts'
import { BaseSession } from '../../core/session/base.ts'
import { mapLimit, sleep, throwIfAborted } from '../../core/util/async.ts'
import { globToRegExp } from '../../core/util/glob.ts'
import { encodePath, isFolder, isRoot, makeItem, ROOT } from '../../core/util/paths.ts'
import { abortable, emptyStream, SliceStream } from '../../core/util/streams.ts'
import { FilesClient, LONG_TIMEOUT } from './client.ts'
import { checkName, checksumOf, isSupported, metadataOf, toItem } from './items.ts'
import type { FilesEntry } from './items.ts'
import { FilesUploads } from './upload.ts'

const PAGE_SIZE = 1000
const PARALLEL = 4
/** Seconds. Locks end on their own in case the client never gets to release them. */
const LOCK_DURATION = 24 * 3600
/** Waiting times for a checksum, which appears some time after the upload and never on sites that disabled it. */
const CHECKSUM_DELAYS = [500, 1000, 2000]
const FRESH = 60_000

interface Action { status?: string; file_migration_id?: number }
interface Migration { status: string; failure_message?: string }
interface Bundle { url: string; expires_at?: string | null; effective_expires_at?: string | null }

export class FilesSession extends BaseSession {
  readonly features: SessionFeatures
  readonly #client: FilesClient

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#client = new FilesClient(host, context)
    this.features = this.#createFeatures()
  }

  override get concurrent(): boolean { return true }

  protected async open(signal?: AbortSignal): Promise<void> {
    await this.authenticate(
      { title: 'Files.com', fields: { username: { label: 'Username' }, password: { label: 'Password or API key', secret: true }, save: true } },
      credentials => Boolean(credentials.password),
      credentials => this.#client.login(credentials, reason => this.#askCode(reason), signal),
    )
  }

  async #askCode(reason: string): Promise<string> {
    const { password = '' } = await this.context.login.prompt(this.host, this.descriptor, {
      title: 'Two-factor authentication', reason, fields: { password: { label: 'Authentication code', secret: false } },
    })
    return password.trim()
  }

  protected async shutdown(): Promise<void> { await this.#client.close() }

  async ping(signal?: AbortSignal): Promise<void> { await this.#client.send({ url: '/folders/', query: { per_page: 1 }, allow: [403, 404], ...(signal && { signal }) }) }

  #createFeatures(): SessionFeatures {
    const uploads = new FilesUploads(this.#client)
    const movable = (source: PathRef, target: PathRef) => !isRoot(source) && !isRoot(target)
    return {
      home: async () => ROOT,
      list: (directory, options) => this.#list(directory, {}, options),
      stat: (path, options) => this.#stat(path, options?.signal),
      read: (file, options) => this.#read(file, options),
      write: (file, source, options) => uploads.write(file, source, options),
      multipart: uploads.multipart,
      mkdir: (directory, options) => this.#mkdir(directory, options?.signal),
      move: { recursive: true, supported: movable, run: (source, target, options) => this.#transfer('move', source, target, options) },
      copy: { recursive: true, supported: movable, run: (source, target, options) => this.#transfer('copy', source, target, options) },
      delete: { recursive: true, run: (items, options) => this.#delete(items, options) },
      timestamps: { set: async (item, { modified }, options) => { if (modified !== undefined) await this.#update(item, { provided_mtime: new Date(modified).toISOString() }, options?.signal) } },
      metadata: {
        get: async (item, options) => metadataOf(await this.#entry(item, options?.signal)),
        set: (item, metadata, options) => this.#update(item, { custom_metadata: metadata }, options?.signal),
      },
      checksum: (file, algorithm, options) => this.#checksum(file, algorithm, options?.signal),
      search: (directory, query, options) => this.#search(directory, query, options),
      lock: {
        lock: async (file, options) => (await this.#client.json<{ token: string }>({
          method: 'POST', url: `/locks${encodePath(file.path)}`, ...(options?.signal && { signal: options.signal }),
          // The API refuses every other combination of the two flags.
          json: { exclusive: true, allow_access_by_any_user: true, recursive: false, timeout: LOCK_DURATION },
        })).token,
        unlock: (file, token, options) => this.#client.send({ method: 'DELETE', url: `/locks${encodePath(file.path)}`, query: { token }, ...(options?.signal && { signal: options.signal }) }),
      },
      share: {
        password: true,
        download: { supported: item => !isRoot(item), create: (item, options) => this.#share(item, 'read', options) },
        upload: { supported: item => isFolder(item) && !isRoot(item), create: (item, options) => this.#share(item, 'write', options) },
      },
    }
  }

  async *#list({ path }: PathRef, query: { search?: string }, { signal }: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    throwIfAborted(signal)
    for (let cursor: string | undefined; ;) {
      const response = await this.#client.request({ url: `/folders${encodePath(path)}`, query: { ...query, per_page: PAGE_SIZE, cursor }, ...(signal && { signal }) })
      cursor = response.header('x-files-cursor-next') || undefined
      yield (await response.json<FilesEntry[]>()).map(toItem)
      if (!cursor) return
    }
  }

  #entry({ path }: PathRef, signal?: AbortSignal): Promise<FilesEntry> {
    throwIfAborted(signal)
    return this.#client.json<FilesEntry>({ url: `/file_actions/metadata${encodePath(path)}`, ...(signal && { signal }) })
  }

  async #stat(ref: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    throwIfAborted(signal)
    return isRoot(ref) ? makeItem('/', 'directory') : toItem(await this.#entry(ref, signal))
  }

  async #read({ path }: PathRef, { offset = 0, length, signal }: ReadOptions = {}): Promise<Readable> {
    throwIfAborted(signal)
    const { download_uri: url } = await this.#client.json<FilesEntry>({ url: `/files${encodePath(path)}`, ...(signal && { signal }) })
    if (!url) throw new BackendError('interoperability', 'The server did not return a download URL', { path })
    if (length === 0) return emptyStream()
    const range = rangeHeader(offset, length)
    const response = await this.#client.http.request({ url, headers: { range }, allow: [416], noAuth: true, ...(signal && { signal }) })
    if (response.status === 416) {
      // The range starts at or behind the end of the file.
      await response.discard()
      return emptyStream()
    }
    if (!range || response.status === 206) return abortable(response.body, signal)
    // Ranges of empty files and of some remote mounts are answered with the whole file.
    const slice = new SliceStream(offset, length)
    pipeline(response.body, slice, () => { /* surfaced by `slice` */ })
    return abortable(slice, signal)
  }

  async #mkdir({ path }: PathRef, signal?: AbortSignal): Promise<RemoteItem> {
    checkName(path, true)
    return toItem(await this.#client.json<FilesEntry>({ method: 'POST', url: `/folders${encodePath(path)}`, json: { mkdir_parents: false }, ...(signal && { signal }) }))
  }

  async #transfer(kind: 'move' | 'copy', source: PathRef, target: PathRef, { overwrite = false, signal }: OpOptions & { overwrite?: boolean } = {}): Promise<RemoteItem> {
    checkName(target.path, isFolder(source))
    const action = await this.#client.json<Action>({
      method: 'POST', url: `/file_actions/${kind}${encodePath(source.path)}`, json: { destination: target.path.slice(1), overwrite }, timeout: LONG_TIMEOUT, ...(signal && { signal }),
    })
    if (!isDone(action.status)) await this.#finished(action, source.path, signal)
    return this.#stat({ path: target.path, type: source.type }, signal)
  }

  /** Follows an operation that the server carries out in the background. */
  async #finished({ status, file_migration_id: id }: Action, path: string, signal?: AbortSignal): Promise<void> {
    if (id === undefined) throw new BackendError('interoperability', `Unexpected status ${String(status)}`, { path })
    for (let wait = 250; ; wait = Math.min(wait * 2, 5000)) {
      const migration = await this.#client.json<Migration>({ url: `/file_migrations/${id}`, ...(signal && { signal }) })
      if (isDone(migration.status)) return
      if (migration.status !== 'pending' && migration.status !== 'processing') throw new BackendError('interoperability', migration.failure_message || `The operation ended with the status ${migration.status}`, { path })
      await sleep(wait, signal)
    }
  }

  async #delete(items: PathRef[], { signal, onDeleted }: OpOptions & { onDeleted?: (item: PathRef) => void } = {}): Promise<void> {
    await mapLimit(items, PARALLEL, async item => {
      throwIfAborted(signal)
      if (isRoot(item)) throw new BackendError('access-denied', 'The root folder cannot be deleted', { path: item.path })
      await this.#client.send({ method: 'DELETE', url: `/files${encodePath(item.path)}`, query: { recursive: isFolder(item) ? true : undefined }, timeout: LONG_TIMEOUT, ...(signal && { signal }) })
      onDeleted?.(item)
    })
  }

  async #update({ path }: PathRef, changes: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    await this.#client.send({ method: 'PATCH', url: `/files${encodePath(path)}`, json: changes, ...(signal && { signal }) })
  }

  async #checksum(file: PathRef, algorithm?: ChecksumAlgorithm, signal?: AbortSignal): Promise<Checksum | undefined> {
    if (algorithm !== undefined && !isSupported(algorithm)) return undefined
    for (let attempt = 0; ; attempt++) {
      const entry = await this.#entry(file, signal)
      const checksum = checksumOf(entry, algorithm)
      const delay = CHECKSUM_DELAYS[attempt]
      if (checksum || delay === undefined || Date.now() - Date.parse(entry.mtime ?? '') > FRESH) return checksum
      await sleep(delay, signal)
    }
  }

  async *#search(directory: PathRef, query: string, options?: ListOptions): AsyncGenerator<RemoteItem[]> {
    // The server looks for the words anywhere in the name; wildcards are left to us.
    const words = query.replace(/[*?]+/g, ' ').trim()
    if (!words) return
    const pattern = words === query.trim() ? undefined : globToRegExp(query.trim())
    for await (const items of this.#list(directory, { search: words }, options)) yield pattern ? items.filter(item => pattern.test(item.name)) : items
  }

  async #share({ path }: PathRef, permissions: 'read' | 'write', { password, expires, signal }: ShareOptions = {}): Promise<UrlEntry> {
    const bundle = await this.#client.json<Bundle>({
      method: 'POST', url: '/bundles', ...(signal && { signal }),
      json: { paths: [path.slice(1)], permissions, ...(password && { password }), ...(expires !== undefined && { expires_at: new Date(expires).toISOString() }) },
    })
    const expiry = bundle.effective_expires_at ?? bundle.expires_at
    return { kind: 'share', url: bundle.url, label: permissions === 'read' ? 'Share Link' : 'Upload Link', ...(expiry && { expires: Date.parse(expiry) }) }
  }
}

/** The reference and the vendor's own client disagree on the spelling. */
const isDone = (status?: string): boolean => status === 'completed' || status === 'complete'
