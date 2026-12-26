import type { Readable } from 'node:stream'
import type {
  Choice, DeleteFeature, ItemAttributes, ListOptions, MkdirOptions, OpOptions, PathRef, ReadOptions, RemoteItem, SessionFeatures, VersioningFeature, WriteOptions, WriteResult,
} from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { childrenOf, escapeXml } from '../../core/net/xml.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { encodePath, isFolder, isRoot, keyOf, makeItem, ROOT, volumeOf } from '../../core/util/paths.ts'
import { emptyStream } from '../../core/util/streams.ts'
import { locate } from '../s3/endpoints.ts'
import type { Location } from '../s3/endpoints.ts'
import { attributesFrom, bucketOf, uploadHeaders, xmlBody } from '../s3/objects.ts'
import { S3Session } from '../s3/session.ts'
import type { SigningScope } from '../s3/session.ts'
import { signV2 } from '../s3/signer.ts'
import type { SignTarget } from '../s3/signer.ts'
import type { AwsLogin } from '../s3/types.ts'
import { bulkFeature, singlePutJob } from './bulk.ts'
import { blobChecksums, checksumType, contentChecksum, toContract } from './checksum.ts'
import { cleanupSignal, Ds3Client, JobEndedError } from './client.ts'
import { dateOf, itemOf, listDirectory, listPages, placementAttributes, prefixOf } from './list.ts'
import { parsePolicy, trimmed } from './messages.ts'
import type { Blob, DataPolicy, ObjectSpec } from './messages.ts'
import { dropPlanned, findPlanned, jobObjects, objectId } from './plans.ts'
import type { JobObject } from './plans.ts'
import { spool, Splitter } from './source.ts'
import { receiveObject, sendObject } from './transfer.ts'
import type { Upload } from './transfer.ts'

/** Applies where the data policy may only be read by administrators: the defaults of DS3. */
const UNKNOWN_POLICY: DataPolicy = { id: '', name: '', versioning: 'NONE', checksumType: 'MD5', checksumRequired: false }
const DELETE_LIMIT = 1000

const pick = ({ signal }: OpOptions = {}): { signal?: AbortSignal } => signal ? { signal } : {}

/**
 * Spectra BlackPearl: an S3 gateway to tape and disk archives. Data moves within jobs, which let the gateway plan media and
 * cache; everything else is the original S3 API with Signature Version 2 plus the DS3 requests of `Ds3Client`.
 */
export class SpectraSession extends S3Session {
  readonly #ds3 = new Ds3Client(request => this.request(request))
  /** Undefined without permission to read them. */
  #policies: (DataPolicy & { label: string })[] | undefined
  readonly #bucketPolicies = new Map<string, DataPolicy>()
  /** Turned off after the first failure, which would repeat for every folder. */
  #showPlacement = true

  override get listVersion(): 1 { return 1 }

  // ---- connection

  /** The keys of a gateway have nothing to do with those that the AWS command line client knows. */
  protected override async login(): Promise<AwsLogin> {
    const { descriptor } = this
    return {
      interactive: true,
      prompt: { title: descriptor.description, fields: { username: { label: descriptor.usernamePlaceholder! }, password: { label: descriptor.passwordPlaceholder!, secret: true }, save: true } },
      complete: c => !!c.username && !!c.password,
      provider: c => {
        const keys = { accessKeyId: c.username?.trim() ?? '', secretAccessKey: c.password?.trim() ?? '' }
        return { get: async () => keys }
      },
    }
  }

  protected override async verify(signal?: AbortSignal): Promise<void> {
    try { await this.listBuckets(signal) } catch (e) {
      const error = toBackendError(e)
      // Every user may list the own buckets, so the keys are wrong whatever reason the server names.
      throw error.status === 403 ? new BackendError('login-failure', error.message, { status: 403, cause: e }) : e
    }
    this.#policies = await this.#loadPolicies(signal)
  }

  protected override locate(bucket: string | undefined, key: string | undefined, region: string): Location {
    return locate(this.endpoint, bucket, key, { region, pathStyle: true, dualstack: false, accelerate: false })
  }

  /** DS3 signs the value of whichever checksum header a request has in the place of `Content-MD5`. */
  protected override sign(target: SignTarget & { headers: Record<string, string | string[]> }, { credentials, date }: SigningScope): undefined {
    const checksum = contentChecksum(target.headers)
    Object.assign(target.headers, signV2(target, { credentials, date, ...(checksum && { contentMd5: checksum.value }) }))
  }

  // ---- data policies

  async #loadPolicies(signal?: AbortSignal): Promise<(DataPolicy & { label: string })[] | undefined> {
    try {
      const [policies, rules, domains] = await Promise.all([
        this.#ds3.collection('data_policy', 'DataPolicy', signal), this.#ds3.collection('data_persistence_rule', 'DataPersistenceRule', signal),
        this.#ds3.collection('storage_domain', 'StorageDomain', signal),
      ])
      const names = new Map(domains.map(d => [trimmed(d, 'Id'), trimmed(d, 'Name')]))
      return policies.map(node => {
        const policy = parsePolicy(node)
        const targets = rules.filter(r => trimmed(r, 'DataPolicyId') === policy.id).map(r => names.get(trimmed(r, 'StorageDomainId'))).filter(Boolean)
        return { ...policy, label: targets.length ? `${policy.name} (${[...new Set(targets)].join(', ')})` : policy.name }
      })
    } catch (e) {
      const error = toBackendError(e)
      if (error.code === 'canceled') throw error
      this.context.log.info('Data policies are not accessible', { reason: error.message })
      return undefined
    }
  }

  /** Decides on checksums and on what happens to existing objects. */
  async #policyOf(bucket: string, signal?: AbortSignal): Promise<DataPolicy> {
    const known = this.#bucketPolicies.get(bucket)
    if (known) return known
    let policy = UNKNOWN_POLICY
    try { policy = await this.#ds3.policy((await this.#ds3.bucket(bucket, signal)).policyId, signal) } catch (e) {
      const error = toBackendError(e)
      if (error.code !== 'access-denied') throw error.status === 404 ? new BackendError('not-found', error.message, { path: '/' + bucket, status: 404 }) : error
    }
    this.#bucketPolicies.set(bucket, policy)
    return policy
  }

  // ---- attributes

  #head(file: PathRef, signal?: AbortSignal): Promise<HttpResponse> {
    return this.send({ method: 'HEAD', bucket: bucketOf(file), key: keyOf(file.path), query: { version_id: file.versionId }, ...(signal && { signal }) })
  }

  #attributes(response: HttpResponse): ItemAttributes {
    const { storageClass: _storageClass, checksum: _checksum, ...attributes } = attributesFrom(this, response)
    const modified = attributes.modified ?? dateOf(response.header('creation-date'))
    const checksums = blobChecksums(response.headers)
    // Checksums of several blobs cannot be combined into one of the file.
    const checksum = checksums?.values.size === 1 ? toContract({ type: checksums.type, value: checksums.values.get(0) ?? '' }) : undefined
    return { ...attributes, ...(modified !== undefined && { modified }), ...(checksum?.hash && { checksum }) }
  }

  /** Adds where the data of files is stored. Purely informative, so failures do not matter. */
  async #locateData(items: RemoteItem[], signal?: AbortSignal): Promise<RemoteItem[]> {
    const files = items.filter(i => i.type === 'file' && !i.attributes.previousVersion)
    if (!files.length || !this.#showPlacement) return items
    try {
      const placement = await this.#ds3.placement(bucketOf(files[0]!), files.map(f => ({ name: keyOf(f.path) })), signal)
      for (const file of files) {
        const found = placement.get(keyOf(file.path))
        if (found) Object.assign(file.attributes, placementAttributes(found))
      }
    } catch (e) {
      throwIfAborted(signal)
      this.#showPlacement = false
      this.context.log.info('Physical placement is not available', { reason: toBackendError(e).message })
    }
    return items
  }

  async *#list(directory: PathRef, options: ListOptions = {}): AsyncGenerator<RemoteItem[]> {
    throwIfAborted(options.signal)
    if (isRoot(directory)) {
      const buckets = await this.listBuckets(options.signal)
      if (buckets.length) yield buckets.map(b => makeItem('/' + b.name, 'volume', b.created === undefined ? {} : { created: b.created, modified: b.created }))
      return
    }
    for await (const items of listDirectory(this, directory, options)) yield await this.#locateData(items, options.signal)
  }

  async #stat(ref: PathRef, options?: OpOptions): Promise<RemoteItem> {
    const { path } = ref
    const signal = options?.signal
    throwIfAborted(signal)
    if (isRoot(ref)) return makeItem('/', 'directory')
    const bucket = bucketOf(ref)
    const key = keyOf(path)
    const missing = (e?: unknown) => new BackendError('not-found', undefined, { path, status: 404, cause: e })
    try {
      if (!key) { await this.send({ method: 'HEAD', bucket, ...(signal && { signal }) }); return makeItem(path, 'volume') }
      if (isFolder(ref)) {
        for await (const page of listPages(this, bucket, { prefix: prefixOf(ref), max: 1, ...(signal && { signal }) })) if (page.entries.length) return makeItem(path, 'directory')
        throw missing()
      }
      const response = await this.#head(ref, signal)
      // Without the version id of the server: deleting a ref that has one destroys the version instead of hiding the file.
      const item = makeItem(path, 'file', this.#attributes(response), ref.versionId === undefined ? {} : { versionId: ref.versionId })
      return (await this.#locateData([item], signal))[0]!
    } catch (e) { throw toBackendError(e).status === 404 ? missing(e) : e }
  }

  // ---- transfers

  #onWait = (blob: Blob, seconds: number): void => {
    this.context.transcript('info', `Waiting ${seconds} seconds until the server is ready to transfer ${blob.name}`)
  }

  async #cancel(job: string): Promise<void> {
    await this.#ds3.cancel(job, cleanupSignal()).catch(e => this.context.log.info('Cannot cancel job', { job, reason: toBackendError(e).message }))
  }

  async #read(file: PathRef, options: ReadOptions = {}): Promise<Readable> {
    const { signal, offset = 0 } = options
    let { length } = options
    throwIfAborted(signal)
    const bucket = bucketOf(file)
    const name = keyOf(file.path)
    const planned = findPlanned(this.host.uuid, 'download', objectId(file.path, file.versionId), true)
    let object = planned
    try {
      if (!object) {
        const spec: ObjectSpec = { name, ...(file.versionId !== undefined && { versionId: file.versionId }) }
        if (offset > 0 || length !== undefined) {
          const size = Number((await this.#head(file, signal)).header('content-length') ?? 0)
          length = Math.min(length ?? Infinity, Math.max(0, size - offset))
          if (length === 0) return emptyStream()
          Object.assign(spec, { offset, length })
        }
        object = jobObjects(await this.#ds3.createGetJob(bucket, [spec], signal), [spec])[0]!
      }
    } catch (e) { throw toBackendError(e).status === 404 ? new BackendError('not-found', undefined, { path: file.path, status: 404, cause: e }) : e }
    const { job, blobs } = object
    // The end of the object is known from its blobs, also for a plan.
    const end = blobs.reduce((n, b) => Math.max(n, b.offset + b.length), 0)
    length = Math.min(length ?? Infinity, Math.max(0, end - offset))
    if (length === 0) {
      if (!planned) await this.#cancel(job)
      return emptyStream()
    }
    if (blobs.some(b => !b.inCache && b.offset < offset + length! && b.offset + b.length > offset)) {
      this.context.transcript('info', `${name} is not in the cache of the server and has to be loaded from the archive first`)
    }
    return receiveObject(this.#ds3, object, {
      bucket, offset, length, ...(file.versionId !== undefined && { versionId: file.versionId }), ...(signal && { signal }), onWait: this.#onWait,
      // The job of a plan ends with the plan.
      release: async complete => { if (!complete && !planned) await this.#cancel(job) },
    })
  }

  async #write(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult> {
    const { signal } = options
    // Read errors are reported by whoever consumes the stream, which may not have started yet.
    source.on('error', () => undefined)
    const bucket = bucketOf(file)
    const key = keyOf(file.path) + (isFolder(file) ? '/' : '')
    let copy: Awaited<ReturnType<typeof spool>> | undefined
    let replaced = false
    // A source that never delivers anything would not notice the end of the operation otherwise.
    const onAbort = () => source.destroy()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      const policy = await this.#policyOf(bucket, signal)
      const type = checksumType(policy.checksumType) ?? 'MD5'
      // A job has to announce the size of its objects.
      if (options.size === undefined) copy = await spool(source, type, signal)
      const size = options.size ?? copy!.size
      const upload: Upload = {
        bucket, source: new Splitter(copy?.open() ?? source), headers: this.#uploadHeaders(file.path, options), checksumType: type, checksumRequired: policy.checksumRequired,
        ...(options.checksum && { checksum: options.checksum }), ...(signal && { signal }), onWait: this.#onWait,
      }
      const target: PathRef = { path: '/' + bucket + '/' + key, type: file.type }
      const remove = policy.versioning === 'NONE' && file.type === 'file' ? async () => {
        // Not found: an upload of somebody else is under way, and not an existing file that is in the way.
        await this.#head(target, signal)
        await upload.source.open(size)
        // The repetition of a deletion whose answer was lost finds nothing.
        await this.#deleteObject(target, signal).catch(e => { if (toBackendError(e).status !== 404) throw e })
        replaced = true
        this.context.transcript('info', `Deleted ${file.path}, because the data policy keeps only one version of a file`)
      } : undefined
      const object = await this.#sendInJob(target, size, remove, upload)
      const { versionId, attributes } = await this.#stored({ path: '/' + bucket + '/' + key, type: 'file' }, object, type, signal)
      const keepsVersions = policy.versioning === 'KEEP_MULTIPLE_VERSIONS'
      return { ref: { path: file.path, type: file.type, ...(keepsVersions && versionId !== undefined && { versionId }) }, attributes }
    } catch (e) {
      // It may have changed on the server.
      this.#bucketPolicies.delete(bucket)
      if (signal?.aborted) throw new BackendError('canceled')
      const error = toBackendError(e, { path: file.path })
      if (!replaced) throw error
      const { status, retryAfter } = error
      throw new BackendError(error.code, `The data policy keeps only one version, so the existing file was deleted before the upload, which then failed: ${error.message}`, {
        path: file.path, cause: e, ...(status !== undefined && { status }), ...(retryAfter !== undefined && { retryAfter }),
      })
    } finally {
      signal?.removeEventListener('abort', onAbort)
      source.destroy()
      await copy?.dispose()
    }
  }

  async #sendInJob(target: PathRef, size: number, remove: (() => Promise<void>) | undefined, upload: Upload): Promise<JobObject> {
    const planned = findPlanned(this.host.uuid, 'upload', target.path)
    if (planned && planned.blobs.reduce((n, b) => n + b.length, 0) === size) {
      try { await sendObject(this.#ds3, planned, upload) } catch (e) {
        if (e instanceof JobEndedError) dropPlanned(target.path, planned)
        throw e
      }
      dropPlanned(target.path, planned)
      return planned
    }
    const object = await singlePutJob(this.#ds3, target, size, remove, upload.signal)
    try { await sendObject(this.#ds3, object, upload) } catch (e) { await this.#cancel(object.job); throw e }
    return object
  }

  /** Reads the attributes back and compares the checksums that the server calculated with those of the data sent. */
  async #stored(file: PathRef, object: JobObject, type: string, signal?: AbortSignal): Promise<{ versionId?: string; attributes: ItemAttributes }> {
    const versionId = object.blobs[0]?.versionId
    const ref: PathRef = { ...file, ...(versionId !== undefined && { versionId }) }
    const response = await this.#head(ref, signal)
    const stored = blobChecksums(response.headers)
    if (stored?.type === type) for (const [offset, value] of object.received) {
      if (!stored.values.has(offset) || stored.values.get(offset) === value) continue
      await this.#deleteObject(ref, cleanupSignal())
      throw new BackendError('checksum-mismatch', 'The data stored on the server differs from the data sent')
    }
    return { ...(versionId !== undefined && { versionId }), attributes: this.#attributes(response) }
  }

  /** The S3 headers without those for features that DS3 does not have: ACLs, storage classes and encryption. */
  #uploadHeaders(path: string, { contentType, metadata, modified }: WriteOptions): Record<string, string> {
    const headers = uploadHeaders(this, path, { ...(contentType !== undefined && { contentType }), ...(metadata && { metadata }), ...(modified !== undefined && { modified }) })
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !name.startsWith('x-amz-') || name.startsWith('x-amz-meta-')))
  }

  // ---- modification

  async #mkdir(directory: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
    const { signal } = options
    throwIfAborted(signal)
    const name = keyOf(directory.path)
    if (name) {
      const { attributes } = await this.#write({ path: directory.path, type: 'directory' }, emptyStream(), { size: 0, contentType: 'application/x-directory', ...pick(options) })
      return makeItem(directory.path, 'directory', attributes.modified === undefined ? {} : { modified: attributes.modified })
    }
    // The place of a bucket is its data policy, which names the storage domains.
    await this.#ds3.createBucket(bucketOf(directory), options.region, signal)
    return makeItem(directory.path, 'volume', options.region === undefined ? {} : { region: options.region })
  }

  async #deleteObject(file: PathRef, signal?: AbortSignal): Promise<void> {
    await this.send({ method: 'DELETE', bucket: bucketOf(file), key: keyOf(file.path), query: { version_id: file.versionId }, ...(signal && { signal }) })
  }

  async #deleteFiles(files: PathRef[], onDeleted: (item: PathRef) => void, signal?: AbortSignal): Promise<void> {
    // Parsers turn a raw carriage return into a line feed, which would name another object.
    const xml = `<Delete>${files.map(f => `<Object><Key>${escapeXml(keyOf(f.path)).replaceAll('\r', '&#13;')}</Key></Object>`).join('')}</Delete>`
    const root = await this.xml({ method: 'POST', bucket: bucketOf(files[0]!), query: { delete: '' }, ...xmlBody(xml), ...(signal && { signal }) })
    const errors = new Map(childrenOf(root, 'Error').map(e => [trimmed(e, 'Key') ?? '', e]))
    for (const file of files) if (!errors.has(keyOf(file.path))) onDeleted(file)
    for (const [key, error] of errors) {
      const code = trimmed(error, 'Code') ?? ''
      throw new BackendError(/not_?found|nosuchkey/i.test(code) ? 'not-found' : 'access-denied', trimmed(error, 'Message') ?? code, { path: `/${bucketOf(files[0]!)}/${key}` })
    }
  }

  readonly #delete: DeleteFeature = {
    recursive: true,
    run: async (items, options) => {
      const signal = options?.signal
      const deleted = (item: PathRef) => options?.onDeleted?.(item)
      let batch: PathRef[] = []
      const flush = async () => { const files = batch; batch = []; if (files.length) await this.#deleteFiles(files, deleted, signal) }
      for (const item of items) {
        throwIfAborted(signal)
        const bucket = bucketOf(item)
        const key = keyOf(item.path)
        if (key && !isFolder(item) && item.versionId === undefined) {
          if (batch.length === DELETE_LIMIT || (batch[0] && bucketOf(batch[0]) !== bucket)) await flush()
          batch.push(item)
          continue
        }
        await flush()
        if (!key) { await this.#ds3.deleteBucket(bucket, signal); this.#bucketPolicies.delete(bucket) }
        // Names may contain wild cards, ids cannot.
        else if (isFolder(item)) await this.#ds3.deleteFolder((await this.#ds3.bucket(bucket, signal)).id, key, signal)
        else await this.#deleteObject(item, signal)
        deleted(item)
      }
      await flush()
    },
  }

  // ---- versions

  async #setVersioning(volume: PathRef, enabled: boolean, signal?: AbortSignal): Promise<void> {
    const bucket = bucketOf(volume)
    const { policyId } = await this.#ds3.bucket(bucket, signal)
    const others = (await this.#ds3.bucketsOfPolicy(policyId, signal)).filter(b => b.name !== bucket).map(b => b.name)
    if (others.length) {
      const policy = await this.#ds3.policy(policyId, signal)
      const names = others.length > 5 ? `${others.slice(0, 5).join(', ')} and ${others.length - 5} more` : others.join(', ')
      const accepted = await this.context.login.confirm('Change data policy', `Versioning is a setting of the data policy “${policy.name}”, which is also used by: ${names}. Change it for all of these buckets?`, { ok: 'Change' })
      if (!accepted) throw new BackendError('canceled')
    }
    if (enabled) await this.#ds3.setVersioning(policyId, 'KEEP_MULTIPLE_VERSIONS', signal)
    // Replaces files only after the new one was stored, but does not work with every storage domain.
    else await this.#ds3.setVersioning(policyId, 'KEEP_LATEST', signal).catch(e => {
      if (![400, 409].includes(Number(toBackendError(e).status))) throw e
      return this.#ds3.setVersioning(policyId, 'NONE', signal)
    })
    // Other buckets may use the same policy.
    this.#bucketPolicies.clear()
  }

  #versioning(): VersioningFeature {
    return {
      deletable: true,
      ...(this.#policies && { config: {
        get: async (volume, options) => ({ enabled: (await this.#ds3.policy((await this.#ds3.bucket(bucketOf(volume), options?.signal)).policyId, options?.signal)).versioning === 'KEEP_MULTIPLE_VERSIONS' }),
        set: (volume, { enabled }, options) => this.#setVersioning(volume, enabled, options?.signal),
      } }),
      versions: async (file, options) => {
        const bucket = bucketOf(file)
        const key = keyOf(file.path)
        const found: RemoteItem[] = []
        for await (const { entries } of listPages(this, bucket, { prefix: key, versions: true, ...pick(options) })) {
          found.push(...entries.filter(e => e.key === key && !e.latest).map(e => itemOf(bucket, e)))
          // Longer names with the same beginning follow.
          if (entries.some(e => e.key !== key)) break
        }
        return found.sort((a, b) => (b.attributes.modified ?? 0) - (a.attributes.modified ?? 0))
      },
      revert: async (version, options) => {
        const bucket = await this.#ds3.bucket(bucketOf(version), options?.signal)
        await this.#ds3.undelete(bucket.id, keyOf(version.path), version.versionId, options?.signal)
      },
    }
  }

  // ---- features

  protected override createFeatures(): SessionFeatures {
    const policies = this.#policies ?? []
    const choices: Choice[] = policies.map(p => ({ id: p.id, label: p.label }))
    const strict = policies.find(p => p.checksumRequired)
    const algorithm = strict && checksumType(strict.checksumType)
    const scheme = this.descriptor.secure ? 'https' : 'http'
    return {
      home: async () => ROOT,
      list: (directory, options) => this.#list(directory, options),
      stat: (path, options) => this.#stat(path, options),
      read: (file, options) => this.#read(file, options),
      write: (file, source, options) => this.#write(file, source, options),
      mkdir: (directory, options) => this.#mkdir(directory, options),
      delete: this.#delete,
      // Without this the data has to be written to a temporary file first, see `sendObject`.
      ...(algorithm && { checksumAlgorithm: toContract({ type: algorithm, value: '' }).algorithm }),
      checksum: async (file, wanted, options) => {
        const { checksum } = this.#attributes(await this.#head(file, options?.signal))
        return wanted === undefined || checksum?.algorithm === wanted ? checksum : undefined
      },
      ...(choices.length && { location: {
        options: () => choices,
        ...(choices.length === 1 && { defaultRegion: choices[0]!.id }),
        get: async (volume, options) => (await this.#ds3.bucket(bucketOf(volume), options?.signal)).policyId,
      } }),
      versioning: this.#versioning(),
      restore: {
        supported: item => item.type === 'file' && !item.attributes.previousVersion && item.attributes.custom?.['spectra.cached'] !== 'true',
        // How long the copy stays in the cache is up to the gateway.
        restore: async (item, _days, options) => { await this.#ds3.stage(bucketOf(item), [{ name: keyOf(item.path), ...(item.versionId !== undefined && { versionId: item.versionId }) }], options?.signal) },
      },
      bulk: bulkFeature(this.#ds3, this.host.uuid, (message, e) => this.context.log.info(message, { reason: toBackendError(e).message })),
      urls: async item => volumeOf(item.path) === undefined ? [] : [
        { kind: 'provider', url: `spectra://${this.endpoint.hostname}${encodePath(item.path)}`, label: 'Spectra URL' },
        { kind: 'authenticated', url: this.locate(volumeOf(item.path), keyOf(item.path), '').url.href, label: `${scheme.toUpperCase()} URL` },
      ],
    }
  }
}
