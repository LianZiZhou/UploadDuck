import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDuckFile } from '../core/bookmarks/index.ts'
import type { BookmarkImporter, Host, HostCollection, RemoteItem, SkippedEntry } from '../core/contracts/index.ts'
import { createEditorService } from '../core/editor/index.ts'
import { isRunning } from '../core/editor/leftovers.ts'
import { privateFolder } from '../core/editor/private-folder.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { hostToUrl, newHost, parseHostInput } from '../core/host/index.ts'
import { createProxyConnector } from '../core/proxy/index.ts'
import { createSessionFactory } from '../core/session/factory.ts'
import { sleep } from '../core/util/async.ts'
import { globToRegExp } from '../core/util/glob.ts'
import { basename, dirname, normalizePath, refOf } from '../core/util/paths.ts'
import { createCustomVersioning } from '../core/versioning/index.ts'
import type { BookmarkSource, EngineMethods } from '../shared/api.ts'
import { DEFAULTS } from '../shared/defaults.ts'
import type { PortLike } from '../shared/rpc.ts'
import { Activities } from './activities.ts'
import { inOrder } from './bookmarks.ts'
import { Browsers } from './browsers.ts'
import { capabilitiesOf } from './capabilities.ts'
import { quietly } from './connection.ts'
import { sameServer } from './context.ts'
import type { EngineContext, EngineDeps } from './context.ts'
import { Edits } from './edits.ts'
import { createFavicons } from './favicon.ts'
import { fileMethods } from './files.ts'
import { Hub } from './hub.ts'
import { infoMethods } from './info.ts'
import type { ClientKind } from './messages.ts'
import { PromptBroker } from './prompts.ts'
import { Storing, within } from './storing.ts'
import { suggest } from './suggest.ts'
import { Transfers } from './transfers.ts'
import { COPY_PREFIX, statItem, walk } from './tree.ts'
import { watchVaults } from './views.ts'
import { Workspace } from './workspace.ts'

export type { EngineDeps } from './context.ts'

export interface Engine {
  /** For callers in the same process, such as tests and the command line client. */
  methods: EngineMethods
  connectWindow(port: PortLike, id: string, kind: ClientKind): void
  disconnectWindow(id: string): void
  /** Uploads edited files, saves the workspace, stops transfers and closes all connections. */
  shutdown(): Promise<void>
}

const DAY = 86_400_000
/** The main process waits 10 s for the shutdown. */
const FLUSH_MS = 7000
const REACHABLE_MS = 10_000

export async function createEngine(deps: EngineDeps): Promise<Engine> {
  const { paths, preferences, platform, log, discovery } = deps
  const storing = new Storing(log)
  const credentials = storing.watch(deps.credentials, ['save', 'delete', 'saveTokens', 'setSecret'])
  const bookmarks = storing.watch(inOrder(deps.bookmarks), ['save', 'remove', 'reorder', 'importFiles', 'update']), history = storing.watch(deps.history, ['save', 'remove'])
  const profiles = storing.watch(deps.profiles, ['install', 'setEnabled'])
  let stopping: Promise<void> | undefined

  const hub = new Hub(deps.windowGrace ?? 3000, (id, kind) => {
    prompts.cancel(id)
    if (kind === 'transfers' && !hub.hasKind('transfers')) prompts.cancelOwnerless()
    if (kind === 'browser') void browsers.disconnect(id)
  })
  const prompts = new PromptBroker(hub)
  const activities = new Activities(hub, browser => prompts.cancel(browser, true))
  const versioning = createCustomVersioning(session => preferences.forHost(session.host, session.descriptor))
  const sessions = createSessionFactory({
    registry: profiles, preferences, credentials, prompts: prompts.for(), platform, paths, log, store: work => storing.run(work),
    onLogin: (host, login) => { browsers.loggedIn(host, login).catch((e: unknown) => log.warn('Cannot update the bookmark', { reason: toBackendError(e).message })) },
  })
  const editor = createEditorService({
    temp: join(paths.temp, 'edit'), preferences, versioning, ...(deps.apps && { apps: deps.apps }),
    onRecovered: path => {
      log.warn('A file with changes that were not uploaded was found', { path })
      platform.notify('Unsaved changes', `Changes to ${basename(path.replaceAll('\\', '/'))} were not uploaded. The file is kept in ${path}`)
    },
  })
  const context: EngineContext = { ...deps, credentials, bookmarks, history, profiles, hub, prompts, activities, sessions, versioning, editor }
  const workspace = new Workspace(paths.sessions, () => preferences.getBoolean('browser.serialize', true), log)
  const browsers = new Browsers(context, workspace)
  const transfers = new Transfers(context, browsers)
  const edits = new Edits(context, browsers)
  const favicon = createFavicons({
    directory: join(paths.support, 'Icons'), log,
    context: {
      options: preferences, userAgent: 'UploadDuck',
      // Nobody is asked: neither about certificates nor for the password of a proxy.
      connector: createProxyConnector({ trust: { verify: async () => false }, options: preferences, platform, credentials, log, prompt: async () => null, timeout: 5000 }),
    },
  })
  let previews: Promise<string> | undefined
  const previewFolder = () => {
    previews ??= privateFolder(paths.temp).then(() => mkdtemp(join(paths.temp, `preview-${process.pid}-`)))
    previews.catch(() => { previews = undefined })
    return previews
  }
  const exportFolder = async () => mkdtemp(join(await previewFolder(), 'bookmarks-'))

  const collection = (source: BookmarkSource): HostCollection => {
    if (source === 'bonjour') throw new BackendError('unsupported', 'Discovered servers cannot be changed')
    return source === 'history' ? history : bookmarks
  }
  const descriptorOf = (protocol: string, vendor?: string) => {
    const descriptor = profiles.find(protocol, vendor)
    if (!descriptor) throw new BackendError('unsupported', `The protocol ${protocol} is not available`)
    return descriptor
  }

  // ---- changes in services
  bookmarks.onChange(() => hub.emit('bookmarks.changed', { source: 'bookmarks' }))
  history.onChange(() => hub.emit('bookmarks.changed', { source: 'history' }))
  profiles.onChange(() => hub.emit('protocols.changed', null))
  const announced: number[] = []
  discovery.onChange(added => {
    hub.emit('bookmarks.changed', { source: 'bonjour' })
    const now = Date.now()
    while (announced.length && announced[0]! < now - 60_000) announced.shift()
    if (!added || announced.length >= preferences.getNumber('rendezvous.notification.limit', 30)) return
    announced.push(now)
    platform.notify('Bonjour', added.nickname || added.hostname)
  })
  preferences.onChange((key, value) => {
    hub.emit('prefs.changed', { key, ...(value !== undefined && { value }) })
    if (key === 'queue.maxtransfers') transfers.queue.setMaxTransfers(preferences.getNumber(key, 5))
    if (key === 'versioning.enable') void refreshCapabilities()
    if (key === 'browser.serialize') void workspace.flush()
  })
  async function refreshCapabilities(): Promise<void> {
    for (const browser of browsers.all()) {
      try {
        browser.capabilities = await browser.connection.pool.use(async s => capabilitiesOf(s, browser.connection.options))
        browsers.publish(browser)
      } catch (e) { log.debug('Cannot refresh the features of a connection', { reason: toBackendError(e).message }) }
    }
  }

  /** Removes the secrets of a deleted bookmark that no other bookmark uses. */
  async function forgetLogin(host: Host): Promise<void> {
    const others = await bookmarks.after(b => b.list())
    const descriptor = profiles.find(host.protocol, host.vendor)
    if (!descriptor || others.some(b => sameServer(b, host))) return
    const { identityFile, clientCertificate, ...server } = host
    const used = (key: 'identityFile' | 'clientCertificate', value: string) => others.some(b => b[key] === value)
    await credentials.delete({
      ...server, ...(identityFile && !used('identityFile', identityFile) && { identityFile }), ...(clientCertificate && !used('clientCertificate', clientCertificate) && { clientCertificate }),
    }, descriptor).catch((e: unknown) => log.warn('Cannot delete saved credentials', { reason: toBackendError(e).message }))
  }

  async function importFrom(importer: BookmarkImporter, path?: string): ReturnType<EngineMethods['bookmarks.importFrom']> {
    for (const profile of await importer.profiles?.(path) ?? []) {
      await profiles.install(profile).catch((e: unknown) => log.info('Profile was not imported', { path: profile, reason: toBackendError(e).message }))
    }
    const added: Host[] = []
    const skipped: SkippedEntry[] = []
    const skip = (entry: SkippedEntry) => { skipped.push(entry); log.info('Bookmark was not imported', { importer: importer.id, ...entry }) }
    for (const { host, password } of await importer.read(path, skip)) {
      if (bookmarks.get(host.uuid)) continue
      const saved = await bookmarks.save(host)
      added.push(saved)
      const descriptor = profiles.find(saved.protocol, saved.vendor)
      if (password && descriptor) await credentials.save(saved, descriptor, { ...(saved.username !== undefined && { username: saved.username }), password, save: true })
    }
    return { added, skipped }
  }

  async function search(id: string, directory: Parameters<EngineMethods['browser.search']>[1], query: string): ReturnType<EngineMethods['browser.search']> {
    const browser = browsers.get(id)
    if (!query.trim()) return []
    const text = query.trim(), pattern = globToRegExp(text)
    // Versions are found by their id.
    const isMatch = (i: RemoteItem) => pattern.test(i.name) || i.versionId === text || i.attributes.revision === text
    return browser.task(`Searching for ${query}`, async remote => {
      const found: Awaited<ReturnType<EngineMethods['browser.search']>> = []
      const { vaults } = browser.connection, hits: typeof found = []
      const add = (items: typeof found) => {
        const matches = vaults.mark(items.filter(isMatch))
        if (!matches.length) return
        for (const item of matches) found.push(item)
        hub.emitTo(id, 'search.chunk', { browser: id, query, items: matches })
      }
      // The index of the server only knows the encrypted names of a vault.
      const indexed = !vaults.service.find(directory.path) && await remote.use(async s => {
        if (!s.features.search) return false
        hits.length = 0
        for await (const chunk of s.features.search(directory, text, { signal: remote.signal })) for (const i of chunk) hits.push(i)
        return true
      })
      await vaults.approachFound(remote, hits)
      add(hits)
      if (!indexed) {
        await walk(remote, [refOf(directory)], (items, folder) => {
          remote.status(`Searching in ${basename(folder.path)}`)
          // From now on it is known that the names in there are encrypted.
          vaults.detected(folder, items)
          add(items)
        }, {
          // One folder without access must not hide what is in the others.
          skip: (folder, e) => {
            if (folder.path === directory.path || !['access-denied', 'not-found'].includes(e.code)) return false
            log.info('A folder was not searched', { path: folder.path, reason: e.message })
            return true
          },
          onUnreadable: entry => log.info('An entry was not searched', entry),
        })
      }
      return found
    })
  }

  const methods: EngineMethods = {
    'protocols.list': async () => profiles.descriptors(),
    'profiles.list': options => profiles.entries(options),
    'profiles.setEnabled': (id, enabled) => profiles.setEnabled(id, enabled),
    'profiles.install': path => profiles.install(path),

    'host.parse': async input => await bookmarkFile(input) ?? parseHostInput(input, profiles, preferences),
    'host.create': async (protocol, vendor) => {
      const descriptor = descriptorOf(protocol, vendor)
      const username = preferences.getString('connection.login.name', '')
      return { ...newHost(descriptor), ...(username && descriptor.usernameConfigurable && { username }) }
    },
    'host.url': async (host, path) => hostToUrl(host, descriptorOf(host.protocol, host.vendor), path),
    'host.reachable': async host => {
      const descriptor = descriptorOf(host.protocol, host.vendor)
      if (descriptor.category === 'local') return { reachable: true }
      const hostname = host.hostname || descriptor.defaultHostname
      if (!hostname) return { reachable: false, reason: 'The server name is missing' }
      try {
        const { connector } = await sessions.context(host, descriptor)
        const socket = await connector.connect({ host: hostname, port: host.port, timeout: REACHABLE_MS, signal: AbortSignal.timeout(REACHABLE_MS) })
        socket.destroy()
        return { reachable: true }
      } catch (e) {
        const err = toBackendError(e)
        return { reachable: false, reason: err.code === 'canceled' ? 'Connection timed out' : err.message }
      }
    },

    'bookmarks.list': async source => source === 'bonjour' ? discovery.list() : collection(source).list(),
    'bookmarks.save': host => bookmarks.save(host),
    'bookmarks.remove': async (source, uuids) => {
      const removed = source === 'bookmarks' ? await bookmarks.after(b => b.list().filter(h => uuids.includes(h.uuid))) : []
      await collection(source).remove(uuids)
      for (const host of removed) await forgetLogin(host)
    },
    'bookmarks.reorder': uuids => bookmarks.reorder(uuids),
    'bookmarks.sort': async by => {
      const key = (h: Host) => by === 'nickname' ? h.nickname || h.hostname : by === 'hostname' ? h.hostname : profiles.find(h.protocol, h.vendor)?.name ?? h.protocol
      const label = (h: Host) => h.nickname || h.hostname
      const sorted = (await bookmarks.after(b => b.list())).sort((a, b) => key(a).localeCompare(key(b), undefined, { numeric: true }) || label(a).localeCompare(label(b), undefined, { numeric: true }))
      await bookmarks.reorder(sorted.map(h => h.uuid))
    },
    'bookmarks.importFiles': files => bookmarks.importFiles(files),
    'bookmarks.exportFiles': async (uuids, directory) => bookmarks.exportFiles(uuids, directory || await exportFolder()),
    'bookmarks.importers': () => Promise.all(deps.importers.map(async i => {
      const path = await i.locate().catch(() => undefined)
      return { id: i.id, name: i.name, found: path !== undefined, ...(path !== undefined && { path }) }
    })),
    'bookmarks.importFrom': async (id, path) => {
      const importer = deps.importers.find(i => i.id === id)
      if (!importer) throw new BackendError('invalid-argument', `Cannot import from ${id}`)
      return importFrom(importer, path)
    },
    'bookmarks.hasPassword': async uuid => {
      const host = await bookmarks.after(b => b.get(uuid))
      return host !== undefined && (await credentials.load(host, descriptorOf(host.protocol, host.vendor))).password !== undefined
    },
    'bookmarks.favicon': async uuid => {
      const webUrl = preferences.getBoolean('bookmark.favicon.download', true) ? await bookmarks.after(b => b.get(uuid)?.webUrl) : undefined
      return webUrl ? favicon(webUrl) : undefined
    },
    'host.suggest': async host => {
      const descriptor = profiles.find(host.protocol, host.vendor)
      return descriptor ? suggest(host, descriptor, preferences.forHost(host, descriptor)).catch(() => ({})) : {}
    },
    'bookmarks.setPassword': async (uuid, password) => {
      const host = await bookmarks.after(b => b.get(uuid)) ?? history.get(uuid)
      if (!host) throw new BackendError('local-not-found', 'The bookmark does not exist anymore')
      const descriptor = descriptorOf(host.protocol, host.vendor)
      if (password === undefined) await credentials.delete(host, descriptor)
      else await credentials.save(host, descriptor, { ...(host.username !== undefined && { username: host.username }), password, save: true })
    },

    'browser.connect': (id, host, initial) => browsers.connect(id, host, initial),
    'browser.disconnect': id => browsers.disconnect(id),
    'browser.state': async id => browsers.find(id)?.state(),
    'browser.list': async (id, directory, options) => browsers.get(id).list(directory, options),
    'browser.setWorkdir': async (id, directory) => browsers.setWorkdir(browsers.get(id), directory),
    'browser.resolve': async (id, path) => {
      const browser = browsers.get(id)
      const target = normalizePath(path.startsWith('/') ? path : path === '~' || path.startsWith('~/') ? `${browser.home.path}/${path.slice(1)}` : `${browser.workdir.path}/${path}`)
      const volume = browser.connection.descriptor.volumesAtRoot && target !== '/' && dirname(target) === '/'
      return browser.task(`Looking for ${target}`, async remote => {
        await browser.enter(remote, target)
        return statItem(remote, { path: target, type: volume ? 'volume' : 'directory' })
      })
    },
    'browser.setEncoding': async (id, encoding) => browsers.setEncoding(browsers.get(id), encoding),
    'browser.stop': async id => { activities.cancelAll(id) },
    'browser.search': search,
    'browser.command': async (id, command, cwd) => {
      await browsers.get(id).task(`Sending command ${command}`, remote => remote.use(async s => {
        if (!s.features.command) throw new BackendError('unsupported', 'The server does not accept commands')
        await s.features.command(command, line => hub.emitTo(id, 'command.output', { browser: id, line }), { cwd, signal: remote.signal })
      }, { retries: 0 }))
    },
    'browser.quota': async (id, path) => browsers.get(id).task('Reading quota', remote => remote.use(async s => s.features.quota?.({ signal: remote.signal, ...(path && { path }) }))),

    ...fileMethods(context, browsers, edits, previewFolder),
    ...infoMethods(context, browsers),

    'editor.list': fileName => editor.editors(fileName),
    'editor.open': (id, item, application) => edits.open(id, item, application),

    'transfers.list': async () => transfers.queue.list(),
    'transfers.add': (request, browser) => transfers.add(request, browser),
    'transfers.restart': (id, mode) => transfers.restart(id, mode),
    'transfers.stop': async ids => { await Promise.all(ids.map(id => transfers.queue.stop(id))) },
    // What is left on the server is cleaned up afterwards, which is no reason to ask for a password.
    'transfers.remove': ids => quietly(() => transfers.queue.remove(ids)),
    'transfers.removeCompleted': () => quietly(() => transfers.queue.removeCompleted()),
    'transfers.setBandwidth': async (id, bytes) => transfers.queue.setBandwidth(id, bytes),
    'transfers.setMaxTransfers': async n => {
      if (!Number.isInteger(n) || n < 1) throw new BackendError('invalid-argument', 'At least one transfer has to be allowed')
      await preferences.set('queue.maxtransfers', String(n))
    },

    'prefs.all': async () => ({ ...DEFAULTS, ...preferences.all() }),
    'prefs.set': (key, value) => preferences.set(key, value),
    'activities.list': async () => activities.list(),
    'activities.cancel': async id => activities.cancel(id),
    'workspace.save': hosts => storing.run(workspace.save(hosts)),
    'workspace.restore': () => workspace.restore(),
    'prompt.respond': async (id, answer) => prompts.respond(id, answer),
    'prompt.pending': async browser => prompts.pending(browser),
    'oauth.callback': async url => { if (!sessions.handleCallback(url)) log.info('No login waits for this OAuth redirect') },
    'engine.shutdown': () => shutdown(),
  }

  watchVaults(methods, browsers)

  function shutdown(): Promise<void> {
    stopping ??= (async () => {
      discovery.stop()
      const windows = workspace.flush().then(() => workspace.close())
      // Unanswered questions would keep uploads, transfers and logins from ending.
      prompts.close()
      const ended = await within(FLUSH_MS, Promise.allSettled([windows, editor.closeAll(), transfers.close(), preferences.flush()]).then(results => {
        for (const r of results) if (r.status === 'rejected') log.error('Error while stopping', { reason: toBackendError(r.reason).message })
      }))
      activities.cancelAll()
      await within(1000, browsers.close())
      if (previews) await rm(await previews, { recursive: true, force: true }).catch(() => undefined)
      // Last of all, because everything above can still store something, and so can windows that were closed in the meantime.
      const saved = await storing.finish(1000) && await within(500, preferences.flush().catch((e: unknown) => log.error('The preferences could not be saved', { reason: toBackendError(e).message })))
      if (!ended || !saved) log.error('Not everything was saved before the end')
      bookmarks.close()
      history.close()
      hub.close()
      await log.flush?.()
    })()
    return stopping
  }

  await privateFolder(paths.temp).catch((e: unknown) => log.error('The folder for temporary files cannot be used', { reason: toBackendError(e).message }))
  await removeStale(paths.temp)
  await transfers.queue.load()
  discovery.start()
  return {
    methods, shutdown,
    connectWindow: (port, id, kind) => { hub.add(port, id, kind, methods) },
    disconnectWindow: id => hub.remove(id),
  }
}

/** A bookmark file opened in the file manager arrives as `file:` URL. */
async function bookmarkFile(input: string): Promise<Host | undefined> {
  if (!/^file:\/\/.*\.duck$/i.test(input)) return undefined
  try {
    const path = fileURLToPath(input)
    return (await stat(path)).isFile() ? await readDuckFile(path) : undefined
  } catch (e) {
    if (e instanceof BackendError) throw e
    return undefined
  }
}

/** Copies of remote files that earlier runs have left behind when they ended without cleaning up. */
async function removeStale(temp: string): Promise<void> {
  const pattern = new RegExp(`^(?:preview-|${COPY_PREFIX})(\\d+-)?`)
  for (const name of await readdir(temp).catch(() => [])) {
    const match = pattern.exec(name)
    if (!match) continue
    const path = join(temp, name), owner = match[1] ? parseInt(match[1]) : undefined
    // The number of a process can be in use again, but nobody needs these files for days.
    const old = Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? Infinity) > DAY
    if (old || (owner !== undefined && owner !== process.pid && !isRunning(owner))) await rm(path, { recursive: true, force: true }).catch(() => undefined)
  }
}
