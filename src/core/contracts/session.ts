import type { Readable } from 'node:stream'
import type { Acl, Checksum, ChecksumAlgorithm, EncryptionSetting, ItemAttributes, PathRef, RemoteItem } from './item.ts'
import type { Credentials, Host, ProtocolDescriptor } from './host.ts'
import type { SessionContext } from './context.ts'

/**
 * One authenticated connection to a server. A session runs operations for a single worker at a time unless
 * `concurrent` is true; the connection pool opens more sessions when parallelism is needed.
 *
 * Rules for implementations
 * - Reject with `BackendError` only. Never resolve with partial results after a failure.
 * - Honour `signal` promptly in every operation and release sockets, handles and timers.
 * - Stream file contents; never buffer whole files.
 * - Only put a feature on `features` when it is really implemented and usable for this connection.
 */
export interface Session {
  readonly host: Host
  readonly descriptor: ProtocolDescriptor
  readonly connected: boolean
  /** True when operations may run in parallel on this session (stateless HTTP APIs, SFTP). */
  readonly concurrent: boolean
  /** Whether this connection is encrypted, when that is only known after `connect`. Absent: `descriptor.secure`. */
  readonly encrypted?: boolean
  /** Valid after `connect` resolved; may depend on server capabilities. */
  readonly features: SessionFeatures

  /** Opens the transport and logs in. Uses `context.login` to obtain missing or corrected credentials. */
  connect(signal?: AbortSignal): Promise<void>
  /** Graceful shutdown. Idempotent, never rejects. */
  close(): Promise<void>
  /** Cheap keep-alive; rejects when the connection is dead. */
  ping?(signal?: AbortSignal): Promise<void>
}

export interface OpOptions { signal?: AbortSignal }

export interface SessionFeatures {
  // ---- required for every protocol
  /** Initial directory (server home, or `/`). Ignores `host.defaultPath`, which the caller resolves. */
  home(options?: OpOptions): Promise<PathRef>
  /** Yields the children of `directory` in chunks as they arrive. Rejects with `not-found` for a missing folder. */
  list(directory: PathRef, options?: ListOptions): AsyncIterable<RemoteItem[]>
  /** Current attributes, or rejects with `not-found`. */
  stat(path: PathRef, options?: OpOptions): Promise<RemoteItem>
  read(file: PathRef, options?: ReadOptions): Promise<Readable>
  /**
   * False when only a complete `read` of `file` can detect damaged data (end-to-end encryption). Downloads then use one
   * stream and start over instead of resuming. Absent means that ranges are as good as the whole file.
   */
  ranges?(file: PathRef, options?: OpOptions): Promise<boolean>

  // ---- modification (absent on read-only connections)
  /** Takes files of every size the provider accepts; splits the stream itself where one request is limited. */
  write?(file: PathRef, source: Readable, options: WriteOptions): Promise<WriteResult>
  /**
   * Only for servers that store blocks sent ahead in any order. An interrupted `write` leaves everything before the stored
   * size minus this number of bytes as it was sent; behind that there may be gaps. A hard limit of the distance from the
   * first byte that is not confirmed to the last one sent, not of the number of requests. Absent: stored in order.
   */
  writeWindow?: number
  /**
   * An interrupted `write` never looks like a finished file: the previous one stays in its place, or `stat` and listings show
   * neither size nor date. Synchronisations then replace files in place, which keeps their metadata and access rights.
   */
  marksIncomplete?: boolean
  mkdir?(directory: PathRef, options?: MkdirOptions): Promise<RemoteItem>
  /** Creates an empty file. The caller falls back to `write` with an empty stream. */
  touch?(file: PathRef, options?: WriteAttributes & OpOptions): Promise<RemoteItem>
  /** `move.supported` returns false when the caller has to copy and delete instead. */
  move?: MoveFeature
  copy?: CopyFeature
  delete?: DeleteFeature
  symlink?(link: PathRef, target: string, options?: OpOptions): Promise<RemoteItem>
  multipart?: MultipartFeature

  // ---- attributes
  permissions?: PermissionFeature
  timestamps?: TimestampFeature
  acl?: AclFeature
  metadata?: MetadataFeature
  storageClass?: StorageClassFeature
  encryption?: EncryptionFeature
  /** Server-side checksum of an existing file. */
  checksum?(file: PathRef, algorithm?: ChecksumAlgorithm, options?: OpOptions): Promise<Checksum | undefined>
  /** Algorithm the server verifies when passed as `WriteOptions.checksum` / `PartOptions.checksum`; undefined when it verifies none. */
  checksumAlgorithm?: ChecksumAlgorithm

  // ---- volumes
  location?: LocationFeature
  versioning?: VersioningFeature
  lifecycle?: LifecycleFeature
  logging?: LoggingFeature
  transferAcceleration?: ToggleFeature

  // ---- other
  search?(directory: PathRef, query: string, options?: ListOptions): AsyncIterable<RemoteItem[]>
  quota?(options?: OpOptions & { path?: PathRef }): Promise<Quota>
  lock?: LockFeature
  share?: ShareFeature
  /** Web, provider, CDN and signed URLs. Must not touch the network unless `signed` URLs require it. */
  urls?(file: RemoteItem, options?: OpOptions): Promise<UrlEntry[]>
  /** Raw protocol command (FTP `SITE`, SSH exec). Output lines go to `onOutput`. */
  command?(command: string, onOutput: (line: string) => void, options?: OpOptions & { cwd?: PathRef }): Promise<void>
  archive?: ArchiveFeature
  restore?: RestoreFeature
  /** Announces the files of a transfer so that the server can schedule them together (tape archives). */
  bulk?: BulkFeature
  cdn?: CdnFeature
}

export interface ListOptions extends OpOptions {
  /** Include previous versions, delete markers and trashed files where the provider supports it. */
  versions?: boolean
  /**
   * Called for every stored entry that exists but cannot be shown, e.g. one whose name cannot be decrypted. Without it
   * the listing rejects with `vault-failure` after the last readable entry, so that nobody takes the others for missing.
   * `path` is the path as stored on the server, never clear text.
   */
  onUnreadable?: (entry: { path: string; reason: string }) => void
}

export interface ReadOptions extends OpOptions {
  /** First byte, default 0. */
  offset?: number
  /** Number of bytes; undefined reads to the end. */
  length?: number
  /**
   * The caller detects damaged data itself. Allows ranges of files for which `SessionFeatures.ranges` is false; they are
   * refused with `unsupported` otherwise.
   */
  unverified?: boolean
}

export interface WriteAttributes {
  contentType?: string
  metadata?: Record<string, string>
  modified?: number
  created?: number
  mode?: number
  acl?: Acl
  storageClass?: string
  encryption?: EncryptionSetting
  /** Checksum of the complete content, sent to or compared with the server when supported. */
  checksum?: Checksum
}

export interface WriteOptions extends WriteAttributes, OpOptions {
  /** Exact number of bytes `source` yields, or undefined when unknown. */
  size?: number
  /** Append at `offset` instead of replacing. Only used when `resumeSupported` is reported by the protocol. */
  append?: boolean
  offset?: number
  /** The target is known to exist. */
  exists?: boolean
  lockToken?: string
}

export interface WriteResult {
  /** Reference to the stored file, with new `fileId`/`versionId` when the provider issues them. */
  ref: PathRef
  attributes: ItemAttributes
}

export interface MkdirOptions extends OpOptions {
  /** Region for new buckets/containers. */
  region?: string
  mode?: number
  storageClass?: string
}

export interface MoveFeature {
  supported(source: PathRef, target: PathRef): boolean
  /** Moves or renames in place; folders move with their contents when `recursive`. */
  readonly recursive: boolean
  /** `overwrite` replaces an existing target; otherwise reject with `conflict`. */
  run(source: PathRef, target: PathRef, options?: OpOptions & { overwrite?: boolean }): Promise<RemoteItem>
}

export interface CopyFeature {
  /** Server-side copy; `target` is on the same host. */
  supported(source: PathRef, target: PathRef): boolean
  readonly recursive: boolean
  run(source: PathRef, target: PathRef, options?: OpOptions & { overwrite?: boolean }): Promise<RemoteItem>
}

export interface DeleteFeature {
  /** When true a folder is removed with its contents by one call; otherwise the caller passes children first. */
  readonly recursive: boolean
  /** Bulk deletion. A ref with `versionId` deletes that version permanently. */
  run(items: PathRef[], options?: OpOptions & { onDeleted?: (item: PathRef) => void }): Promise<void>
  /** Moves to the provider's trash. */
  trash?(items: PathRef[], options?: OpOptions & { onDeleted?: (item: PathRef) => void }): Promise<void>
}

export interface MultipartFeature {
  /** Files at or above this size are uploaded in parts by the transfer engine. */
  readonly threshold: number
  readonly minPartSize: number
  readonly maxParts: number
  /** Part size for a file of `size` bytes. `file` matters in vaults, where parts have to end on a chunk boundary. */
  partSize(size: number, file?: PathRef): number
  /** False when `file` has to be uploaded with `write` instead. Absent means every file is supported. */
  supported?(file: PathRef): boolean
  /**
   * Restriction on part sizes, the last part excepted: every size must be a multiple of this many bytes, or all parts
   * must have the same size (`equal`). Absent promises that parts of any size from `minPartSize` on can be mixed;
   * vaults rely on that, because encryption makes part sizes uneven.
   */
  readonly partMultiple?: number | 'equal'
  /** Parts may be sent in parallel and out of order. */
  readonly parallel: boolean
  /** `create` needs `WriteOptions.checksum` of the whole content in this algorithm; the engine calculates it first. */
  readonly checksum?: ChecksumAlgorithm
  create(file: PathRef, options: WriteOptions): Promise<MultipartUpload>
  /**
   * Pending uploads for `file`, newest first; enables resuming. `size` and `modified` describe the local file: where the
   * server knows them, uploads of another version of the file are left out.
   */
  pending?(file: PathRef, options?: OpOptions & Pick<WriteOptions, 'size' | 'modified'>): Promise<MultipartUpload[]>
  /** Uploads part `number` (1-based). `source` yields exactly `size` bytes starting at `offset`. */
  uploadPart(upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart>
  listParts?(upload: MultipartUpload, options?: OpOptions): Promise<UploadedPart[]>
  complete(upload: MultipartUpload, parts: UploadedPart[], options?: OpOptions): Promise<WriteResult>
  abort(upload: MultipartUpload, options?: OpOptions): Promise<void>
}

/** Plain data, so that an interrupted upload can be persisted and resumed. */
export interface MultipartUpload {
  id: string
  file: PathRef
  createdAt?: number
  /** Part size demanded by the server for this upload; overrides `MultipartFeature.partSize`. */
  partSize?: number
  /** False when the server takes the parts of this upload only one at a time and in order; overrides `MultipartFeature.parallel`. */
  parallel?: boolean
  /** Provider specific plain-data state. */
  state?: Record<string, string>
}

export interface PartOptions extends OpOptions { offset: number; size: number; checksum?: Checksum }
export interface UploadedPart { number: number; size: number; etag?: string; checksum?: Checksum }

export interface PermissionFeature {
  set(item: PathRef, mode: number, options?: OpOptions): Promise<void>
  setOwner?(item: PathRef, owner: string, options?: OpOptions): Promise<void>
  setGroup?(item: PathRef, group: string, options?: OpOptions): Promise<void>
}

export interface TimestampFeature {
  set(item: PathRef, times: { modified?: number; created?: number }, options?: OpOptions): Promise<void>
}

export interface AclFeature {
  get(item: PathRef, options?: OpOptions): Promise<Acl>
  set(item: PathRef, acl: Acl, options?: OpOptions): Promise<void>
  /** Roles offered in the editor, e.g. `READ`, `WRITE`. */
  roles(item: PathRef): string[]
  /** Grantee templates offered in the editor (e.g. Everyone, e-mail address). */
  grantees(item: PathRef): { kind: Acl['entries'][number]['kind']; label: string; identifier?: string; placeholder?: string }[]
  /** Canned ACLs usable for uploads. */
  canned?: string[]
}

export interface MetadataFeature {
  get(item: PathRef, options?: OpOptions): Promise<Record<string, string>>
  /** Replaces the complete metadata set. */
  set(item: PathRef, metadata: Record<string, string>, options?: OpOptions): Promise<void>
  /** Header names suggested in the editor (Cache-Control, Content-Type, ...). */
  suggestions?: string[]
}

export interface Choice { id: string; label: string }

export interface StorageClassFeature {
  options(item?: PathRef): Choice[]
  get(item: PathRef, options?: OpOptions): Promise<string | undefined>
  set(item: PathRef, storageClass: string, options?: OpOptions): Promise<void>
}

export interface EncryptionFeature {
  /** May query KMS for available keys. */
  options(item?: PathRef, options?: OpOptions): Promise<(EncryptionSetting & { label: string })[]>
  get(item: PathRef, options?: OpOptions): Promise<EncryptionSetting | undefined>
  set(item: PathRef, setting: EncryptionSetting, options?: OpOptions): Promise<void>
}

export interface LocationFeature {
  options(): Choice[]
  defaultRegion?: string
  get(volume: PathRef, options?: OpOptions): Promise<string | undefined>
}

export interface ToggleFeature {
  get(volume: PathRef, options?: OpOptions): Promise<boolean>
  set(volume: PathRef, enabled: boolean, options?: OpOptions): Promise<void>
}

export interface VersioningFeature {
  /** Bucket-level configuration; absent when versioning is always on or not configurable. */
  config?: {
    get(volume: PathRef, options?: OpOptions): Promise<{ enabled: boolean; mfaDelete?: boolean }>
    set(volume: PathRef, config: { enabled: boolean; mfaDelete?: boolean }, options?: OpOptions): Promise<void>
  }
  /** Previous versions of one file, newest first, without the current one. */
  versions(file: PathRef, options?: OpOptions): Promise<RemoteItem[]>
  /** Makes the given version current. Absent when versions are read-only. */
  revert?(version: PathRef, options?: OpOptions): Promise<void>
  /** False when single versions cannot be deleted. */
  readonly deletable: boolean
}

export interface LifecycleConfig {
  /** Days until transition to `transitionClass`; undefined disables the rule. */
  transitionDays?: number
  transitionClass?: string
  /** Days until deletion; undefined disables the rule. */
  expirationDays?: number
}
export interface LifecycleFeature {
  transitionClasses: Choice[]
  get(volume: PathRef, options?: OpOptions): Promise<LifecycleConfig>
  set(volume: PathRef, config: LifecycleConfig, options?: OpOptions): Promise<void>
}

export interface LoggingConfig { enabled: boolean; target?: string; prefix?: string }
export interface LoggingFeature {
  get(volume: PathRef, options?: OpOptions): Promise<LoggingConfig>
  set(volume: PathRef, config: LoggingConfig, options?: OpOptions): Promise<void>
  /** Candidate target volumes. */
  targets?(volume: PathRef, options?: OpOptions): Promise<string[]>
  /** The setting covers all volumes of the account, and there is no prefix (Azure). */
  readonly account?: boolean
}

export interface Quota { used: number; available?: number }

export interface LockFeature {
  lock(file: PathRef, options?: OpOptions): Promise<string>
  unlock(file: PathRef, token: string, options?: OpOptions): Promise<void>
}

export interface ShareOptions extends OpOptions {
  /** Undefined creates a link without password. */
  password?: string
  /** Epoch ms. */
  expires?: number
  /** Grantee id from `recipients`; undefined = everyone with the link. */
  recipient?: string
}
export interface ShareFeature {
  download?: { supported(item: PathRef): boolean; create(item: PathRef, options?: ShareOptions): Promise<UrlEntry> }
  upload?: { supported(item: PathRef): boolean; create(item: PathRef, options?: ShareOptions): Promise<UrlEntry> }
  /** Password can be set on links. */
  readonly password: boolean
  /** Longest life of a link in days, 0 when it cannot be chosen; without a value there is no limit. */
  readonly maxDays?: { download?: number; upload?: number }
  /** People, groups or audiences to share with. `query` narrows them down where the server can search. */
  recipients?(item: PathRef, options?: OpOptions & { query?: string }): Promise<Choice[]>
  /** The server lists recipients only for a search term; without one `recipients` returns nothing. */
  readonly recipientSearch?: boolean
}

export type UrlKind = 'web' | 'provider' | 'cdn' | 'signed' | 'origin' | 'share' | 'torrent' | 'authenticated'
export interface UrlEntry {
  kind: UrlKind
  url: string
  /** Menu label, e.g. `Pre-Signed URL (expires in 24 hours)`. */
  label: string
  /** Epoch ms. */
  expires?: number
}

export type ArchiveFormat = 'tar' | 'tar.gz' | 'tar.bz2' | 'zip'
export interface ArchiveFeature {
  readonly formats: ArchiveFormat[]
  create(items: PathRef[], target: PathRef, format: ArchiveFormat, options?: OpOptions): Promise<void>
  expand(archive: PathRef, options?: OpOptions): Promise<void>
  canExpand(archive: PathRef): boolean
}

export interface RestoreFeature {
  supported(item: RemoteItem): boolean
  /** Requests a temporary copy from archive storage. */
  restore(item: PathRef, days: number, options?: OpOptions): Promise<void>
}

/** `website` is static website hosting of the bucket itself, `website-cdn` a distribution in front of it. */
export type CdnMethod = 'download' | 'streaming' | 'custom' | 'website' | 'website-cdn'
export interface CdnDistribution {
  id?: string
  method: CdnMethod
  enabled: boolean
  /** Human readable state, e.g. `In Progress`, `Deployed`. */
  status: string
  origin?: string
  /** CDN base URL. */
  url?: string
  cnames: string[]
  indexDocument?: string
  errorDocument?: string
  logging?: LoggingConfig
  analyticsUrl?: string
  /** Seconds. */
  ttl?: number
}
export interface CdnFeature {
  readonly name: string
  methods(volume: PathRef): CdnMethod[]
  read(volume: PathRef, method: CdnMethod, options?: OpOptions): Promise<CdnDistribution>
  write(volume: PathRef, distribution: CdnDistribution, options?: OpOptions): Promise<CdnDistribution>
  /** Object invalidation. */
  purge?(volume: PathRef, method: CdnMethod, files: PathRef[], options?: OpOptions): Promise<void>
  readonly supports: { index: boolean; cname: boolean; logging: boolean; analytics: boolean }
}

export interface BulkFile {
  file: PathRef
  /** Bytes; required for uploads. */
  size?: number
  /** The target is known to exist. */
  exists?: boolean
}
/** Plain data. */
export interface BulkPlan {
  id: string
  /** In the order the server wants them. */
  files: BulkFile[]
}
export interface BulkFeature {
  /** Call before the first `read`/`write`. Those calls find their plan by path, on every session of the same host. */
  prepare(kind: 'download' | 'upload', files: BulkFile[], options?: OpOptions): Promise<BulkPlan>
  /**
   * Always call at the end, also after a failure or cancellation (without the aborted signal): releases what was not
   * transferred.
   */
  finish(plan: BulkPlan, options?: OpOptions): Promise<void>
}

/** What a protocol package exports. */
export interface ProtocolModule {
  /** One descriptor per protocol id the module implements. */
  descriptors: ProtocolDescriptor[]
  /** Synchronous and free of side effects; all I/O happens in `Session.connect`. */
  createSession(host: Host, descriptor: ProtocolDescriptor, context: SessionContext): Session
  /** Whether interrupted uploads can be appended to (`WriteOptions.append`). */
  resumeUpload: boolean
}

export type { Credentials }
