import type { Readable } from 'node:stream'
import type { Credentials, PathRef, RemoteItem, SessionFeatures, WriteOptions, WriteResult } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { isDescendant, refOf, volumeOf } from '../../core/util/paths.ts'
import { bufferStream } from '../../core/util/streams.ts'
import { DETAILED_LEVELS, INHERIT, LEVELS, readAcl, writeAcl } from './access.ts'
import { Catalog, GOOD, isCollection } from './catalog.ts'
import { formatChecksum, parseChecksum } from './checksum.ts'
import type { Config, Scheme } from './config.ts'
import { parseAccount, readConfig } from './config.ts'
import type { IrodsConnection } from './connection.ts'
import { hasStatus, HIERARCHY_ERROR } from './errors.ts'
import type { Interrupted } from './interrupted.ts'
import { interruptedUploads } from './interrupted.ts'
import type { Admission } from './login.ts'
import { discoverZone, enter, zoneOf } from './login.ts'
import { readMetadata, writeMetadata } from './metadata.ts'
import { moveItem } from './move.ts'
import { checksumObject, copyObject, createCollection, remove, touch } from './objects.ts'
import { readObject, writeObject } from './transfer.ts'

const ANONYMOUS = 'anonymous'

interface Options { signal?: AbortSignal | undefined }

export class IrodsSession extends BaseSession {
  #admission: Admission | undefined
  #features: SessionFeatures | undefined
  #config: Config | undefined
  #catalog: Catalog | undefined
  #zone = ''
  /** As shown in access rights: `user`, or `user#zone` for users of another zone. */
  #user = ''
  readonly #interrupted: Map<string, Interrupted> = interruptedUploads(this.host.hostname, this.host.port)

  get features(): SessionFeatures {
    if (!this.#features) throw new BackendError('connection-lost', 'Not connected')
    return this.#features
  }

  get encrypted(): boolean { return this.#admission?.connection.secure ?? false }

  get #connection(): IrodsConnection {
    if (!this.#admission) throw new BackendError('connection-lost', 'Not connected')
    return this.#admission.connection
  }

  protected async open(signal?: AbortSignal): Promise<void> {
    const { host, descriptor, context } = this
    this.#config = readConfig(host, descriptor, context.options)
    const authorization = context.options.get('Authorization') || descriptor.authorization
    // Interactive PAM may not need a password at all; the server asks for what it wants.
    const needsPassword = (c: Credentials) => this.#account(c, authorization).scheme !== 'pam_interactive'
    await this.authenticate({
      title: `iRODS login to ${host.hostname}`,
      fields: { username: { label: 'Username' }, password: { label: 'Password', secret: true }, anonymous: true, save: true },
    }, c => c.anonymous === true || (!!c.username && (c.password !== undefined || !needsPassword(c))), c => this.#login(c, authorization, signal))
    this.#features = this.#describe()
  }

  protected async shutdown(): Promise<void> {
    const admission = this.#admission
    this.#admission = undefined
    this.#features = undefined
    await admission?.connection.close()
  }

  async ping(signal?: AbortSignal): Promise<void> { await this.#connection.call('GET_MISC_SVR_INFO', '', { signal }) }

  #account(c: Credentials, authorization: string | undefined): { name: string; zone?: string; scheme: Scheme } {
    return parseAccount(c.anonymous || !c.username ? ANONYMOUS : c.username, authorization)
  }

  async #login(credentials: Credentials, authorization: string | undefined, signal: AbortSignal | undefined): Promise<void> {
    const { host, descriptor, context } = this
    const config = this.#config!
    const { name, zone: userZone, scheme } = this.#account(credentials, authorization)
    if (!name) throw new BackendError('login-failure', 'The user name is missing.')
    const entrance = { context, host: host.hostname, port: host.port, config }
    const zone = config.zone ?? userZone ?? volumeOf(host.defaultPath ?? '/') ?? await discoverZone(entrance, name, signal)
    this.#admission = await enter(entrance, {
      user: name, zone: userZone ?? zone, signal, tokenHours: config.tokenHours,
      // The anonymous user has no password, and PAM does not know him.
      scheme: name === ANONYMOUS ? 'native' : scheme, password: name === ANONYMOUS ? '' : credentials.password ?? '',
      ask: async (question, secret) => {
        const answer = await context.login.prompt(host, descriptor, { title: `iRODS login to ${host.hostname}`, reason: question, fields: { password: { label: question, secret } } })
        return answer.password ?? ''
      },
    })
    const { connection } = this.#admission
    connection.onLost = () => this.markDisconnected()
    // Users may belong to another zone than the server.
    this.#zone = config.zone ?? (userZone && await zoneOf(connection, signal) || zone)
    this.#user = userZone && userZone !== this.#zone ? `${name}#${userZone}` : name
    this.#catalog = new Catalog(connection, this.#zone, this.#interrupted)
  }

  async #home({ signal }: Options): Promise<PathRef> {
    const parent = `/${this.#zone}/home`
    const { path, type } = await this.#catalog!.stat({ path: `${parent}/${this.#user === ANONYMOUS ? 'public' : this.#user}`, type: 'directory' }, signal)
      .catch(e => { if (e instanceof BackendError && e.code === 'not-found') return { path: parent, type: 'directory' as const }; throw e })
    return { path, type }
  }

  #describe(): SessionFeatures {
    const connection = this.#connection
    const catalog = this.#catalog!
    const config = this.#config!
    const zone = this.#zone
    // Moving something out of the trash into the trash is pointless.
    const permanently = (path: string) => config.deletePermanently || isDescendant(path, `/${zone}/trash`)
    const sameZone = (a: PathRef, b: PathRef) => volumeOf(a.path) === volumeOf(b.path)

    const removeAll = async (items: PathRef[], { signal, onDeleted }: Options & { onDeleted?: (item: PathRef) => void } = {}) => {
      for (const item of items) {
        const found = isCollection(item) ? await catalog.find(item, signal) : undefined
        if (found && catalog.leadsElsewhere(found)) {
          throw new BackendError('unsupported', 'This folder is a link or a mount point. The server would delete the contents of the original. Remove it with “imcoll -U” instead.', { path: item.path })
        }
        await remove(connection, item.path, item.type, permanently(item.path), { signal })
        onDeleted?.(item)
      }
    }

    return {
      home: (options = {}) => this.#home(options),
      list: (directory, options = {}) => catalog.list(directory.path, options.signal),
      stat: (item, options = {}) => catalog.stat(item, options.signal),
      read: (file, options = {}) => readObject(connection, file.path, options, config.bufferSize).catch(e => this.#explain(e, file.path, options)),
      write: (file, source, options) => this.#write(file, source, options).catch(e => this.#explain(e, file.path, options)),
      // Older servers show what an interrupted upload has left like any other file.
      marksIncomplete: connection.atLeast(4, 2, 9),
      // Verified by the server when the file is closed; SHA-256 is the default of all supported versions.
      checksumAlgorithm: 'sha256',
      mkdir: async (directory, options = {}) => {
        await createCollection(connection, directory.path, options)
        return catalog.stat({ path: directory.path, type: 'directory' }, options.signal)
      },
      move: {
        supported: sameZone,
        recursive: true,
        run: async (source, target, { signal, overwrite = false } = {}) => {
          await moveItem(connection, catalog, source, target, {
            overwrite, signal, discard: item => remove(connection, item.path, item.type, permanently(target.path), {}),
          })
          return catalog.stat({ path: target.path, type: source.type }, signal)
        },
      },
      copy: {
        supported: (source, target) => source.type === 'file' && sameZone(source, target),
        recursive: false,
        run: async (source, target, { signal, overwrite = false } = {}) => {
          // An existing file stays on its resource.
          const resource = overwrite && config.resource && (await catalog.replicas(target.path, signal)).length ? undefined : config.resource
          await copyObject(connection, source.path, target.path, overwrite, resource, { signal })
          return catalog.stat({ path: target.path, type: 'file' }, signal)
        },
      },
      delete: {
        recursive: true,
        run: removeAll,
        ...(!config.deletePermanently && { trash: removeAll }),
      },
      checksum: async (file, algorithm, options = {}) => {
        const checksum = parseChecksum(await checksumObject(connection, file.path, options))
        return algorithm && checksum?.algorithm !== algorithm ? undefined : checksum
      },
      acl: {
        get: (item, options = {}) => readAcl(connection, item, zone, options),
        set: (item, acl, options = {}) => writeAcl(connection, item, acl, zone, this.#user, options),
        roles: item => [...(connection.atLeast(4, 3, 0) ? DETAILED_LEVELS : LEVELS), ...(isCollection(item) ? [INHERIT] : [])],
        grantees: item => [
          { kind: 'user', label: 'User', placeholder: 'user or user#zone' },
          { kind: 'group', label: 'Group', placeholder: 'Group name' },
          { kind: 'group', label: 'All users', identifier: 'public' },
          ...(isCollection(item) ? [{ kind: 'other' as const, label: 'Inheritance', identifier: INHERIT }] : []),
        ],
      },
      metadata: {
        get: (item, options = {}) => readMetadata(connection, item, options),
        set: (item, metadata, options = {}) => writeMetadata(connection, item, metadata, options),
      },
      ...(this.#touchable && { timestamps: { set: (item, { modified }, options = {}) => this.#setModified(item, modified, options) } }),
    }
  }

  /** Locked replicas do not take part when the server looks for one to open, which it reports as a problem of the resources. */
  async #explain(e: unknown, path: string, { signal }: Options): Promise<never> {
    if (hasStatus(e, HIERARCHY_ERROR) && (await this.#catalog!.replicas(path, signal)).some(r => Number(r.DATA_REPL_STATUS) > Number(GOOD))) {
      throw new BackendError('locked', 'The file is being modified by another connection.', { path, status: HIERARCHY_ERROR, cause: e })
    }
    throw e
  }

  /** The interface to set modification dates exists since 4.2.9. */
  get #touchable(): boolean { return this.#connection.atLeast(4, 2, 9) }

  /** Every intact replica gets the date, since any of them may be the one that is listed. */
  async #setModified(item: PathRef, modified: number | undefined, { signal }: Options): Promise<void> {
    if (modified === undefined) return
    const seconds = Math.max(0, Math.floor(modified / 1000))
    if (isCollection(item)) return touch(this.#connection, item.path, seconds, undefined, { signal })
    const replicas = await this.#catalog!.replicas(item.path, signal)
    if (!replicas.length) throw new BackendError('not-found', undefined, { path: item.path })
    for (const replica of replicas.filter(r => r.DATA_REPL_STATUS === GOOD)) await touch(this.#connection, item.path, seconds, Number(replica.DATA_REPL_NUM), { signal })
  }

  async #write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal } = options
    const { parallel, resource, bufferSize } = this.#config!
    const connection = this.#connection
    const append = options.append && options.offset ? options.offset : undefined
    const size = options.size === undefined ? undefined : options.size + (append ?? 0)
    const large = append === undefined && options.size !== undefined && options.size > parallel.threshold && connection.atLeast(4, 2, 9)
    const common = { size, append, exists: options.exists, resource, signal, blockSize: bufferSize, interrupted: this.#interrupted }
    // When nothing is written, the server gives other replicas their status back, although they have the old contents. A first byte prevents that.
    if (size === 0 && (await this.#catalog!.replicas(file.path, signal)).length > 1) await writeObject(connection, file.path, bufferStream('-'), { ...common, size: 1, exists: true })
    const written = await writeObject(connection, file.path, source, {
      ...common,
      checksum: options.checksum && formatChecksum(options.checksum),
      parallel: large ? { connections: parallel.connections, open: () => this.#admission!.another(signal) } : undefined,
    })
    const ref: PathRef = { path: file.path, type: 'file' }
    // An overwritten file keeps the metadata it had.
    if (options.metadata && Object.keys(options.metadata).length) await writeMetadata(connection, ref, { ...await readMetadata(connection, ref, { signal }), ...options.metadata }, { signal })
    if (options.acl?.entries.length) await writeAcl(connection, ref, options.acl, this.#zone, this.#user, { signal })
    if (options.modified !== undefined && this.#touchable) await this.#setModified(ref, options.modified, { signal })
    const item: RemoteItem = await this.#catalog!.stat(ref, signal)
    const { size: stored, checksum } = item.attributes
    if (stored !== written) {
      throw new BackendError('checksum-mismatch', stored === undefined ? 'The server marked the stored file as incomplete' : `The server stored ${stored} of ${written} bytes`, { path: file.path })
    }
    // Versions before 4.2.9 do not compare it when a file with a checksum is replaced.
    if (options.checksum && checksum?.algorithm === options.checksum.algorithm && checksum.hash !== options.checksum.hash.toLowerCase()) {
      throw new BackendError('checksum-mismatch', 'The checksum of the stored file does not match.', { path: file.path })
    }
    return { ref: refOf(item), attributes: item.attributes }
  }
}
