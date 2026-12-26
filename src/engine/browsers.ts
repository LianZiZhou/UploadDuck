import type { OpenEdit } from '../core/editor/index.ts'
import type { Credentials, Host, ListOptions, PathRef, RemoteItem } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import type { SerializedError } from '../core/errors.ts'
import { resolvePath } from '../core/host/index.ts'
import { basename, dirname, isDescendant, isFolder, isRoot, refOf } from '../core/util/paths.ts'
import type { BrowserId, BrowserState, Capabilities } from '../shared/api.ts'
import { capabilitiesOf } from './capabilities.ts'
import { Connection } from './connection.ts'
import { sameServer } from './context.ts'
import type { EngineContext } from './context.ts'
import { findItem, listFolder } from './tree.ts'
import type { Remote } from './tree.ts'
import type { Workspace } from './workspace.ts'

/** Listings that take longer than this are shown while they arrive, in portions of this duration. */
const CHUNK_MS = 150

/** A modification that other views of the server have to learn about. */
export interface Change {
  /** Folders whose listing has changed. */
  folders: string[]
  /** Folders that were moved, deleted or replaced with everything below. */
  trees?: string[]
  /** New items to highlight. */
  select?: string[]
  /** Folders that are gone, and with them the vaults in them. */
  removed?: string[]
  moved?: { from: string; to: string }[]
}

/** A browser window with its connection. */
export class Browser {
  readonly id: BrowserId
  readonly connection: Connection
  home: PathRef = { path: '/', type: 'directory' }
  workdir: PathRef = { path: '/', type: 'directory' }
  capabilities: Capabilities | undefined
  readonly #context: EngineContext
  readonly #listings = new Map<string, Promise<RemoteItem[]>>()
  readonly #refused: (browser: Browser, error: SerializedError) => void

  constructor(context: EngineContext, id: BrowserId, connection: Connection, refused: (browser: Browser, error: SerializedError) => void) {
    this.id = id; this.connection = connection; this.#context = context; this.#refused = refused
  }

  /** Runs a background task on this connection. */
  task<T>(title: string, fn: (remote: Remote) => Promise<T>): Promise<T> {
    return this.#context.activities.run(this.id, title, task => fn(this.connection.remote(task))).catch((e: unknown) => {
      if (this.capabilities && this.connection.isRefused(e)) this.#refused(this, toBackendError(e).toJSON())
      throw e
    })
  }

  get prompts() { return this.connection.prompts }

  state(): BrowserState {
    const { host, descriptor } = this.connection
    if (!this.capabilities) throw new BackendError('connection-lost', 'Not connected')
    const vault = this.connection.vaults.service.find(this.workdir.path)?.directory.path
    return { id: this.id, host, descriptor, home: this.home, workdir: this.workdir, capabilities: this.capabilities, secure: this.connection.secure, ...(vault !== undefined && { vault }) }
  }

  /** Logs in and finds the first folder. Returns a problem with the configured path, and the file it points to. */
  async open(remote: Remote): Promise<{ problem?: BackendError; select?: string }> {
    const { connection } = this
    const login = await remote.use(async s => ({ home: await s.features.home({ signal: remote.signal }), capabilities: capabilitiesOf(s, connection.options), concurrent: s.concurrent }))
    connection.concurrent = login.concurrent
    this.home = this.workdir = login.home
    connection.vaults.passed(dirname(login.home.path))
    const { workdir, defaultPath } = connection.host
    let result: { problem?: BackendError; select?: string } = {}
    for (const path of new Set([workdir, defaultPath].filter(p => p !== undefined && p !== ''))) {
      const target = resolvePath(this.home.path, path)
      if (target === this.home.path || isRoot(target)) { this.workdir = target === this.home.path ? this.home : { path: '/', type: 'directory' }; result = {}; break }
      const guess: PathRef = { path: target, type: connection.descriptor.volumesAtRoot && dirname(target) === '/' ? 'volume' : 'directory' }
      try {
        await this.enter(remote, target)
        const item = await findItem(remote, guess)
        if (!item) { result = { problem: new BackendError('not-found', `The folder ${target} does not exist`, { path: target }) }; continue }
        const folder = isFolder(item) || item.linkTargetType === 'directory'
        this.workdir = folder ? { ...refOf(item), type: item.type === 'volume' ? 'volume' : 'directory' } : { path: dirname(target), type: 'directory' }
        result = folder ? {} : { select: target }
      } catch (e) {
        // Access may be limited to the folder's contents.
        if (!['access-denied', 'unsupported', 'interoperability'].includes(toBackendError(e).code)) throw e
        this.workdir = guess
        result = {}
      }
      break
    }
    this.capabilities = login.capabilities
    return result
  }

  /** Opens the vault that a path leads into which was not reached through listings: it was typed, or is from a bookmark. */
  async enter(remote: Remote, path: string): Promise<void> {
    const { vaults } = this.connection
    for (const vault of await vaults.approach(remote, [path])) if (!vaults.isDeclined(vault.path)) await vaults.unlock(remote, vault, this.prompts)
  }

  async list(directory: PathRef, options: { refresh?: boolean; versions?: boolean } = {}): Promise<RemoteItem[]> {
    const { cache, vaults } = this.connection
    const versions = options.versions === true
    const cached = options.refresh ? undefined : cache.get(directory, versions)
    // While a vault is being opened, what is known are still its encrypted files.
    if (cached && vaults.matches(cached)) return vaults.mark(cached)
    // The generation keeps a request made after a change from joining a listing that began before it.
    const key = `${cache.generation} ${cache.key(directory, versions)}`
    let running = this.#listings.get(key)
    if (!running) {
      let unreadable = 0
      const onUnreadable = (entry: { path: string; reason: string }) => { unreadable++; this.#context.log.warn('An entry of a folder cannot be read', entry) }
      running = this.task(`Listing directory ${basename(directory.path)}`, remote => { unreadable = 0; return this.#read(remote, directory, versions, onUnreadable) }).finally(() => this.#listings.delete(key))
      void running.then(() => {
        if (unreadable) this.#context.hub.emitTo(this.id, 'browser.message', { browser: this.id, message: unreadable === 1 ? '1 item could not be read' : `${unreadable} items could not be read`, busy: false })
      }, () => undefined)
      this.#listings.set(key, running)
    }
    return vaults.mark(await running)
  }

  async #read(remote: Remote, directory: PathRef, versions: boolean, onUnreadable: NonNullable<ListOptions['onUnreadable']>): Promise<RemoteItem[]> {
    const { cache, vaults } = this.connection
    // Whoever opens an encrypted folder wants to see that one, and not the folder of the same name in the open vault.
    if (directory.vault?.unlocked !== false) await this.enter(remote, directory.path)
    const generation = cache.generation, open = vaults.service.find(directory.path)?.directory.path
    let pending: RemoteItem[] = []
    const flush = () => {
      if (pending.length) this.#context.hub.emitTo(this.id, 'list.chunk', { browser: this.id, directory: directory.path, items: vaults.mark(pending) })
      pending = []
    }
    let first = true
    let locked = false
    const timer = setInterval(flush, CHUNK_MS)
    try {
      const items = await listFolder(remote, directory, {
        versions, onUnreadable,
        onChunk: chunk => {
          // Encrypted names of a vault that is about to be unlocked would only flash by.
          if (first) { first = false; locked = vaults.detected(directory, chunk) }
          if (!locked) for (const item of chunk) pending.push(item)
        },
      })
      // Opened or locked by another request in the meantime: these are the names of the other view.
      if (vaults.service.find(directory.path)?.directory.path !== open) return await this.#read(remote, directory, versions, onUnreadable)
      if (vaults.detected(directory, items)) {
        clearInterval(timer)
        let opened = false
        try { opened = await vaults.unlock(remote, directory, this.prompts) } catch (e) {
          // After an outage the listing is repeated as a whole. Nobody has asked for encrypted names.
          if (remote.signal.aborted || toBackendError(e).retriable) throw e
          this.#context.hub.emitTo(this.id, 'browser.error', { browser: this.id, error: toBackendError(e).toJSON() })
        }
        if (opened) {
          cache.invalidate(directory.path)
          if (this.capabilities) this.#context.hub.emitTo(this.id, 'browser.state', this.state())
          this.#context.hub.emitTo(this.id, 'browser.reload', { browser: this.id, directories: [dirname(directory.path)] })
          // Outside of the `try`: when this fails, the encrypted names must not be shown, because actions on them would reach the
          // decrypted files of the same name.
          return await this.#read(remote, directory, versions, onUnreadable)
        }
      }
      vaults.passed(directory.path)
      cache.set(directory, versions, vaults.mark(items), generation)
      return items
    } finally { clearInterval(timer) }
  }
}

/** The browser windows and all connections, including those that only transfers or editors still use. */
export class Browsers {
  readonly #context: EngineContext
  readonly #workspace: Workspace
  readonly #open = new Map<BrowserId, Browser>()
  readonly #connections = new Set<Connection>()
  /** The last request to connect or disconnect a window counts. */
  readonly #requests = new Map<BrowserId, object>()
  /** Set by the transfers, which are created later. */
  vaultHeld: (connection: Connection, vault: string) => boolean = () => false
  /** Stops the transfers that work in a vault. */
  vaultClosing: (connection: Connection, vault: string) => Promise<void> = async () => undefined

  constructor(context: EngineContext, workspace: Workspace) { this.#context = context; this.#workspace = workspace }

  get(id: BrowserId): Browser {
    const browser = this.#open.get(id)
    if (!browser?.capabilities) throw new BackendError('connection-lost', 'Not connected to a server')
    return browser
  }
  find(id: BrowserId): Browser | undefined { const b = this.#open.get(id); return b?.capabilities ? b : undefined }

  async connect(id: BrowserId, host: Host, credentials?: Credentials): Promise<BrowserState> {
    const { profiles, hub, platform, activities } = this.#context
    const request = {}
    this.#requests.set(id, request)
    await this.#close(id)
    // The window may have gone while its last connection was being closed.
    if (this.#requests.get(id) !== request) throw new BackendError('canceled')
    const descriptor = profiles.find(host.protocol, host.vendor)
    if (!descriptor) throw new BackendError('unsupported', `The protocol ${host.protocol} is not available`)
    const connection = this.#connection(host, descriptor, id, credentials)
    const browser = new Browser(this.#context, id, connection, (b, error) => { if (this.#open.get(id) === b) void this.disconnect(id, error) })
    connection.retain(browser)
    this.#open.set(id, browser)
    this.#workspace.set(id, host)
    const label = host.nickname || host.hostname || descriptor.name
    try {
      const { problem, select } = await browser.task(`Opening ${descriptor.name} connection to ${host.hostname || descriptor.name}`, remote => browser.open(remote))
      if (this.#open.get(id) !== browser) throw new BackendError('canceled')
      const state = browser.state()
      this.setWorkdir(browser, browser.workdir)
      hub.emitTo(id, 'browser.state', state)
      if (problem) hub.emitTo(id, 'browser.error', { browser: id, error: problem.toJSON() })
      if (select) hub.emitTo(id, 'browser.reload', { browser: id, directories: [dirname(select)], select: [select] })
      platform.notify('Connection opened', label)
      await this.#remember(connection.host).catch((e: unknown) => this.#context.log.warn('Cannot update the history', { reason: toBackendError(e).message }))
      return state
    } catch (e) {
      const err = toBackendError(e)
      if (this.#open.get(id) === browser) {
        this.#open.delete(id)
        this.#workspace.delete(id)
        activities.cancelAll(id)
      }
      await this.release(connection, browser)
      if (err.code !== 'canceled' && err.code !== 'login-canceled') platform.notify('Connection failed', `${label}: ${err.message}`)
      throw err
    }
  }

  /** Adds the server to the history and notes the time in its bookmark. */
  async #remember(host: Host): Promise<void> {
    const { workdir: _, ...entry } = host
    const lastAccessed = Date.now()
    await this.#context.history.save({ ...entry, lastAccessed })
    await this.#context.bookmarks.update(host.uuid, bookmark => ({ ...bookmark, lastAccessed, ...(host.custom && { custom: { ...bookmark.custom, ...host.custom } }) }))
  }

  /** Closes the window's connection; editors and transfers may go on using it. */
  disconnect(id: BrowserId, error?: SerializedError): Promise<void> {
    this.#requests.delete(id)
    return this.#close(id, error)
  }
  async #close(id: BrowserId, error?: SerializedError): Promise<void> {
    const browser = this.#open.get(id)
    if (!browser) return
    const { activities, hub } = this.#context
    this.#open.delete(id)
    this.#workspace.delete(id)
    activities.cancelAll(id)
    if (browser.capabilities) hub.emitTo(id, 'browser.closed', { browser: id, ...(error && { error }) })
    await this.release(browser.connection, browser)
  }

  setWorkdir(browser: Browser, directory: PathRef): void {
    const { vault } = browser.state()
    browser.workdir = refOf(directory)
    if (browser.state().vault !== vault) this.publish(browser)
    this.#workspace.set(browser.id, { ...browser.connection.host, workdir: directory.path })
  }

  async setEncoding(browser: Browser, encoding: string): Promise<void> {
    this.#context.activities.cancelAll(browser.id)
    await browser.connection.reconnect({ ...browser.connection.host, encoding })
    this.publish(browser)
    this.#context.hub.emitTo(browser.id, 'browser.reload', { browser: browser.id, directories: [browser.workdir.path] })
  }

  publish(browser: Browser): void { this.#context.hub.emitTo(browser.id, 'browser.state', browser.state()) }

  /** Lets every window that shows the server know about a modification. */
  changed(host: Host, change: Change): void {
    const directories = [...new Set(change.folders)]
    for (const connection of this.#connections) {
      if (!sameServer(connection.host, host)) continue
      for (const path of change.trees ?? []) connection.cache.invalidate(path)
      for (const path of directories) connection.cache.invalidateFolder(path)
      // Every connection has its own keys. With those of a vault that is gone, files would be lost.
      for (const path of change.removed ?? []) connection.vaults.forget(path)
      for (const { from, to } of change.moved ?? []) void connection.vaults.moved(from, to)
    }
    for (const browser of this.#open.values()) {
      if (!browser.capabilities || !sameServer(browser.connection.host, host)) continue
      this.#context.hub.emitTo(browser.id, 'browser.reload', { browser: browser.id, directories, ...(change.select?.length && { select: change.select }) })
    }
  }

  /** Content below `path` was exchanged as a whole, because its vault was locked, unlocked or created. */
  vaultChanged(browser: Browser, path: string): void {
    this.changed(browser.connection.host, { folders: [dirname(path), path], trees: [path] })
    const { path: workdir } = browser.workdir
    if (workdir !== path && !isDescendant(workdir, path)) return
    // The folder is another one now, or none.
    if (workdir !== path) this.setWorkdir(browser, { path, type: 'directory' })
    this.publish(browser)
  }

  /** Open connections to the server, those of browser windows first. */
  to(host: Host): Connection[] {
    return [...new Set([...this.all().map(b => b.connection), ...this.#connections])].filter(c => c.inUse && sameServer(c.host, host))
  }
  /** Connection for transfers: an existing one, preferably one that `suits`, or one of their own. */
  shared(host: Host, suits: (connection: Connection) => boolean): Connection {
    const open = this.to(host), existing = open.find(suits) ?? open[0]
    if (existing) return existing
    const descriptor = this.#context.profiles.find(host.protocol, host.vendor)
    if (!descriptor) throw new BackendError('unsupported', `The protocol ${host.protocol} is not available`)
    return this.#connection(host, descriptor, undefined)
  }
  async release(connection: Connection, holder: unknown): Promise<void> {
    await connection.release(holder)
    if (!connection.inUse) this.#connections.delete(connection)
  }
  /** Keeps the connection until the file is not edited anymore: it may be saved long after the window is gone. */
  track(connection: Connection, edit: OpenEdit): void {
    connection.edits.add(edit)
    void edit.closed.then(() => { connection.edits.delete(edit); return this.release(connection, edit) })
  }

  #connection(host: Host, descriptor: Browser['connection']['descriptor'], id: BrowserId | undefined, credentials?: Credentials): Connection {
    const { hub } = this.#context
    const connection = new Connection(this.#context, {
      host, descriptor, ...(id !== undefined && { browser: id }), ...(credentials && { credentials }), vaultHeld: (c, vault) => this.vaultHeld(c, vault),
      onSecured: h => { this.#secured(h).catch((e: unknown) => this.#context.log.warn('Cannot update the bookmark', { reason: toBackendError(e).message })) },
      transcript: (kind, line) => { if (id === undefined) hub.emit('log', { kind, line }); else hub.emitTo(id, 'log', { browser: id, kind, line }) },
    })
    this.#connections.add(connection)
    return connection
  }

  /** Takes over what the login has found out: the user name, and files with keys or certificates that were chosen in a prompt. */
  async loggedIn(host: Host, login: Pick<Credentials, 'username' | 'identityFile' | 'clientCertificate'>): Promise<void> {
    const { username, identityFile, clientCertificate } = login
    const user = username && !host.anonymous && !host.username ? { username } : {}
    const files = { ...(identityFile && { identityFile }), ...(clientCertificate && { clientCertificate }) }
    for (const connection of this.#connections) {
      // In place: sessions share the object and add further findings to it.
      if (connection.host.uuid === host.uuid) Object.assign(connection.host, !connection.host.username && user, files)
    }
    await this.#context.bookmarks.update(host.uuid, b => ({ ...b, ...(!b.username && user), ...files, ...(host.custom && { custom: { ...b.custom, ...host.custom } }) }))
  }

  /** The user has agreed to encrypt an FTP connection. The saved bookmark keeps that; its password moves along. */
  async #secured(host: Host): Promise<void> {
    const { bookmarks, credentials, profiles } = this.#context
    const bookmark = await bookmarks.after(b => b.get(host.uuid)), from = profiles.find('ftp'), to = profiles.find('ftps')
    if (bookmark?.protocol !== 'ftp' || bookmark.vendor !== undefined || !from || !to) return
    const { password } = await credentials.load(bookmark, from)
    const next = { ...bookmark, protocol: 'ftps' }
    if (password !== undefined) await credentials.save(next, to, { ...(bookmark.username !== undefined && { username: bookmark.username }), password, save: true })
    // The user may have chosen another protocol in the meantime.
    await bookmarks.update(host.uuid, b => b.protocol === 'ftp' ? { ...b, protocol: 'ftps' } : b)
  }

  all(): Browser[] { return [...this.#open.values()].filter(b => b.capabilities) }

  async close(): Promise<void> {
    const connections = [...this.#connections]
    this.#open.clear()
    this.#connections.clear()
    await Promise.all(connections.map(c => c.close()))
  }
}
