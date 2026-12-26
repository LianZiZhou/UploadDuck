import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Logger } from '../contracts/context.ts'
import type { ProtocolDescriptor } from '../contracts/host.ts'
import type { AppPaths, HostCollection, PreferenceStore, ProfileEntry, ProfileRegistry } from '../contracts/services.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { readSmallFile, writeFileAtomic } from '../preferences/files.ts'
import { builtinDescriptors, loadProtocol } from '../../protocols/index.ts'
import { downloadProfiles } from './online.ts'
import { applyProfile, parseProfile, withoutImages } from './profile.ts'
import type { ProfileData } from './profile.ts'
import otherProfiles from '../../../resources/profiles/other.json' with { type: 'json' }
import s3Profiles from '../../../resources/profiles/s3.json' with { type: 'json' }
import swiftProfiles from '../../../resources/profiles/swift.json' with { type: 'json' }
import webdavProfiles from '../../../resources/profiles/webdav.json' with { type: 'json' }

export { applyProfile, parseProfile } from './profile.ts'
export type { ProfileData } from './profile.ts'

export interface ProfileRegistryOptions {
  paths: AppPaths
  preferences: PreferenceStore
  /** Profiles used by these bookmarks are always enabled and cannot be disabled. */
  bookmarks?: HostCollection
  log?: Logger
  /** Additional profile files for this process only (`--profile`); they are not copied. */
  files?: string[]
  /** Used for the online list; replace it to go through a proxy. */
  fetch?: typeof fetch
  /** Protocols to start from; defaults to everything in `src/protocols`. */
  protocols?: ProtocolDescriptor[]
}

const SHIPPED = [...s3Profiles, ...swiftProfiles, ...webdavProfiles, ...otherProfiles] as ProfileData[]
const EXTENSION = '.cyberduckprofile'
const MAX_SIZE = 4 * 1024 * 1024
/** Preference `profiles.enable.<id>`: `true` or `false`. */
const ENABLE = 'profiles.enable.'

interface Known {
  id: string
  descriptor: ProtocolDescriptor
  origin: ProfileEntry['origin']
  /** File in the folder of the user. */
  path?: string
  content?: Uint8Array
}

/** Vendors are free text from the profile; different ones must not end up in the same file, also where case is ignored. */
function fileName(id: string): string {
  const safe = id.toLowerCase().replace(/[^\w.@ ()+-]+/g, '_').slice(0, 100)
  return (safe === id ? id : `${safe}-${createHash('sha256').update(id).digest('hex').slice(0, 8)}`) + EXTENSION
}

const idOf = (d: ProtocolDescriptor) => d.vendor ? `${d.id}-${d.vendor}` : d.id

export function createProfileRegistry(options: ProfileRegistryOptions): ProfileRegistry {
  const { paths, preferences, bookmarks, log, protocols = builtinDescriptors } = options
  const listeners = new Set<() => void>()
  let known = new Map<string, Known>()
  let online: Promise<Known[]> | undefined

  const parentOf = (protocol: string) => protocols.find(d => d.id === protocol && !d.vendor) ?? protocols.find(d => d.id === protocol) ?? protocols.find(d => !d.vendor && d.schemes.includes(protocol))
  const specialise = (profile: ProfileData): ProtocolDescriptor => {
    const parent = parentOf(profile.protocol)
    if (!parent) throw new BackendError('unsupported', `The connection profile requires the unknown protocol ${profile.protocol}`)
    return applyProfile(parent, profile)
  }
  /** Runs `use` with the content of a file chosen by the user; errors name it. */
  const withFile = async <T>(path: string, use: (content: Uint8Array) => T | Promise<T>): Promise<T> => {
    const content = await readSmallFile(path, MAX_SIZE)
    try { return await use(content) } catch (e) {
      const { code, message } = toBackendError(e)
      throw new BackendError(code, `${basename(path)}: ${message}`, { path, cause: e })
    }
  }
  /** `sharepoint` with the vendor `site` has the same id as the protocol `sharepoint-site`. */
  const checkId = (descriptor: ProtocolDescriptor): void => {
    const taken = known.get(idOf(descriptor))?.descriptor
    if (taken && taken.id !== descriptor.id) throw new BackendError('conflict', `The vendor ${descriptor.vendor} cannot be used in a connection profile for ${descriptor.id}`)
  }
  const register = (descriptor: ProtocolDescriptor, origin: Known['origin'], path?: string) => {
    checkId(descriptor)
    const id = idOf(descriptor)
    known.set(id, { id, descriptor, origin, ...(path !== undefined && { path }) })
  }

  /** Whether a profile sends codes and tokens to the same servers as its protocol. */
  const sameLogin = (descriptor: ProtocolDescriptor): boolean => {
    const parent = parentOf(descriptor.id)
    return descriptor.defaultHostname === parent?.defaultHostname && descriptor.oauth?.authorizationUrl === parent?.oauth?.authorizationUrl && descriptor.oauth?.tokenUrl === parent?.oauth?.tokenUrl
  }
  /** Client ids are never part of the application; users can configure their own ones. */
  const withClient = ({ descriptor, origin }: Pick<Known, 'descriptor' | 'origin'>): ProtocolDescriptor => {
    const { oauth } = descriptor
    if (!oauth || oauth.clientId) return descriptor
    // A foreign profile that logs in elsewhere must not get the client the user has registered for the protocol.
    const names = origin === 'default' || sameLogin(descriptor) ? [idOf(descriptor), descriptor.id] : [idOf(descriptor)]
    // The id and the secret belong together: both come from the first owner with an id.
    const owner = names.find(name => preferences.get(`${name}.oauth.clientid`))
    if (!owner) return descriptor
    const clientSecret = preferences.get(`${owner}.oauth.clientsecret`) || oauth.clientSecret
    return { ...descriptor, oauth: { ...oauth, clientId: preferences.get(`${owner}.oauth.clientid`)!, ...(clientSecret !== undefined && { clientSecret }) } }
  }

  const isDefault = ({ descriptor, origin }: Known) => origin === 'default' && descriptor.bundled !== false
  const isLocked = (entry: Known, used: Set<string>) => isDefault(entry) || used.has(entry.id)
  const isEnabled = (entry: Known, used: Set<string>) => isLocked(entry, used) || preferences.getBoolean(ENABLE + entry.id, entry.origin === 'file')
  const usedIds = () => new Set((bookmarks?.list() ?? []).map(h => h.vendor ? `${h.protocol}-${h.vendor}` : h.protocol))
  /** Default protocols in their own order, then the others by name. */
  const sorted = () => {
    const all = [...known.values()]
    return [...all.filter(isDefault), ...all.filter(e => !isDefault(e)).sort((a, b) => a.descriptor.description.localeCompare(b.descriptor.description))]
  }
  const enabled = () => { const used = usedIds(); return sorted().filter(e => isEnabled(e, used)) }

  let published = ''
  const publish = (force = false) => {
    const state = enabled().map(e => e.id).join('\n')
    if (!force && state === published) return
    published = state
    for (const listener of [...listeners]) listener()
  }
  preferences.onChange(key => {
    if (key.startsWith(ENABLE)) publish()
    else if (/\.oauth\.client(id|secret)$/.test(key)) publish(true)
    else if (key === 'profiles.registry.url') online = undefined
  })
  bookmarks?.onChange(() => publish())

  /**
   * Stores a profile in the folder of the user, replacing an older version of it. A file must not replace what comes with the
   * application: existing bookmarks would follow it to other servers or lose their encryption.
   */
  const add = async (content: Uint8Array): Promise<ProtocolDescriptor> => {
    const descriptor = specialise(parseProfile(content))
    checkId(descriptor)
    const id = idOf(descriptor)
    const current = known.get(id)
    if (current?.origin === 'default') throw new BackendError('conflict', `“${current.descriptor.description}” is part of the application. A profile of its own needs another Vendor`)
    const path = current?.path ?? join(paths.profiles, fileName(id))
    await writeFileAtomic(path, content)
    register(descriptor, 'file', path)
    await preferences.set(ENABLE + id, undefined)
    publish(true)
    return withClient({ descriptor, origin: 'file' })
  }

  const fetchOnline = async (): Promise<Known[]> => {
    const url = preferences.getString('profiles.registry.url', '').trim()
    if (!url) return []
    const entries = new Map<string, Known>()
    for (const content of await downloadProfiles(url, options.fetch ?? fetch)) {
      try {
        const descriptor = specialise(parseProfile(content))
        const id = idOf(descriptor)
        entries.set(id, { id, descriptor, origin: 'registry', content: withoutImages(content) })
      } catch (e) { log?.debug('Skip online connection profile', { reason: toBackendError(e).message }) }
    }
    return [...entries.values()]
  }
  /** Downloaded once and kept in memory: nothing is installed until the user enables a profile. A failure is not remembered. */
  const listOnline = () => online ??= fetchOnline().catch(e => { online = undefined; throw e })

  const find = (protocol: string, vendor?: string): ProtocolDescriptor | undefined => {
    const parent = parentOf(protocol)
    if (!parent) return undefined
    const profile = vendor ? known.get(`${parent.id}-${vendor}`) : undefined
    const match = (profile?.descriptor.id === parent.id && profile) || known.get(parent.id) || known.get(idOf(parent))
    return match && withClient(match)
  }

  const registry: ProfileRegistry = {
    async load() {
      known = new Map()
      for (const descriptor of protocols) register(descriptor, 'default')
      for (const profile of SHIPPED) if (parentOf(profile.protocol)) register(specialise(profile), 'default')
      const names = await readdir(paths.profiles).catch(e => {
        const { code, message } = toBackendError(e)
        if (code !== 'local-not-found') log?.warn('Cannot read the connection profiles', { directory: paths.profiles, reason: message })
        return []
      })
      for (const name of names.filter(n => n.toLowerCase().endsWith(EXTENSION)).sort()) {
        const path = join(paths.profiles, name)
        try { register(specialise(parseProfile(await readSmallFile(path, MAX_SIZE))), 'file', path) } catch (e) {
          log?.warn('Skip connection profile', { file: name, reason: toBackendError(e).message })
        }
      }
      for (const path of options.files ?? []) await withFile(path, content => register(specialise(parseProfile(content)), 'file'))
      publish()
    },
    descriptors: () => enabled().map(e => withClient(e)),
    find,
    /** A plain protocol comes before its profiles, enabled profiles before disabled ones. The vendor works as scheme as well. */
    forScheme(scheme) {
      const used = usedIds()
      const rank = (e: Known) => (e.descriptor.schemes[0] === scheme || e.descriptor.vendor?.toLowerCase() === scheme ? 0 : 4) + (isEnabled(e, used) ? 0 : 2) + (e.descriptor.vendor ? 1 : 0)
      return sorted().filter(({ descriptor: d }) => d.schemes.includes(scheme) || d.vendor?.toLowerCase() === scheme)
        .sort((a, b) => rank(a) - rank(b)).map(e => withClient(e))
    },
    async entries({ online: includeOnline = false } = {}) {
      const used = usedIds()
      const list = sorted().map((e): ProfileEntry => ({
        id: e.id, descriptor: withClient(e), enabled: isEnabled(e, used), origin: e.origin, installed: true, locked: isLocked(e, used),
      }))
      if (!includeOnline) return list
      const missing = (await listOnline()).filter(e => !known.has(e.id)).sort((a, b) => a.descriptor.description.localeCompare(b.descriptor.description))
      return [...list, ...missing.map((e): ProfileEntry => ({ id: e.id, descriptor: withClient(e), enabled: false, origin: 'registry', installed: false, locked: false }))]
    },
    async setEnabled(id, value) {
      const entry = known.get(id)
      if (!entry) {
        const remote = (await listOnline()).find(e => e.id === id)
        if (!remote) throw new BackendError('invalid-argument', `Unknown connection profile ${id}`)
        if (value) await add(remote.content!)
        return
      }
      if (!value && isLocked(entry, usedIds())) throw new BackendError('conflict', `${entry.descriptor.description} is used by a bookmark or part of the application and cannot be disabled`)
      await preferences.set(ENABLE + id, String(value))
    },
    install: path => withFile(path, add),
    module: async protocol => loadProtocol(parentOf(protocol)?.id ?? protocol),
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return registry
}
