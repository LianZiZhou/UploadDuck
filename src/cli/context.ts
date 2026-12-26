import { randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { addAbortSignal } from 'node:stream'
import type { AppPaths, Credentials, CredentialStore, CustomVersioning, Host, Logger, PreferenceStore, ProfileRegistry, ProtocolDescriptor, SyncAction, TranscriptListener } from '../core/contracts/index.ts'
import { createBookmarks } from '../core/bookmarks/index.ts'
import type { Prompts } from '../core/auth/prompts.ts'
import { createCredentialStore } from '../core/credentials/index.ts'
import type { SecretBackend } from '../core/credentials/index.ts'
import { createFileLogger, createLogger, parseLogLevel, redactText } from '../core/logging/index.ts'
import type { LogLevel } from '../core/logging/index.ts'
import { createAppPaths, createPreferences } from '../core/preferences/index.ts'
import { createProfileRegistry, parseProfile } from '../core/profiles/index.ts'
import { createSessionFactory } from '../core/session/factory.ts'
import type { SessionServices } from '../core/session/factory.ts'
import { toBackendError } from '../core/errors.ts'
import { createCustomVersioning } from '../core/versioning/index.ts'
import { Storing, within } from '../engine/storing.ts'
import { UsageError } from './arguments.ts'
import type { Options } from './arguments.ts'
import { createPlatform } from './platform.ts'
import { createPrompts } from './prompts.ts'
import { createServer } from './server.ts'
import type { Server } from './server.ts'
import { parseTarget } from './targets.ts'
import type { Target } from './targets.ts'
import type { Terminal } from './terminal.ts'

/** The services of one run. Preferences, bookmarks, profiles, known hosts and saved passwords are those of the desktop application. */
export interface Context {
  options: Options
  env: Record<string, string | undefined>
  signal: AbortSignal
  terminal: Terminal
  prompts: Prompts
  paths: AppPaths
  preferences: PreferenceStore
  profiles: ProfileRegistry
  credentials: CredentialStore
  sessions: SessionServices
  versioning: CustomVersioning
  log: Logger
  /** Opens the servers of all URLs. URLs for the same server and user share one. */
  open(urls: string[]): Promise<Opened[]>
  close(): Promise<void>
}
export interface Opened { url: string; target: Target; server: Server }

/** What the process offers. */
export interface Environment {
  env: Record<string, string | undefined>
  signal: AbortSignal
  terminal: Terminal
  /** Replaces the credential store of the operating system. */
  secrets?: SecretBackend
}

/** Options of the command line in the form of preferences. */
function overrides(options: Options): Record<string, string> {
  return {
    ...(options.retry !== undefined && { 'connection.retry': String(options.retry) }),
    ...(options.parallel && { 'queue.connections.limit': String(options.parallel) }),
    ...(options.nokeychain && { 'connection.login.keychain': 'false' }),
  }
}

export async function createContext(options: Options, { env, signal, terminal, secrets }: Environment): Promise<Context> {
  const paths = createAppPaths({ env })
  const changed = overrides(options)
  // The environment is the strongest source of preferences.
  const preferences = createPreferences(paths, { env: { ...env, ...Object.fromEntries(Object.entries(changed).map(([key, value]) => ['UPLOADDUCK_' + key.toUpperCase().replaceAll('.', '_'), value])) } })
  const file = createFileLogger({ directory: paths.logs, name: 'uduck', level: parseLogLevel(preferences.get('logging.level')) })
  const wanted = options.debug ? 'debug' : env.logging ?? (options.verbose ? 'warn' : undefined)
  const shown = wanted === undefined ? undefined : createLogger({ level: parseLogLevel(wanted), write: line => terminal.message(line) })
  const both = (level: LogLevel): Logger[LogLevel] => (message, data) => { file[level](message, data); shown?.[level](message, data) }
  const log: Logger = { debug: both('debug'), info: both('info'), warn: both('warn'), error: both('error') }
  const collection = createBookmarks(paths, { log })
  await collection.load()
  // Watching the folder for changes makes no sense for a single run.
  collection.close()
  const profiles = createProfileRegistry({ paths, preferences, bookmarks: collection, log, ...(options.profile !== undefined && { files: [options.profile] }) })
  await profiles.load()
  const platform = createPlatform({ interactive: terminal.interactive, env })
  const storing = new Storing(log)
  const credentials = storing.watch(createCredentialStore({ paths, preferences, platform, log, ...(secrets && { backend: secrets }) }), ['save', 'delete', 'saveTokens', 'setSecret'])
  const prompts = createPrompts({
    terminal, assumeYes: options.assumeyes, onRedirect: url => sessions.handleCallback(url),
    syncDefault: () => defaultDirection(preferences),
  })
  const sessions: SessionServices = createSessionFactory({ registry: profiles, preferences, credentials, prompts, platform, paths, log, environment: env, store: work => storing.run(work) })
  const servers: Server[] = []
  const transcript: TranscriptListener = options.verbose ? (kind, line) => terminal.message(`${{ request: '>', response: '<', info: '*' }[kind]} ${redactText(line)}`) : () => undefined

  const context: Context = {
    options, env, signal, terminal, prompts, paths, preferences, profiles, credentials, sessions, log,
    versioning: createCustomVersioning(session => preferences.forHost(session.host, session.descriptor)),

    async open(urls) {
      const profile = options.profile === undefined ? undefined : await descriptorOf(profiles, options.profile)
      const targets = urls.map(url => parseTarget(url, { profiles, preferences, bookmarks: collection.list(), ...(profile && { descriptor: profile }), ...(options.username !== undefined && { username: options.username }) }))
      if (!options.quiet && (options.password !== undefined || targets.some(t => t.password))) terminal.message('Warning: other users of this computer can see a password on the command line. UDUCK_PASSWORD and --password-stdin are safer.')
      // A password is never sent to another server than the one it is for: the one that --username applies to, else the first. The local disk is none.
      const second = env.UDUCK_TARGET_PASSWORD, remote = targets.map(t => t.descriptor.category !== 'local')
      const nameless = options.username === undefined ? -1 : targets.findIndex((t, i) => remote[i] && !t.named)
      const owner = second !== undefined ? 0 : nameless >= 0 ? nameless : Math.max(0, remote.indexOf(true))
      const password = options.password ?? (options.passwordStdin ? await readPassword(terminal, signal) : undefined) ?? env.UDUCK_PASSWORD
      const opened: Opened[] = []
      for (const [i, target] of targets.entries()) {
        const { host, descriptor } = target
        const same = opened.find(o => serverOf(o.target.host) === serverOf(host))
        if (same) { opened.push({ url: urls[i]!, target, server: same.server }); continue }
        // Everything that is kept per server is found by this identifier.
        if (opened.some(o => o.target.host.uuid === host.uuid)) host.uuid = randomUUID()
        if (options.region !== undefined) host.region = options.region
        if (options.identity !== undefined) applyIdentity(host, descriptor, options.identity, targets.length === 1)
        if (Object.keys(changed).length) host.custom = { ...host.custom, ...changed }
        const secret = target.password ?? (i === owner ? password : i === 1 ? second : undefined)
        const passphrase = env.UDUCK_PASSPHRASE
        const initial: Credentials | undefined = secret === undefined && passphrase === undefined ? undefined : {
          ...(host.username !== undefined && { username: host.username }), ...(secret !== undefined && { password: secret }),
          ...(passphrase !== undefined && { identityPassphrase: passphrase, clientCertificatePassphrase: passphrase }),
        }
        const server = createServer(context, { target, credentials: initial, transcript, only: urls.length === 1 })
        servers.push(server)
        opened.push({ url: urls[i]!, target, server })
      }
      return opened
    },

    async close() {
      await Promise.all(servers.map(s => s.close()))
      // After Ctrl+C, a host key or password that the user has just accepted may still be on its way to the disk.
      const saved = await storing.finish(3000) && await within(1000, preferences.flush().catch((e: unknown) => log.error('The preferences could not be saved', { reason: toBackendError(e).message })))
      if (!saved) terminal.message('Not everything could be saved: a server or password that was just accepted may be asked for again.')
      await file.close()
    },
  }
  return context
}

export function defaultDirection(preferences: PreferenceStore): Exclude<SyncAction, 'cancel'> {
  const action = preferences.getString('queue.sync.action.default', 'upload')
  return action === 'download' || action === 'mirror' ? action : 'upload'
}

const serverOf = (h: Host) => JSON.stringify([h.protocol, h.vendor, h.hostname.toLowerCase(), h.port, h.anonymous ? 'anonymous' : h.username])

async function descriptorOf(profiles: ProfileRegistry, path: string): Promise<ProtocolDescriptor> {
  const { protocol, vendor } = parseProfile(await readFile(path))
  return profiles.find(protocol, vendor)!
}

function applyIdentity(host: Host, descriptor: ProtocolDescriptor, path: string, only: boolean): void {
  if (descriptor.identityConfigurable) {
    // The login would silently go on without it.
    accessSync(path.replace(/^~(?=$|[\\/])/, homedir()), constants.R_OK)
    host.identityFile = path
  } else if (descriptor.certificateConfigurable) host.clientCertificate = path
  // The other server of a copy may be the one it is meant for.
  else if (only) throw new UsageError(`${descriptor.name} does not use private keys: --identity has no meaning`)
}

/** The first line; whoever writes it may keep the pipe open. */
async function readPassword(terminal: Terminal, signal: AbortSignal): Promise<string> {
  if (terminal.interactive) return await terminal.ask('Password: ', { secret: true }) ?? ''
  let text = ''
  for await (const chunk of addAbortSignal(signal, process.stdin.setEncoding('utf8'))) {
    text += chunk
    if (text.includes('\n')) break
  }
  // Windows PowerShell may put a byte order mark in front.
  return text.replace(/^\ufeff|\r?\n[\s\S]*$/g, '')
}
