import type { Host, LockFeature, OpOptions, PathRef, ProtocolDescriptor, Quota, SessionContext, SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import { BaseSession } from '../../core/session/base.ts'
import { isRoot } from '../../core/util/paths.ts'
import { DropboxApi } from './api.ts'
import { unionError } from './errors.ts'
import { list, mkdir, read, relocate, remove, search, stat } from './files.ts'
import { pathArgument } from './model.ts'
import type { Account, FileMetadata, Tagged, Union } from './model.ts'
import { share, urls } from './share.ts'
import { multipart, write } from './upload.ts'
import { versioning } from './versions.ts'

interface SpaceUsage {
  used: number
  /** Types of allocation that are not documented yet come without numbers. */
  allocation: Tagged & {
    allocated?: number
    /** Usage of the whole team. */
    used?: number
    user_within_team_space_allocated?: number
    user_within_team_space_limit_type?: Tagged
  }
}

async function quota(api: DropboxApi, options: OpOptions = {}): Promise<Quota> {
  const { used, allocation } = await api.rpc<SpaceUsage>('users/get_space_usage', null, { signal: options.signal })
  if (allocation.allocated === undefined) return { used }
  let available = allocation.allocated - (allocation.used ?? used)
  // Zero means that the member has no limit of its own. Other limit types only trigger notifications.
  const limit = allocation.user_within_team_space_allocated
  if (limit && allocation.user_within_team_space_limit_type?.['.tag'] === 'stop_sync') available = Math.min(available, limit - used)
  return { used, available: Math.max(0, available) }
}

function locking(api: DropboxApi, account: Account): LockFeature {
  const run = async (route: string, file: PathRef, options: OpOptions = {}): Promise<FileMetadata> => {
    const { entries: [entry] } = await api.rpc<{ entries: Union[] }>(route, { entries: [{ path: pathArgument(file) }] }, { signal: options.signal, path: file.path })
    if (entry?.['.tag'] === 'success') return entry['metadata'] as FileMetadata
    throw entry?.['failure'] ? unionError(entry['failure'] as Union, { path: file.path }) : new BackendError('interoperability', 'Dropbox returned no result', { path: file.path })
  }
  return {
    // Locks belong to the account and have no token of their own.
    lock: async (file, options) => (await run('files/lock_file_batch', file, options)).file_lock_info?.lockholder_account_id ?? account.account_id,
    unlock: async (file, _token, options) => { await run('files/unlock_file_batch', file, options) },
  }
}

/** Whether the plan of the account includes file locking. */
async function canLock(api: DropboxApi, account: Account, signal?: AbortSignal): Promise<boolean> {
  if (account.account_type['.tag'] === 'basic') return false
  try {
    const { values } = await api.rpc<{ values: Union[] }>('users/features/get_values', { features: [{ '.tag': 'file_locking' }] }, { signal })
    const value = values.find(v => v['.tag'] === 'file_locking')?.['file_locking'] as { enabled?: boolean } | undefined
    return value?.enabled === true
  } catch (e) {
    if (isCanceled(e)) throw e
    return false
  }
}

export class DropboxSession extends BaseSession {
  #api: DropboxApi
  #features: SessionFeatures

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    super(host, descriptor, context)
    this.#api = new DropboxApi(host, descriptor, context)
    this.#features = this.#fileFeatures('/')
  }

  override get concurrent(): boolean { return true }
  get features(): SessionFeatures { return this.#features }

  protected async open(signal?: AbortSignal): Promise<void> {
    // A closed transport cannot be used again.
    const api = this.#api = new DropboxApi(this.host, this.descriptor, this.context)
    await api.authorize(signal)
    const account = await api.rpc<Account>('users/get_current_account', null, { signal })
    api.setRoot(account.root_info)
    const lock = await canLock(api, account, signal)
    this.#features = {
      ...this.#fileFeatures(account.root_info.home_path || '/'),
      share: share(api, account),
      ...(lock && { lock: locking(api, account) }),
    }
    await this.context.login.succeeded(this.host, this.descriptor, { username: account.email, ...(api.tokens && { oauth: api.tokens }) })
  }

  protected async shutdown(): Promise<void> { this.#api.close() }

  async ping(signal?: AbortSignal): Promise<void> { await this.#api.rpc('check/user', { query: 'ping' }, { signal }) }

  /** Features that do not depend on the type of the account. */
  #fileFeatures(home: string): SessionFeatures {
    const api = this.#api
    const movable = (source: PathRef, target: PathRef) => !isRoot(source) && !isRoot(target) && source.versionId === undefined
    return {
      home: async () => ({ path: home, type: 'directory' }),
      list: (directory, options) => list(api, directory, options),
      stat: (path, options) => stat(api, path, options),
      read: (file, options) => read(api, file, options),
      write: (file, source, options) => write(api, file, source, options),
      mkdir: (directory, options) => mkdir(api, directory, options),
      move: { recursive: true, supported: movable, run: (source, target, options) => relocate(api, 'move', source, target, options) },
      copy: { recursive: true, supported: movable, run: (source, target, options) => relocate(api, 'copy', source, target, options) },
      delete: { recursive: true, run: (items, options) => remove(api, items, options) },
      multipart: multipart(api),
      checksumAlgorithm: 'dropbox',
      checksum: async (file, algorithm = 'dropbox', options) => algorithm === 'dropbox' ? (await stat(api, file, options)).attributes.checksum : undefined,
      versioning: versioning(api),
      search: (directory, query, options) => search(api, directory, query, options),
      quota: options => quota(api, options),
      urls: (file, options) => urls(api, file, options),
    }
  }
}
