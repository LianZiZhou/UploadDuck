import type { Credentials, PathRef, RemoteItem, SessionPool, TranscriptListener } from '../core/contracts/index.ts'
import { createVaultService } from '../core/cryptomator/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { hostToUrl, resolvePath } from '../core/host/index.ts'
import { createSessionPool } from '../core/session/pool.ts'
import { basename, dirname, isDescendant, isFolder, joinPath, makeItem, normalizePath } from '../core/util/paths.ts'
import { readOnly } from '../engine/capabilities.ts'
import { listFolder, statItem } from '../engine/tree.ts'
import type { Remote } from '../engine/tree.ts'
import { VaultAccess } from '../engine/vaults.ts'
import { UsageError } from './arguments.ts'
import type { Context } from './context.ts'
import { hasWildcard, nameMatcher, unescapeLiterals } from './glob.ts'
import { createVaultPrompts } from './prompts.ts'
import type { Target } from './targets.ts'

/** A server and its unlocked vaults. The connection is opened when it is needed. */
export interface Server {
  readonly pool: SessionPool
  readonly remote: Remote
  /** Absolute path of a URL on this server. */
  path(target: Target): Promise<string>
  ref(path: string, type: 'file' | 'directory'): PathRef
  /** Attributes of an existing file or folder. Unlocks the vault it is in, and with `inside` the one it is. */
  find(path: string, options: { folder: boolean; inside?: boolean }): Promise<RemoteItem>
  /** Undefined when nothing exists there. */
  look(path: string): Promise<RemoteItem | undefined>
  /** Unlocks the vault that is about to receive something at `path`. */
  prepare(path: string): Promise<void>
  readonly vaults: VaultAccess
  /** Whether a listing shows that the folder is a vault, which is unlocked then. */
  detected(folder: PathRef, items: RemoteItem[]): Promise<boolean>
  /** Files and folders that match a pattern, sorted by path. Unlocks the vaults on the way, and with `inside` those that match. */
  expand(target: Target, options?: { inside?: boolean }): Promise<RemoteItem[]>
  close(): Promise<void>
}

const MARKERS = ['masterkey.cryptomator', 'vault.cryptomator', 'vault.uvf']

/** The file that is there now. Deleting it by the id of its version would destroy it instead of hiding it. */
function current({ versionId: _, ...item }: RemoteItem): RemoteItem { return item }

/** Answers that mean nothing more than: there is no such file for you. */
const ABSENT = new Set(['not-found', 'access-denied', 'invalid-filename', 'invalid-argument', 'conflict', 'unsupported', 'interoperability', 'unknown'])

/** `only`: no other server takes part, so `--vault` has to mean this one. */
export function createServer(context: Context, { target, credentials, transcript, only }: { target: Target; credentials?: Credentials | undefined; transcript: TranscriptListener; only: boolean }): Server {
  const { preferences, log, terminal, prompts, sessions, signal, options: given } = context
  const { descriptor } = target
  // One connection unless asked for more: servers limit them, and files arrive in order.
  const host = { ...target.host, transferMode: given.parallel === undefined ? 'single' as const : 'multiple' as const }
  const options = preferences.forHost(host, descriptor)
  const vaults = new VaultAccess({
    service: createVaultService({ preferences: { ...options, set: preferences.set }, log }), secrets: context.credentials, options, log, account: path => hostToUrl(host, descriptor, path),
  })
  const factory = sessions.scoped({ prompts, transcript, ...(credentials && { initial: { host, credentials } }) })
  const size = given.parallel === undefined ? 1 : Math.max(1, preferences.getNumber('queue.connections.limit', 5))
  const pool = createSessionPool({
    host, descriptor, size, preferences: options, log,
    factory: async (h, overrides) => { const session = await factory(h, overrides); return vaults.service.wrap(h.readOnly ? readOnly(session) : session) },
  })
  const status = (text: string) => { if (!given.quiet) terminal.status(text) }
  let connected = false
  const remote: Remote = {
    signal, parallel: size, temp: context.paths.temp, status,
    use: (fn, options) => {
      if (!connected) status(`Connecting to ${host.hostname}`)
      return pool.use(s => { connected = true; return fn(s) }, { signal, ...options })
    },
  }
  let home: Promise<string> | undefined
  let unlocking: Promise<void> | undefined

  const ref = (path: string, type: 'file' | 'directory'): PathRef => ({ path, type: descriptor.volumesAtRoot && path !== '/' && dirname(path) === '/' ? 'volume' : type, ...(host.region && { region: host.region }) })
  const absolute = async (path: string | undefined): Promise<string> => {
    if (path?.startsWith('/')) return resolvePath('/', path)
    return resolvePath(await (home ??= remote.use(async s => (await s.features.home({ signal })).path)), path)
  }
  const isAbsent = (e: unknown) => ABSENT.has(toBackendError(e).code)
  const optional = (item: PathRef, absent = isAbsent) => statItem(remote, item).catch((e: unknown) => { if (absent(e)) return undefined; throw e })
  /** Any other failure leaves open whether there is a vault, and its files must not be stored in the clear. */
  const isNoMarker = (e: unknown) => ['not-found', 'access-denied'].includes(toBackendError(e).code)

  /** The path tells the type only when it ends with a slash. */
  async function read(path: string, folder: boolean): Promise<RemoteItem> {
    if (path === '/') return makeItem('/', 'directory')
    if (folder || ref(path, 'file').type === 'volume') return statItem(remote, ref(path, 'directory'))
    try { return await statItem(remote, ref(path, 'file')) } catch (e) {
      if (toBackendError(e).code !== 'not-found') throw e
      return statItem(remote, ref(path, 'directory')).catch(() => { throw e })
    }
  }

  async function unlock(folder: PathRef): Promise<void> {
    // The passphrase of the environment is tried once for every vault.
    if (!await vaults.unlock(remote, folder, createVaultPrompts(prompts, terminal, context.env.UDUCK_VAULT_PASSPHRASE))) throw new BackendError('login-canceled', `The vault ${basename(folder.path)} is locked`)
  }
  /** Unlocks the vault of the command line, if `path` is in it. */
  async function unlockGiven(path: string): Promise<void> {
    if (given.vault === undefined) return
    // The fixed path of a profile is a prefix of everything.
    const prefix = descriptor.pathConfigurable ? '' : descriptor.defaultPath ?? ''
    const vault = prefix.startsWith('/') ? normalizePath(`${prefix}/${given.vault}`) : await absolute(given.vault)
    if (path === vault || isDescendant(path, vault)) await (unlocking ??= unlock(ref(vault, 'directory')))
    else if (only) throw new UsageError(`${path} is not in the vault ${vault}`)
  }
  /** The option turns the search for vaults off. */
  const searching = given.vault === undefined && options.getBoolean('cryptomator.enable', true) && options.getBoolean('cryptomator.vault.autodetect', true)

  /** Unlocks the folder if it is a vault. */
  async function enter(folder: PathRef): Promise<boolean> {
    if (!searching || vaults.service.find(folder.path) || (descriptor.volumesAtRoot && folder.path === '/')) return false
    const items: RemoteItem[] = []
    for (const name of MARKERS) { const item = await optional(ref(joinPath(folder.path, name), 'file'), isNoMarker); if (item && !isFolder(item)) items.push(item) }
    if (!vaults.detected(folder, items)) return false
    await unlock(folder)
    return true
  }
  /**
   * Vaults keep their contents in a folder `d` (and `m`). A folder with this name in a path may be that one, or one of the
   * user in the vault. Only the latter makes sense: what is stored in the former would not be encrypted, and whoever deletes it
   * destroys the vault. Some servers ignore case, and those with Windows also dots and spaces at the end.
   */
  async function enterStorage(path: string): Promise<void> {
    if (!searching) return
    for (const { index } of path.matchAll(/\/[dm][. ]*(?=\/|$)/gi)) if (await enter(ref(path.slice(0, index) || '/', 'directory'))) return
  }
  /** The clear-text path does not exist on the server, but the folder of the vault above it does. */
  async function enterAbove(path: string): Promise<boolean> {
    if (!searching) return false
    for (let folder = path; ; folder = dirname(folder)) {
      const found = folder === '/' ? makeItem('/', 'directory') : await optional(ref(folder, 'directory'))
      if (found) return isFolder(found) && enter(found)
    }
  }

  const server: Server = {
    pool, remote, vaults, ref, path: t => absolute(t.path ?? host.defaultPath),

    async find(path, { folder, inside = false }) {
      await unlockGiven(path)
      await enterStorage(path)
      let item: RemoteItem
      try { item = await read(path, folder) } catch (e) {
        if (!isAbsent(e) || path === '/' || !await enterAbove(dirname(path))) throw e
        item = await read(path, folder)
      }
      item = current(item)
      const isDirectory = isFolder(item) || item.linkTargetType === 'directory'
      if (folder && !isDirectory) throw new BackendError('not-found', 'This is a file, not a folder: remove the / at the end', { path })
      if (inside && isDirectory) await enter(item)
      return item
    },

    async look(path) {
      await server.prepare(path)
      return read(path, false).catch((e: unknown) => { if (toBackendError(e).code === 'not-found') return undefined; throw e })
    },

    async prepare(path) {
      await unlockGiven(path)
      await enterStorage(path)
      if (path !== '/') await enterAbove(dirname(path))
    },

    async detected(folder, items) {
      if (!searching || !vaults.detected(folder, items)) return false
      await unlock(folder)
      return true
    },

    async expand({ pattern, folder }, { inside = false } = {}) {
      const segments = (pattern!.startsWith('/') ? pattern! : await absolute(pattern)).split('/').slice(1)
      const first = segments.findIndex(hasWildcard)
      let found = [await server.find('/' + segments.slice(0, first).map(unescapeLiterals).join('/'), { folder: true, inside: true })]
      for (let i = first; i < segments.length; i++) {
        const matches = nameMatcher(segments[i]!, descriptor.caseSensitive), last = i === segments.length - 1
        const next: RemoteItem[] = []
        for (const parent of found) {
          let items = await listFolder(remote, parent)
          // The names in a vault only mean something when it is open. Its folder `d` holds all files.
          if (await server.detected(parent, items)) items = await listFolder(remote, parent)
          for (const item of items) if (matches(item.name) && ((last && !folder) || isFolder(item) || item.linkTargetType === 'directory')) next.push(current(item))
        }
        found = next
      }
      if (!found.length) throw new BackendError('not-found', 'Nothing matches the pattern', { path: unescapeLiterals(pattern!) })
      if (inside) for (const item of found) if (isFolder(item) || item.linkTargetType === 'directory') await enter(item)
      return found.sort((a, b) => a.path < b.path ? -1 : 1)
    },

    async close() { await pool.close(); vaults.service.lockAll() },
  }
  return server
}
