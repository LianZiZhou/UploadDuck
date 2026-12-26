import type { Readable } from 'node:stream'
import type { Credentials, Host, OAuthTokens, ProtocolDescriptor } from './host.ts'
import type { RemoteItem, PathRef } from './item.ts'
import type { LoginCallback, OptionReader, SessionContext } from './context.ts'
import type { MultipartUpload, OpOptions, ProtocolModule, Session, UploadedPart } from './session.ts'

/** Folder layout below the application support directory. */
export interface AppPaths {
  /** `%APPDATA%\\UploadDuck`, `~/Library/Application Support/UploadDuck`, `$XDG_CONFIG_HOME/uploadduck` */
  support: string
  bookmarks: string
  history: string
  profiles: string
  sessions: string
  transfers: string
  logs: string
  temp: string
  downloads: string
}

// ---- src/core/preferences
export interface PreferenceStore extends OptionReader {
  /** Explicitly set values only. */
  all(): Record<string, string>
  set(key: string, value: string | undefined): Promise<void>
  /** Resolves when all changes are stored. Rejects when one of them cannot be. */
  flush(): Promise<void>
  /** Reader with bookmark `custom` and descriptor `properties` layered on top. */
  forHost(host: Host, descriptor: ProtocolDescriptor): OptionReader
  onChange(listener: (key: string, value: string | undefined) => void): () => void
}

// ---- src/core/credentials
export interface CredentialStore {
  /** Loads password, passphrases and OAuth tokens for a bookmark. */
  load(host: Host, descriptor: ProtocolDescriptor): Promise<Credentials>
  save(host: Host, descriptor: ProtocolDescriptor, credentials: Credentials): Promise<void>
  delete(host: Host, descriptor: ProtocolDescriptor): Promise<void>
  loadTokens(host: Host, descriptor: ProtocolDescriptor): Promise<OAuthTokens | undefined>
  saveTokens(host: Host, descriptor: ProtocolDescriptor, tokens: OAuthTokens): Promise<void>
  /** Generic secrets: vault passphrases, proxy passwords. */
  getSecret(service: string, account: string): Promise<string | undefined>
  setSecret(service: string, account: string, secret: string | undefined): Promise<void>
}

// ---- src/core/bookmarks
export interface HostCollection {
  list(): Host[]
  get(uuid: string): Host | undefined
  save(host: Host): Promise<Host>
  remove(uuids: string[]): Promise<void>
  reorder(uuids: string[]): Promise<void>
  /** Imports `.duck` files, returns the new bookmarks. */
  importFiles(paths: string[]): Promise<Host[]>
  /** Writes `.duck` files and returns their paths. */
  exportFiles(uuids: string[], directory: string): Promise<string[]>
  onChange(listener: () => void): () => void
  load(): Promise<void>
  close(): void
}

// ---- src/core/importers
/** Entry or file of the other application that was not imported. */
export interface SkippedEntry {
  name: string
  /** Why, in English. */
  reason: string
}
export interface BookmarkImporter {
  id: string
  /** Application name, e.g. `FileZilla`. */
  name: string
  /** Existing configuration file or folder, or undefined when the application is not installed. */
  locate(): Promise<string | undefined>
  /**
   * `path` overrides the located configuration. Passwords are returned separately and never put into `Host`.
   * `onSkipped` learns about entries and files that cannot be imported.
   */
  read(path?: string, onSkipped?: (entry: SkippedEntry) => void): Promise<{ host: Host; password?: string }[]>
  /**
   * Connection profile files (`.cyberduckprofile`) the bookmarks refer to; install them through
   * `ProfileRegistry.install` before saving the hosts.
   */
  profiles?(path?: string): Promise<string[]>
}

// ---- src/core/profiles
export interface ProfileEntry {
  /** `<protocol>-<vendor>` */
  id: string
  descriptor: ProtocolDescriptor
  enabled: boolean
  /** `default` ships with the app, `file` was installed by the user, `registry` comes from the online list. */
  origin: 'default' | 'file' | 'registry'
  installed: boolean
  /** Cannot be disabled (default protocols, or used by a bookmark). */
  locked: boolean
}
export interface ProfileRegistry {
  load(): Promise<void>
  /** Enabled descriptors in display order. */
  descriptors(): ProtocolDescriptor[]
  /** Finds by id and vendor, falling back to the plain protocol. */
  find(protocol: string, vendor?: string): ProtocolDescriptor | undefined
  /** By URL scheme, for quick connect and the CLI. */
  forScheme(scheme: string): ProtocolDescriptor[]
  entries(options?: { online?: boolean }): Promise<ProfileEntry[]>
  setEnabled(id: string, enabled: boolean): Promise<void>
  install(path: string): Promise<ProtocolDescriptor>
  module(protocol: string): Promise<ProtocolModule>
  onChange(listener: () => void): () => void
}

// ---- src/core/session
export interface SessionPool {
  readonly host: Host
  readonly descriptor: ProtocolDescriptor
  /** Upper bound of parallel connections. */
  readonly size: number
  /** Runs `fn` with a connected session. Broken sessions are replaced; retriable failures are repeated `retries` times. */
  use<T>(fn: (session: Session) => Promise<T>, options?: { signal?: AbortSignal; retries?: number }): Promise<T>
  close(): Promise<void>
}
export type SessionFactory = (host: Host, context?: Partial<SessionContext>) => Promise<Session>

// ---- src/core/cryptomator
export interface VaultInfo {
  /** Remote directory that contains `vault.cryptomator` or `masterkey.cryptomator`. */
  directory: PathRef
  format: number
  unlocked: boolean
}
export interface VaultService {
  /** Decorates a session: paths inside unlocked vaults are transparently encrypted and decrypted. */
  wrap(session: Session): Session
  /** Whether a listing contains a vault marker file. */
  detect(directory: PathRef, items: RemoteItem[]): boolean
  create(session: Session, directory: PathRef, passphrase: string, options?: { format?: 7 | 8; signal?: AbortSignal }): Promise<VaultInfo>
  unlock(session: Session, directory: PathRef, passphrase: string, signal?: AbortSignal): Promise<VaultInfo>
  lock(directory: PathRef): void
  lockAll(): void
  list(): VaultInfo[]
  /** Vault that contains `path`, if unlocked. */
  find(path: string): VaultInfo | undefined
  /** The session without the decoration: shows vaults as they are stored, even while they are unlocked. */
  unwrap(session: Session): Session
  /** The folder was moved or deleted through an undecorated session: all vaults at or below it are unknown again. */
  forget(path: string): void
  /**
   * Rejects with `unsupported` when deleting or moving `paths` would destroy a vault: the folder with its encrypted files, its keys,
   * or something in an open vault that is reached in another spelling. Asks the server where the names leave a doubt, so it also
   * finds vaults that nobody has opened yet. Allowed when the vault itself or a folder above it is among `paths`. Sessions check
   * what they are given; whoever deletes the contents of folders one by one has to ask for the outermost items before.
   */
  protect(session: Session, paths: string[], options?: OpOptions): Promise<void>
}

// ---- src/core/transfer
export type TransferKind = 'download' | 'upload' | 'sync' | 'copy'
/** What to do with files that already exist at the target. `compare` skips identical files. */
export type ExistsAction = 'ask' | 'overwrite' | 'resume' | 'rename' | 'rename-existing' | 'skip' | 'compare' | 'cancel'
export type SyncAction = 'download' | 'upload' | 'mirror' | 'cancel'
export type TransferState = 'queued' | 'preparing' | 'prompt' | 'running' | 'stopped' | 'failed' | 'complete'

export interface TransferRoot { remote: PathRef; local?: string; /** Copy target. */ target?: PathRef }

export interface TransferRequest {
  kind: TransferKind
  host: Host
  /** Target server of `copy` transfers. */
  targetHost?: Host
  roots: TransferRoot[]
  exists?: ExistsAction
  sync?: SyncAction
  /** Bytes per second; undefined uses the preference, -1 is unlimited. */
  bandwidth?: number
}

export interface TransferSnapshot extends TransferRequest {
  id: string
  name: string
  state: TransferState
  /** Localisable message plus arguments, e.g. `Downloading {0}`. */
  message?: string
  error?: import('../errors.ts').SerializedError
  transferred: number
  /** Undefined until all folders are listed. */
  size?: number
  files: { done: number; failed: number; skipped: number; total: number }
  /** Bytes per second, averaged. */
  speed: number
  /** Seconds. */
  remaining?: number
  currentFile?: string
  createdAt: number
  finishedAt?: number
}

/** Entry shown in the overwrite and synchronisation prompts. */
export interface TransferPromptItem {
  id: string
  parentId?: string
  name: string
  folder: boolean
  remote?: { size?: number; modified?: number }
  local?: { size?: number; modified?: number }
  /** Direction for sync, or `create` marker. */
  direction?: 'up' | 'down' | 'none'
  create: boolean
  warning?: string
}

export interface TransferPrompter {
  /** Asks how to treat existing files. `excluded` ids are skipped. */
  exists(transfer: TransferSnapshot, items: TransferPromptItem[]): Promise<{ action: ExistsAction; excluded: string[] }>
  /** `describe` recomputes directions when the user switches the action. */
  sync(transfer: TransferSnapshot, describe: (action: SyncAction) => TransferPromptItem[]): Promise<{ action: SyncAction; excluded: string[] }>
  /** One file failed. Returns whether to go on with the remaining files. */
  failed(transfer: TransferSnapshot, file: string, error: import('../errors.ts').BackendError): Promise<'continue' | 'retry' | 'cancel'>
}

export interface TransferQueue {
  list(): TransferSnapshot[]
  /** Adds and starts (subject to the connection limit). */
  add(request: TransferRequest): Promise<TransferSnapshot>
  /** Starts again: `resume` continues partial files, `reload` transfers everything. */
  restart(id: string, mode: 'resume' | 'reload'): Promise<void>
  stop(id: string): Promise<void>
  stopAll(): Promise<void>
  remove(ids: string[]): Promise<void>
  removeCompleted(): Promise<void>
  setBandwidth(id: string, bytesPerSecond: number | undefined): void
  setMaxTransfers(n: number): void
  onChange(listener: (snapshot: TransferSnapshot | undefined, removedId?: string) => void): () => void
  /** Resolves when the transfer reaches a final state. */
  wait(id: string): Promise<TransferSnapshot>
  load(): Promise<void>
  close(): Promise<void>
}

/** Random-access upload source (local file, or an encrypting view of it). Repeated reads yield identical bytes. */
export interface UploadSource { size: number; open(offset: number, length: number): Readable }
export interface ResumeRecord { upload: MultipartUpload; parts: UploadedPart[] }

// ---- src/core/editor
export interface EditorApp { id: string; name: string; path: string }
export interface EditorService {
  /** Installed applications able to open `fileName`; the default one first. */
  editors(fileName: string): Promise<EditorApp[]>
  /** Downloads to a temp folder, opens the editor and uploads after every save until `close`. */
  edit(pool: SessionPool, file: RemoteItem, options?: { editor?: string; signal?: AbortSignal; onUploaded?: (file: RemoteItem) => void; onError?: (e: unknown) => void }): Promise<{ localPath: string; close(): Promise<void> }>
  closeAll(): Promise<void>
}
/** `.duckversions` support for protocols without native versioning. */
export interface CustomVersioning {
  enabled(session: Session, file: PathRef): boolean
  /** Moves the current file into the versions folder and prunes old ones. */
  save(session: Session, file: PathRef, signal?: AbortSignal): Promise<void>
  list(session: Session, file: PathRef, signal?: AbortSignal): Promise<RemoteItem[]>
  revert(session: Session, version: PathRef, signal?: AbortSignal): Promise<void>
}

// ---- src/core/discovery
export interface DiscoveryService { start(): void; stop(): void; list(): Host[]; onChange(listener: (added?: Host) => void): () => void }

/** Services of the surrounding process (Electron main, CLI). */
export interface PlatformServices {
  openExternal(url: string): Promise<void>
  notify(title: string, body: string, options?: { transferId?: string }): void
  /** PAC/system proxy lookup: returns e.g. `PROXY host:port`, `SOCKS5 host:port` or `DIRECT`. */
  resolveSystemProxy(url: string): Promise<string>
  setProgress(fraction: number | undefined, activeTransfers: number): void
  /** Moves a local file or folder to the trash. Rejects when that is impossible; the caller must not delete it instead. */
  trash?(path: string): Promise<void>
  /** Encryption with the OS user key, used when no OS credential store is available. */
  encrypt?(plain: string): Promise<string>
  decrypt?(cipher: string): Promise<string>
}
export type { LoginCallback }
