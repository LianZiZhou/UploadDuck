/** Typed RPC between the UI windows, the engine (utility process) and the Electron main process. Plain data only. */
import type {
  Acl, CdnDistribution, CdnMethod, Checksum, Choice, EditorApp, EncryptionSetting, ExistsAction, Host, LifecycleConfig, LoggingConfig,
  LoginPrompt, PathRef, ProfileEntry, ProtocolDescriptor, Quota, RemoteItem, SerializedError, SkippedEntry, SyncAction, TranscriptKind,
  TransferPromptItem, TransferRequest, TransferSnapshot, UrlEntry, VaultInfo, ArchiveFormat, Credentials,
} from '../core/contracts/index.ts'

/** Identifies one browser window's connection. Chosen by the UI (window id). */
export type BrowserId = string
export type BookmarkSource = 'bookmarks' | 'history' | 'bonjour'

/** What the connected server supports; menus and toolbars are enabled from this. */
export interface Capabilities {
  write: boolean; mkdir: boolean; touch: boolean; move: boolean; copy: boolean; delete: boolean; trash: boolean; symlink: boolean
  permissions: boolean; owner: boolean; group: boolean; timestamps: boolean; acl: boolean; metadata: boolean
  storageClass: boolean; encryption: boolean; location: boolean; versions: boolean; revert: boolean; versioningConfig: boolean
  lifecycle: boolean; logging: boolean; transferAcceleration: boolean; serverSearch: boolean; quota: boolean
  shareDownload: boolean; shareUpload: boolean; sharePassword: boolean; shareSearch: boolean; /** See `ShareFeature.maxDays`. */ shareMaxDays?: { download?: number; upload?: number }; command: boolean; restore: boolean; cdn: boolean
  archive: ArchiveFormat[]
  regions: Choice[]; defaultRegion?: string
}

export interface BrowserState {
  id: BrowserId
  host: Host
  descriptor: ProtocolDescriptor
  home: PathRef
  workdir: PathRef
  /** Unlocked vault that contains `workdir`. */
  vault?: string
  capabilities: Capabilities
  /** Transport is encrypted. */
  secure: boolean
}

export interface ActivityInfo { id: string; browserId?: BrowserId; title: string; status?: string; state: 'waiting' | 'running'; startedAt: number }

/** One tab of data for the info window. Undefined members are not supported by the server. */
export interface InfoData {
  items: RemoteItem[]
  acl?: { value: Acl; roles: string[]; grantees: { kind: string; label: string; identifier?: string; placeholder?: string }[] }
  metadata?: { value: Record<string, string>; suggestions: string[] }
  versions?: { items: RemoteItem[]; revert: boolean; delete: boolean }
  storageClass?: { value?: string; options: Choice[] }
  encryption?: { value?: EncryptionSetting; options: (EncryptionSetting & { label: string })[] }
  location?: string
  versioning?: { enabled: boolean; mfaDelete?: boolean }
  lifecycle?: { value: LifecycleConfig; transitionClasses: Choice[] }
  /** `account`: see `LoggingFeature`. */
  logging?: { value: LoggingConfig; targets: string[]; account?: boolean }
  transferAcceleration?: boolean
  cdn?: { name: string; methods: CdnMethod[]; distribution: CdnDistribution; supports: { index: boolean; cname: boolean; logging: boolean; analytics: boolean; purge: boolean } }
  urls?: UrlEntry[]
  checksum?: Checksum
}
export type InfoTab = 'general' | 'permissions' | 'acl' | 'metadata' | 'versions' | 's3' | 'cdn'

/** Questions from the engine; answered with `prompt.respond`. `browserId` selects the window that shows it. */
export type PromptRequest = { id: string; browserId?: BrowserId } & (
  | { kind: 'login'; host: Host; descriptor: ProtocolDescriptor; prompt: LoginPrompt }
  | {
    kind: 'confirm'; title: string; message: string; ok: string; cancel: string; suppressKey?: string
    /** Label of a third answer. */
    other?: string
    /** `cancel` is the default button, because agreeing cannot be undone. */
    cautious?: boolean
  }
  | { kind: 'text'; title: string; message: string; value?: string; secret?: boolean; save?: boolean; /** The option to save is selected at first. */ saveDefault?: boolean; optional?: boolean; confirmSecret?: boolean }
  | { kind: 'host-key'; hostname: string; port: number; type: string; fingerprint: string; changed: boolean }
  | { kind: 'certificate'; hostname: string; reason: string; chain: CertificateInfo[]; /** Another certificate was accepted for this server before. */ changed?: boolean }
  | { kind: 'exists'; transfer: TransferSnapshot; items: TransferPromptItem[] }
  | { kind: 'sync'; transfer: TransferSnapshot; items: Record<Exclude<SyncAction, 'cancel'>, TransferPromptItem[]> }
  | { kind: 'transfer-error'; transfer: TransferSnapshot; file: string; error: SerializedError }
  | { kind: 'oauth'; provider: string; url: string }
)
export type PromptAnswers = {
  login: Credentials | null
  confirm: { ok: boolean; /** The third answer was chosen; `ok` is false then. */ other?: boolean; suppress?: boolean }
  text: { value: string; save?: boolean } | null
  'host-key': { accept: boolean; always: boolean }
  certificate: { accept: boolean; always: boolean }
  exists: { action: ExistsAction; excluded: string[] }
  sync: { action: SyncAction; excluded: string[] }
  'transfer-error': 'continue' | 'retry' | 'cancel'
  oauth: { cancel: true }
}
export interface CertificateInfo { subject: string; issuer: string; validFrom: number; validTo: number; serialNumber: string; sha1: string; sha256: string; altNames: string[]; pem: string }

type P<T> = Promise<T>
export interface EngineMethods {
  // ---- protocols and profiles
  'protocols.list'(): P<ProtocolDescriptor[]>
  'profiles.list'(options?: { online?: boolean }): P<ProfileEntry[]>
  'profiles.setEnabled'(id: string, enabled: boolean): P<void>
  'profiles.install'(path: string): P<ProtocolDescriptor>
  // ---- hosts
  /** Accepts `host`, `user@host`, or a URL. */
  'host.parse'(input: string): P<Host>
  'host.create'(protocol: string, vendor?: string): P<Host>
  'host.url'(host: Host, path?: string): P<string>
  /**
   * Values for fields of the bookmark that are still empty, from `~/.ssh/config` (SFTP) or `~/.aws/credentials` (S3).
   * Both files are only read, and nothing secret is returned.
   */
  'host.suggest'(host: Host): P<{ username?: string; port?: number; identityFile?: string }>
  'host.reachable'(host: Host): P<{ reachable: boolean; reason?: string }>
  // ---- bookmarks
  'bookmarks.list'(source: BookmarkSource): P<Host[]>
  'bookmarks.save'(host: Host): P<Host>
  'bookmarks.remove'(source: BookmarkSource, uuids: string[]): P<void>
  'bookmarks.reorder'(uuids: string[]): P<void>
  'bookmarks.sort'(by: 'nickname' | 'hostname' | 'protocol'): P<void>
  'bookmarks.importFiles'(paths: string[]): P<Host[]>
  'bookmarks.exportFiles'(uuids: string[], directory: string): P<string[]>
  'bookmarks.importers'(): P<{ id: string; name: string; path?: string; found: boolean }[]>
  'bookmarks.importFrom'(importer: string, path?: string): P<{ added: Host[]; skipped: SkippedEntry[] }>
  'bookmarks.setPassword'(uuid: string, password: string | undefined): P<void>
  /** Whether a password is stored for the bookmark. */
  'bookmarks.hasPassword'(uuid: string): P<boolean>
  /** Icon of the web site (`webUrl`) as data URL; undefined without one or while `bookmark.favicon.download` is off. */
  'bookmarks.favicon'(uuid: string): P<string | undefined>
  // ---- browser
  /** `credentials` are used for the first login attempt; `credentials.save` decides about the credential store. */
  'browser.connect'(browser: BrowserId, host: Host, credentials?: Credentials): P<BrowserState>
  'browser.disconnect'(browser: BrowserId): P<void>
  'browser.state'(browser: BrowserId): P<BrowserState | undefined>
  /** Lists from the cache unless `refresh`. Large folders additionally stream through the `list.chunk` event. */
  'browser.list'(browser: BrowserId, directory: PathRef, options?: { refresh?: boolean; versions?: boolean }): P<RemoteItem[]>
  'browser.setWorkdir'(browser: BrowserId, directory: PathRef): P<void>
  'browser.resolve'(browser: BrowserId, path: string): P<RemoteItem>
  'browser.setEncoding'(browser: BrowserId, encoding: string): P<void>
  /** Cancels all running background tasks of the browser. */
  'browser.stop'(browser: BrowserId): P<void>
  /** Recursive search; results stream through `search.chunk` and are returned at the end. */
  'browser.search'(browser: BrowserId, directory: PathRef, query: string): P<RemoteItem[]>
  'browser.command'(browser: BrowserId, command: string, cwd: PathRef): P<void>
  'browser.quota'(browser: BrowserId, path?: PathRef): P<Quota | undefined>
  // ---- files
  'files.mkdir'(browser: BrowserId, parent: PathRef, name: string, options?: { region?: string }): P<RemoteItem>
  'files.mkvault'(browser: BrowserId, parent: PathRef, name: string, options: { passphrase: string; save?: boolean; region?: string }): P<VaultInfo>
  'files.touch'(browser: BrowserId, parent: PathRef, name: string): P<RemoteItem>
  'files.symlink'(browser: BrowserId, target: PathRef, name: string): P<RemoteItem>
  'files.rename'(browser: BrowserId, item: PathRef, name: string): P<RemoteItem>
  /** Drag and drop or cut/paste within one server. */
  'files.move'(browser: BrowserId, items: PathRef[], directory: PathRef): P<RemoteItem[]>
  'files.copy'(browser: BrowserId, items: PathRef[], directory: PathRef): P<RemoteItem[]>
  'files.duplicate'(browser: BrowserId, item: PathRef, name: string): P<RemoteItem>
  'files.delete'(browser: BrowserId, items: PathRef[], options?: { trash?: boolean }): P<void>
  'files.revert'(browser: BrowserId, version: PathRef): P<void>
  'files.restore'(browser: BrowserId, items: PathRef[], days: number): P<void>
  'files.archive'(browser: BrowserId, items: PathRef[], format: ArchiveFormat): P<void>
  'files.expand'(browser: BrowserId, items: PathRef[]): P<void>
  'files.size'(browser: BrowserId, items: PathRef[]): P<{ size: number; files: number }>
  'files.urls'(browser: BrowserId, item: RemoteItem): P<UrlEntry[]>
  /** `query` is needed when `capabilities.shareSearch` is set. */
  'files.shareRecipients'(browser: BrowserId, item: PathRef, query?: string): P<Choice[]>
  'files.share'(browser: BrowserId, item: PathRef, options: { direction: 'download' | 'upload'; password?: string; expires?: number; recipient?: string }): P<UrlEntry>
  /** Downloads to the temp folder and returns the local path (Quick Look, open version, drag-out). */
  'files.preview'(browser: BrowserId, item: PathRef): P<string>
  'files.lockVault'(browser: BrowserId, directory: PathRef): P<void>
  'files.unlockVault'(browser: BrowserId, directory: PathRef): P<void>
  // ---- editor
  'editor.list'(fileName: string): P<EditorApp[]>
  'editor.open'(browser: BrowserId, item: RemoteItem, editor?: string): P<void>
  // ---- info window
  'info.read'(browser: BrowserId, items: PathRef[], tab: InfoTab): P<InfoData>
  'info.setPermissions'(browser: BrowserId, items: PathRef[], mode: number, options: { recursive: boolean; /** bits to change */ mask?: number }): P<void>
  'info.setOwner'(browser: BrowserId, items: PathRef[], owner?: string, group?: string, recursive?: boolean): P<void>
  'info.setTimestamp'(browser: BrowserId, items: PathRef[], modified: number): P<void>
  'info.setAcl'(browser: BrowserId, items: PathRef[], acl: Acl, recursive?: boolean): P<void>
  'info.setMetadata'(browser: BrowserId, items: PathRef[], metadata: Record<string, string>, recursive?: boolean): P<void>
  'info.setStorageClass'(browser: BrowserId, items: PathRef[], storageClass: string): P<void>
  'info.setEncryption'(browser: BrowserId, items: PathRef[], setting: EncryptionSetting): P<void>
  'info.setVersioning'(browser: BrowserId, volume: PathRef, config: { enabled: boolean; mfaDelete?: boolean }): P<void>
  'info.setLifecycle'(browser: BrowserId, volume: PathRef, config: LifecycleConfig): P<void>
  'info.setLogging'(browser: BrowserId, volume: PathRef, config: LoggingConfig): P<void>
  'info.setTransferAcceleration'(browser: BrowserId, volume: PathRef, enabled: boolean): P<void>
  'info.readCdn'(browser: BrowserId, item: PathRef, method: CdnMethod): P<CdnDistribution>
  'info.setCdn'(browser: BrowserId, item: PathRef, distribution: CdnDistribution): P<CdnDistribution>
  'info.purgeCdn'(browser: BrowserId, items: PathRef[], method: CdnMethod): P<void>
  // ---- transfers
  'transfers.list'(): P<TransferSnapshot[]>
  'transfers.add'(request: TransferRequest, browser?: BrowserId): P<TransferSnapshot>
  'transfers.restart'(id: string, mode: 'resume' | 'reload'): P<void>
  'transfers.stop'(ids: string[]): P<void>
  'transfers.remove'(ids: string[]): P<void>
  'transfers.removeCompleted'(): P<void>
  'transfers.setBandwidth'(id: string, bytesPerSecond?: number): P<void>
  'transfers.setMaxTransfers'(n: number): P<void>
  // ---- preferences, activities, workspace
  'prefs.all'(): P<Record<string, string>>
  'prefs.set'(key: string, value: string | undefined): P<void>
  'activities.list'(): P<ActivityInfo[]>
  'activities.cancel'(id: string): P<void>
  'workspace.save'(hosts: Host[]): P<void>
  'workspace.restore'(): P<Host[]>
  'prompt.respond'(id: string, answer: PromptAnswers[keyof PromptAnswers]): P<void>
  'prompt.pending'(browser?: BrowserId): P<PromptRequest[]>
  /** Delivered by the main process for custom-scheme OAuth redirects. */
  'oauth.callback'(url: string): P<void>
  'engine.shutdown'(): P<void>
}

export interface EngineEvents {
  'browser.state': BrowserState
  /** The connection was closed or lost. */
  'browser.closed': { browser: BrowserId; error?: SerializedError }
  'browser.message': { browser: BrowserId; message: string; busy: boolean }
  'browser.error': { browser?: BrowserId; error: SerializedError }
  /** Cached listings of these folders are stale: reload when visible. `select` are new items to highlight. */
  'browser.reload': { browser: BrowserId; directories: string[]; select?: string[] }
  'list.chunk': { browser: BrowserId; directory: string; items: RemoteItem[] }
  'search.chunk': { browser: BrowserId; query: string; items: RemoteItem[] }
  'command.output': { browser: BrowserId; line: string }
  'log': { browser?: BrowserId; kind: TranscriptKind; line: string }
  'bookmarks.changed': { source: BookmarkSource }
  'protocols.changed': null
  'transfer.changed': TransferSnapshot
  'transfer.removed': { id: string }
  'prefs.changed': { key: string; value?: string }
  'activity.changed': ActivityInfo
  'activity.removed': { id: string }
  'prompt': PromptRequest
  /** Answered elsewhere or obsolete. */
  'prompt.closed': { id: string }
  /** Emitted by the bridge itself: a new engine process has replaced a crashed one. State read before is stale, read it again. */
  'engine.restarted': null
}

export type WindowKind = 'browser' | 'transfers' | 'info' | 'preferences' | 'bookmark' | 'activity' | 'about'
export interface WindowParams { host?: Host; browserId?: BrowserId; items?: PathRef[]; tab?: string; bookmarkUuid?: string }
export interface FileFilter { name: string; extensions: string[] }

/** Services of the Electron main process, called from the UI. */
export interface ShellMethods {
  'app.info'(): P<{ name: string; version: string; platform: 'win32' | 'darwin' | 'linux'; locale: string; /** Tags of the shipped catalogues, always including `en`. */ locales: string[]; electron: string; node: string; supportFolder: string; logFile: string; hostname: string; username: string }>
  'app.quit'(): P<void>
  'app.relaunch'(): P<void>
  'window.params'(): P<{ kind: WindowKind; id: string; params: WindowParams }>
  'window.open'(kind: WindowKind, params?: WindowParams): P<string>
  /** Sends `window.params` to open windows of this kind without focusing or opening them. */
  'window.notify'(kind: WindowKind, params: WindowParams): P<void>
  'window.control'(action: 'minimize' | 'maximize' | 'restore' | 'close' | 'focus'): P<void>
  'window.setTitle'(title: string): P<void>
  'window.setBounds'(size: { width?: number; height?: number }): P<void>
  'dialog.open'(options: { title?: string; defaultPath?: string; directories?: boolean; files?: boolean; multiple?: boolean; filters?: FileFilter[]; button?: string }): P<string[]>
  'dialog.save'(options: { title?: string; defaultPath?: string; filters?: FileFilter[]; button?: string }): P<string | undefined>
  'shell.openExternal'(url: string): P<void>
  'shell.openPath'(path: string): P<void>
  'shell.showItem'(path: string): P<void>
  /** Shows the file in Quick Look (macOS only; rejects with `unsupported` elsewhere). */
  'shell.quickLook'(path: string): P<void>
  'shell.openTerminal'(host: Host, directory: string): P<void>
  'clipboard.writeText'(text: string): P<void>
  /** Local files copied in the system's file manager. */
  'clipboard.readFiles'(): P<string[]>
  /** Starts a native drag of existing local files. */
  'drag.start'(paths: string[]): P<void>
  'fs.stat'(path: string): P<{ exists: boolean; directory: boolean; size: number; modified: number }>
  'print.listing'(html: string): P<void>
  'handler.isDefault'(scheme: string): P<boolean>
  'handler.setDefault'(scheme: string, enabled: boolean): P<void>
  /** `page` is the place to download the new version when this copy cannot replace itself. */
  'updates.check'(): P<{ available: boolean; version?: string; notes?: string; page?: string }>
  'updates.install'(): P<void>
}
export interface ShellEvents {
  'window.state': { maximized: boolean; focused: boolean; fullscreen: boolean }
  /** Native menu (macOS) or accelerator invoked a command, see `src/shared/commands.ts`. */
  'command': { command: string; args?: unknown }
  /** URL or `.duck` file opened by the OS. */
  'open-host': { host: Host }
  /** Info window: selection changed in the browser. */
  'window.params': WindowParams
}

type Fn = (...args: any[]) => Promise<unknown>
export interface RpcClient<M, E> {
  call<K extends keyof M>(method: K, ...args: M[K] extends Fn ? Parameters<M[K]> : never): M[K] extends Fn ? ReturnType<M[K]> : never
  on<K extends keyof E>(event: K, listener: (payload: E[K]) => void): () => void
}
/** Exposed on `window.duck` by the preload script. Rejections carry a `SerializedError` revived as `BackendError`. */
export interface DuckBridge {
  engine: RpcClient<EngineMethods, EngineEvents>
  shell: RpcClient<ShellMethods, ShellEvents>
  /** Absolute path of a file dropped on the window. */
  pathForFile(file: File): string
}
declare global { interface Window { duck: DuckBridge } }
