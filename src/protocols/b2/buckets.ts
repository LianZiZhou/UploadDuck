import type { ItemAttributes, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { mapLimit } from '../../core/util/async.ts'
import { makeItem } from '../../core/util/paths.ts'
import type { B2Client } from './client.ts'
import type { B2Bucket, B2LifecycleRule } from './types.ts'

export interface BucketChanges {
  bucketType?: 'allPublic' | 'allPrivate'
  lifecycleRules?: B2LifecycleRule[]
  defaultServerSideEncryption?: { mode: 'SSE-B2'; algorithm: 'AES256' } | { mode: null }
  /** Fails with `conflict` when the bucket was modified since. */
  ifRevisionIs?: number
}

/** Buckets by name. File operations need the id, which never changes, so that it is looked up only once. */
export class Buckets {
  readonly #client: B2Client
  readonly #known = new Map<string, B2Bucket>()

  constructor(client: B2Client) {
    this.#client = client
    client.onUnknownBucket = () => this.#known.clear()
  }

  async list(signal?: AbortSignal): Promise<B2Bucket[]> {
    const { buckets: allowed } = this.#client.authorization
    const found = !allowed ? await this.#query({}, signal)
      : !this.#client.can('listBuckets') ? allowed.flatMap(b => b.name === undefined ? [] : [{ bucketId: b.id, bucketName: b.name }])
      // Restricted keys have to ask for each of their buckets.
      : (await mapLimit(allowed, 4, b => this.#query({ bucketId: b.id }, signal))).flat()
    this.#known.clear()
    for (const bucket of found) this.#known.set(bucket.bucketName, bucket)
    return found
  }

  async id(name: string, signal?: AbortSignal): Promise<string> {
    return (this.#restriction(name) ?? this.#known.get(name) ?? await this.read(name, signal)).bucketId
  }

  /** Last known state; never sends a request. */
  known(name: string): B2Bucket | undefined { return this.#known.get(name) }

  /** Current state from the server. */
  async read(name: string, signal?: AbortSignal): Promise<B2Bucket> {
    const restriction = this.#restriction(name)
    if (restriction && !this.#client.can('listBuckets')) return restriction
    const [bucket] = await this.#query(restriction ? { bucketId: restriction.bucketId } : { bucketName: name }, signal)
    if (!bucket) { this.#known.delete(name); throw new BackendError('not-found', `Bucket ${name} does not exist`, { path: '/' + name }) }
    this.#known.set(name, bucket)
    return bucket
  }

  async create(name: string, type: string, signal?: AbortSignal): Promise<B2Bucket> {
    const { accountId } = this.#client.authorization
    const bucket = await this.#client.call<B2Bucket>('b2_create_bucket', { accountId, bucketName: name, bucketType: type }, { ...(signal && { signal }) })
    this.#known.set(name, bucket)
    return bucket
  }

  /** Settings that are not mentioned (CORS rules, object lock, ...) stay as they are. */
  async update(name: string, changes: BucketChanges, signal?: AbortSignal): Promise<void> {
    const { accountId } = this.#client.authorization
    const bucketId = await this.id(name, signal)
    this.#known.set(name, await this.#client.call<B2Bucket>('b2_update_bucket', { accountId, bucketId, ...changes }, { ...(signal && { signal }) }))
  }

  async remove(name: string, signal?: AbortSignal): Promise<void> {
    const { accountId } = this.#client.authorization
    await this.#client.call('b2_delete_bucket', { accountId, bucketId: await this.id(name, signal) }, { retries: 0, ...(signal && { signal }) })
    this.#known.delete(name)
  }

  item(bucket: B2Bucket): RemoteItem {
    const region = this.region
    const algorithm = bucket.defaultServerSideEncryption?.value?.algorithm
    const attributes: ItemAttributes = { ...(region && { region }), ...(algorithm && { encryption: { algorithm } }), ...(bucket.revision !== undefined && { revision: String(bucket.revision) }) }
    return makeItem('/' + bucket.bucketName, 'volume', attributes, { ...(region && { region }) })
  }

  /** All buckets of an account are in one region, e.g. `us-west-004`. */
  get region(): string | undefined { return /^https?:\/\/s3\.([^.]+)\./.exec(this.#client.authorization.s3ApiUrl ?? '')?.[1] }

  async #query(filter: { bucketId?: string; bucketName?: string }, signal?: AbortSignal): Promise<B2Bucket[]> {
    const { accountId } = this.#client.authorization
    if (!this.#client.can('listBuckets')) throw new BackendError('access-denied', 'The application key does not allow listing buckets')
    return (await this.#client.call<{ buckets: B2Bucket[] }>('b2_list_buckets', { accountId, ...filter }, { ...(signal && { signal }) })).buckets
  }

  /** What the authorization tells about a bucket of a restricted key; undefined for unrestricted keys. */
  #restriction(name: string): B2Bucket | undefined {
    const { buckets } = this.#client.authorization
    if (!buckets) return undefined
    const bucket = buckets.find(b => b.name === name)
    if (!bucket) throw new BackendError('access-denied', `The application key does not give access to bucket ${name}`, { path: '/' + name })
    return { bucketId: bucket.id, bucketName: name }
  }
}
