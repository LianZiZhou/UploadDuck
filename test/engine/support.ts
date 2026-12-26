import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { vi } from 'vitest'
import type {
  BookmarkImporter, Credentials, CredentialStore, DiscoveryService, Host, PathRef, PlatformServices, ProfileRegistry, ProtocolDescriptor, ProtocolModule, Session, SessionContext, SessionFeatures,
} from '../../src/core/contracts/index.ts'
import { createBookmarks, createHistory } from '../../src/core/bookmarks/index.ts'
import type { AppRegistry } from '../../src/core/editor/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { createAppPaths, createPreferences } from '../../src/core/preferences/index.ts'
import { createEngine } from '../../src/engine/engine.ts'
import type { ClientKind } from '../../src/engine/messages.ts'
import type { EngineEvents, EngineMethods, PromptRequest, RpcClient } from '../../src/shared/api.ts'
import { createRpcClient } from '../../src/shared/rpc.ts'
import type { PortLike } from '../../src/shared/rpc.ts'
import { memoryDescriptor, MemoryServer, MemorySession } from '../support/memory.ts'

/** A memory server with the peculiarities of real protocols. */
export class TestServer extends MemoryServer {
  /** Required for the login when set. */
  password: string | undefined
  logins: Credentials[] = []
  concurrent = true
  encrypted: boolean | undefined
  /** Changes what sessions offer. */
  adapt: (features: SessionFeatures, session: Session) => SessionFeatures = f => f
  descriptor: ProtocolDescriptor = memoryDescriptor
  /** Sessions that were created, newest last. */
  created: TestSession[] = []
  hosts: Host[] = []
  paths(prefix = '/'): string[] { return [...this.nodes.keys()].filter(p => p !== '/' && p.startsWith(prefix)).sort() }
}

export class TestSession extends MemorySession {
  readonly #server: TestServer
  constructor(server: TestServer, host: Host, descriptor: ProtocolDescriptor, context: SessionContext) { super(server, host, descriptor, context); this.#server = server; server.created.push(this); server.hosts.push(host) }
  protected override async open(): Promise<void> {
    this.context.transcript('request', `HELLO ${this.host.hostname}`)
    if (this.#server.password !== undefined) {
      await this.authenticate({ title: 'Login', fields: { username: { label: 'Username' }, password: { label: 'Password', secret: true }, save: true } }, c => c.password !== undefined, async c => {
        this.#server.logins.push({ ...c })
        if (c.password !== this.#server.password) throw new BackendError('login-failure', 'Wrong password')
      })
    } else await this.context.login.succeeded(this.host, this.descriptor, {})
    await super.open()
  }
  override get concurrent(): boolean { return this.#server.concurrent }
  get encrypted(): boolean | undefined { return this.#server.encrypted }
  override get features(): SessionFeatures { return this.#server.adapt(super.features, this) }
  /** The server closes the connection. */
  drop(): void { this.markDisconnected() }
}

export class FakeCredentials implements CredentialStore {
  passwords = new Map<string, Credentials>()
  secrets = new Map<string, string>()
  #key(h: Host): string { return `${h.hostname} ${h.username ?? ''}` }
  async load(h: Host): Promise<Credentials> { return { ...this.passwords.get(this.#key(h)) } }
  async save(h: Host, _d: ProtocolDescriptor, { save: _, ...c }: Credentials): Promise<void> { this.passwords.set(this.#key(h), c) }
  async delete(h: Host): Promise<void> { this.passwords.delete(this.#key(h)) }
  async loadTokens(): Promise<undefined> { return undefined }
  async saveTokens(): Promise<void> {}
  async getSecret(service: string, account: string): Promise<string | undefined> { return this.secrets.get(`${service} ${account}`) }
  async setSecret(service: string, account: string, secret: string | undefined): Promise<void> { if (secret === undefined) this.secrets.delete(`${service} ${account}`); else this.secrets.set(`${service} ${account}`, secret) }
}

/** Two connected ports that can be closed. */
function closablePair(): [PortLike, PortLike, () => void] {
  const make = () => ({ message: [] as ((m: unknown) => void)[], close: [] as (() => void)[] })
  const a = make(), b = make()
  let open = true
  const port = (self: typeof a, peer: typeof a): PortLike => ({
    post(m) { if (!open) return; const copy = structuredClone(m); queueMicrotask(() => { for (const l of peer.message) l(copy) }) },
    onMessage(l) { self.message.push(l) },
    onClose(l) { self.close.push(l) },
  })
  return [port(a, b), port(b, a), () => { if (!open) return; open = false; for (const l of [...a.close, ...b.close]) l() }]
}

export interface Window {
  id: string
  client: RpcClient<EngineMethods, EngineEvents>
  call: RpcClient<EngineMethods, EngineEvents>['call']
  events: { [K in keyof EngineEvents]: { event: K; payload: EngineEvents[K] } }[keyof EngineEvents][]
  of<K extends keyof EngineEvents>(event: K): EngineEvents[K][]
  prompts: PromptRequest[]
  /** Answers the next questions in this order. */
  answer(...answers: ((prompt: PromptRequest) => unknown)[]): void
  close(): void
}
const EVENTS: (keyof EngineEvents)[] = ['browser.state', 'browser.closed', 'browser.message', 'browser.error', 'browser.reload', 'list.chunk', 'search.chunk', 'command.output', 'log', 'bookmarks.changed', 'protocols.changed', 'transfer.changed', 'transfer.removed', 'prefs.changed', 'activity.changed', 'activity.removed', 'prompt', 'prompt.closed']

export interface HarnessOptions { prefs?: Record<string, string>; importers?: BookmarkImporter[]; apps?: AppRegistry; support?: string; trash?: PlatformServices['trash'] }
const root = resolve('.tmp/engine/run')

/** An engine with real preferences, bookmarks, session factory and transfer queue, and servers in memory addressed by host name. */
export async function startEngine(options: HarnessOptions = {}) {
  mkdirSync(root, { recursive: true })
  const support = options.support ?? mkdtempSync(join(root, 'e-'))
  const paths = createAppPaths({
    support, bookmarks: join(support, 'Bookmarks'), history: join(support, 'History'), profiles: join(support, 'Profiles'), sessions: join(support, 'Sessions'),
    transfers: join(support, 'Transfers'), logs: join(support, 'Logs'), temp: join(support, 'Temp'), downloads: join(support, 'Downloads'),
  })
  mkdirSync(paths.downloads, { recursive: true })
  const servers = new Map<string, TestServer>()
  const preferences = createPreferences(paths, { env: {} })
  for (const [k, v] of Object.entries({ 'connection.retry.delay': '0', 'ssh.knownhosts': join(support, 'known_hosts'), ...options.prefs })) await preferences.set(k, v)
  const server = (name = 'one'): TestServer => { let s = servers.get(name); if (!s) servers.set(name, s = new TestServer()); return s }
  const module: ProtocolModule = { descriptors: [memoryDescriptor], resumeUpload: true, createSession: (h, d, c) => new TestSession(server(h.hostname), h, d, c) }
  const installed: string[] = []
  const descriptorFor = (): ProtocolDescriptor => [...servers.values()].find(s => s.descriptor !== memoryDescriptor)?.descriptor ?? memoryDescriptor
  const profiles: ProfileRegistry = {
    load: async () => {}, descriptors: () => [descriptorFor()], find: p => p === 'memory' || p === descriptorFor().id ? descriptorFor() : undefined, forScheme: s => s === 'memory' ? [descriptorFor()] : [],
    entries: async () => [], setEnabled: async () => {}, module: async () => module, onChange: () => () => {},
    install: async path => { if (path.includes('broken')) throw new BackendError('interoperability'); installed.push(path); return memoryDescriptor },
  }
  const credentials = new FakeCredentials()
  const bookmarks = createBookmarks(paths), history = createHistory(paths)
  await bookmarks.load(); await history.load()
  const notifications: { title: string; body: string }[] = []
  const progress: [number | undefined, number][] = []
  const external: string[] = []
  const platform: PlatformServices = {
    openExternal: async url => { external.push(url) }, notify: (title, body) => { notifications.push({ title, body }) },
    resolveSystemProxy: async () => 'DIRECT', setProgress: (f, n) => { progress.push([f, n]) },
    ...(options.trash && { trash: options.trash }),
  }
  let discovered: Host[] = []
  let discoveryListener: ((h?: Host) => void) | undefined
  const discovery: DiscoveryService & { found(h: Host): void } = {
    start() {}, stop() {}, list: () => discovered, onChange(l) { discoveryListener = l; return () => {} }, found(h) { discovered = [...discovered, h]; discoveryListener?.(h) },
  }
  const opened: { app: string; file: string }[] = []
  const apps = options.apps ?? { find: async () => [{ id: 'notepad', name: 'Notepad', path: '/bin/notepad' }], open: async (app, file) => { opened.push({ app: app.id, file }) } }
  const lines: string[] = []
  const write = (level: string) => (message: string, data?: Record<string, unknown>) => { lines.push(`${level} ${message} ${JSON.stringify(data ?? {})}`) }
  const log = { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
  const engine = await createEngine({ paths, preferences, credentials, bookmarks, history, profiles, importers: options.importers ?? [], discovery, platform, log, apps, windowGrace: 100 })

  const windows: Window[] = []
  function window(id = randomUUID().slice(0, 8), kind: ClientKind = 'browser'): Window {
    const [local, remote, close] = closablePair()
    engine.connectWindow(remote, id, kind)
    const client = createRpcClient<EngineMethods, EngineEvents>(local)
    const events: Window['events'] = []
    const answers: ((p: PromptRequest) => unknown)[] = []
    const prompts: PromptRequest[] = []
    for (const event of EVENTS) client.on(event, payload => { events.push({ event, payload } as Window['events'][number]) })
    const respond = () => {
      for (const p of prompts) {
        const next = !answered.has(p.id) && answers.shift()
        if (next) { answered.add(p.id); void client.call('prompt.respond', p.id, next(p) as never) }
      }
    }
    const answered = new Set<string>()
    client.on('prompt', p => { prompts.push(p); respond() })
    const w: Window = {
      id, client, call: client.call, events, prompts, close,
      of: event => events.filter(e => e.event === event).map(e => e.payload) as never,
      answer(...a) { answers.push(...a); respond() },
    }
    windows.push(w)
    return w
  }
  /** A browser window with a connection. */
  async function connect(host: Partial<Host> = {}, id?: string, credentials?: Credentials): Promise<Window> {
    const w = window(id)
    await w.call('browser.connect', w.id, testHost(host), ...(credentials ? [credentials] as const : []))
    return w
  }
  return {
    engine, paths, support, preferences, credentials, bookmarks, history, notifications, progress, external, opened, installed, lines, discovery, server, window, connect,
    /** Stops the engine and keeps its files for the next one. */
    stop: () => engine.shutdown(),
    async dispose() { await engine.shutdown(); await rm(support, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) },
  }
}
export type Harness = Awaited<ReturnType<typeof startEngine>>

export function testHost(host: Partial<Host> = {}): Host {
  return { uuid: randomUUID(), protocol: 'memory', hostname: 'one', port: 1, username: 'alice', ...host }
}
export const file = (path: string, extra: Partial<PathRef> = {}): PathRef => ({ path, type: 'file', ...extra })
export const folder = (path: string): PathRef => ({ path, type: 'directory' })
export const until = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 5000, interval: 10 })
