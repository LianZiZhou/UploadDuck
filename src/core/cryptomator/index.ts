import { createHash } from 'node:crypto'
import type { Logger, OptionReader } from '../contracts/context.ts'
import type { Host } from '../contracts/host.ts'
import type { PathRef } from '../contracts/item.ts'
import type { VaultInfo, VaultService } from '../contracts/services.ts'
import type { OpOptions, Session } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'
import { isDescendant, isFolder, joinPath } from '../util/paths.ts'
import { counterpart, findThreat, isStored, lookWith, MARKERS, vaultAt } from './approach.ts'
import { DEFAULT_THRESHOLD, parseConfig, sealConfig } from './config.ts'
import type { CipherCombo } from './config.ts'
import { layout6, layout7 } from './layout.ts'
import type { Layout } from './layout.ts'
import { newMasterKeys, openMasterkey, sealMasterkey } from './masterkey.ts'
import { located } from './operations.ts'
import { vaultFailure } from './primitives.ts'
import { wrapSession } from './session.ts'
import type { Registry } from './session.ts'
import { openMetadata, seedDigests, uvfLayout } from './uvf.ts'
import type { UvfMetadata } from './uvf.ts'
import { isNotFound, readSmall, signalOf, Vault } from './vault.ts'
import type { Io } from './vault.ts'

export interface VaultServiceDependencies {
  /** `set` keeps copies of masterkey files, and the digests of UVF seeds, which reveal when somebody puts back an old version of the vault metadata. */
  preferences?: OptionReader & { set?(key: string, value: string): Promise<void> }
  log?: Logger
}

const [MASTERKEY, CONFIG, UVF] = MARKERS as [string, string, string]
/** Property of protocols whose servers cannot store a vault. */
const CREATE = 'cryptomator.vault.create'
/** Version in the masterkey file since the format is part of the vault configuration. */
const VERSION_IN_CONFIG = 999
/** Reported for the Unified Vault Format, whose own count of versions has started again. */
const FORMAT_UVF = 1
/** Names a vault in the preferences without telling where it is. */
function placeOf(host: Host, path: string): string {
  return createHash('sha256').update(JSON.stringify([host.protocol, host.hostname, host.port, host.username ?? '', path])).digest('hex').slice(0, 32)
}

/**
 * Vaults of one connection. They are found by path only, so every server needs a service of its own.
 * A wrong passphrase is reported as `vault-failure` with status `passphrase`; repeating the prompt helps only then.
 */
export function createVaultService(dependencies: VaultServiceDependencies = {}): VaultService {
  const { preferences, log } = dependencies
  const vaults = new Map<string, Vault>()
  const locked = new Map<string, VaultInfo>()
  /** Vaults that have been seen, but not opened. */
  const seen = new Set<string>()
  /** Seed digests when there are no preferences to keep them in. */
  const pins = new Map<string, string>()
  const inner = new WeakMap<Session, Session>()
  const wrapped = new WeakMap<Session, Session>()

  const info = (v: Vault): VaultInfo => ({ directory: v.directory, format: v.format, unlocked: true })
  const bare = (session: Session) => inner.get(session) ?? session
  const ioOf = (session: Session): Io => { const s = bare(session); return { features: s.features, concurrent: s.concurrent } }
  const registry: Registry = {
    at(path) {
      for (const vault of vaults.values()) if (vault.contains(path)) return vault
      return undefined
    },
    unlocked: () => [...vaults.values()],
    async guard(features, path, options) {
      for (const vault of [...vaults.keys(), ...locked.keys(), ...seen]) {
        const place = counterpart(path, vault)
        if (place === undefined || isStored(path.slice(place === '/' ? 1 : place.length + 1))) continue
        // In another spelling it can be another folder, which only the server knows.
        if (place === vault || await vaultAt(place, lookWith(features, options))) throw vaultFailure('The vault is locked. Unlock it before you add files.', { path })
      }
    },
    async protect(features, paths, options) {
      const path = await findThreat(paths, [...vaults.keys()], lookWith(features, options))
      if (path !== undefined) throw new BackendError('unsupported', 'This is not possible inside of a vault.', { path })
    },
    removed(path) {
      const gone = (vault: string) => vault === path || isDescendant(vault, path)
      for (const [known, vault] of vaults) if (gone(known)) { vaults.delete(known); vault.retire() }
      for (const known of [locked, seen]) for (const vault of [...known.keys()]) if (gone(vault)) known.delete(vault)
    },
  }

  function opened(vault: Vault): VaultInfo {
    vaults.get(vault.directory.path)?.retire()
    vaults.set(vault.directory.path, vault)
    locked.delete(vault.directory.path)
    seen.delete(vault.directory.path)
    return info(vault)
  }
  function lock(path: string): void {
    const vault = vaults.get(path)
    if (!vault) return
    vaults.delete(path)
    vault.retire()
    locked.set(path, { ...info(vault), unlocked: false })
  }
  function rejectNested(directory: PathRef): void {
    const outer = registry.at(directory.path)
    if ((outer && outer.directory.path !== directory.path) || registry.unlocked().some(v => isDescendant(v.directory.path, directory.path))) throw new BackendError('unsupported', 'Vaults inside of vaults are not supported.', { path: directory.path })
  }

  /** Rejects metadata that lacks a seed seen before: it was replaced by an older or a forged version. */
  async function checkSeeds(host: Host, path: string, metadata: UvfMetadata): Promise<void> {
    const key = 'cryptomator.uvf.seeds.' + placeOf(host, path)
    const known = (preferences?.get(key) ?? pins.get(key) ?? '').split(' ').filter(Boolean)
    const digests = seedDigests(metadata)
    if (known.some(d => !digests.includes(d))) {
      throw vaultFailure(`The vault metadata was replaced by an older or a different version. If you did this yourself, remove the preference ${key}.`)
    }
    if (known.length === digests.length) return
    pins.set(key, digests.join(' '))
    await preferences?.set?.(key, digests.join(' '))
  }

  async function openLayout(io: Io, host: Host, directory: PathRef, passphrase: string, options: OpOptions): Promise<{ format: number; layout: Layout }> {
    const { path } = directory
    const load = async (name: string) => {
      const file: PathRef = { path: joinPath(path, name), type: 'file', ...(directory.region !== undefined && { region: directory.region }) }
      try { return await readSmall(io, file, options) } catch (e) { if (isNotFound(e)) return undefined; throw e }
    }
    const missing = (name: string) => vaultFailure(`The file ${name} of the vault is missing.`)
    const config = await load(CONFIG)
    if (config) {
      const { masterkeyFile, verify } = parseConfig(config)
      const masterkey = await load(masterkeyFile)
      if (!masterkey) throw missing(masterkeyFile)
      const { keys } = await openMasterkey(masterkey, passphrase)
      return { format: 8, layout: layout7(path, keys, verify(keys), 8) }
    }
    const masterkey = await load(MASTERKEY)
    if (masterkey) {
      const { keys, version } = await openMasterkey(masterkey, passphrase)
      if (version === 7) return { format: 7, layout: layout7(path, keys, { cipherCombo: 'SIV_CTRMAC', shorteningThreshold: DEFAULT_THRESHOLD }, 7) }
      if (version === 6) return { format: 6, layout: layout6(path, keys) }
      if (version > 7) throw missing(CONFIG)
      throw new BackendError('unsupported', `Vault format ${version} is not supported. Migrate the vault with the Cryptomator application.`)
    }
    const metadata = await load(UVF)
    if (!metadata) throw new BackendError('not-found', 'The folder is not a vault.')
    const opened = await openMetadata(metadata, passphrase, options.signal)
    await checkSeeds(host, path, opened)
    return { format: FORMAT_UVF, layout: uvfLayout(path, opened) }
  }

  return {
    wrap(session) {
      const raw = bare(session)
      let wrapper = wrapped.get(raw)
      if (!wrapper) {
        wrapper = wrapSession(raw, registry)
        wrapped.set(raw, wrapper)
        inner.set(wrapper, raw)
      }
      return wrapper
    },
    unwrap: bare,
    protect: (session, paths, options) => registry.protect(session.features, paths, options),
    detect(directory, items) {
      const found = !registry.at(directory.path) && items.some(i => i.type === 'file' && MARKERS.includes(i.name))
      if (found) seen.add(directory.path)
      return found
    },
    unlock(session, directory, passphrase, signal) {
      return located(directory.path, async () => {
        rejectNested(directory)
        const { format, layout } = await openLayout(ioOf(session), session.host, directory, passphrase, { ...(signal && { signal }) })
        return opened(new Vault(directory, format, layout, log))
      })
    },
    create(session, directory, passphrase, options = {}) {
      return located(directory.path, async () => {
        const io = ioOf(session)
        const format = options.format ?? (preferences?.getNumber('cryptomator.vault.version', 8) === 7 ? 7 : 8)
        const { path } = directory
        rejectNested(directory)
        if (!passphrase) throw new BackendError('invalid-argument', 'A vault needs a passphrase.')
        // DRACOON, for instance, refuses names that begin with a hyphen, as one of 64 encrypted names does.
        if ((preferences?.get(CREATE) ?? session.descriptor.properties?.[CREATE]) === 'false') throw new BackendError('unsupported', 'This server does not accept all file names of a vault.')
        if (!io.features.write || !io.features.mkdir) throw new BackendError('unsupported', 'Vaults cannot be created on this server.')
        const present = await io.features.stat(directory, signalOf(options)).catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
        if (present && !isFolder(present)) throw new BackendError('conflict')
        if (!present) await io.features.mkdir(directory, signalOf(options))
        for await (const items of io.features.list(directory, signalOf(options))) {
          if (items.some(i => MARKERS.includes(i.name))) throw new BackendError('conflict', 'The folder already contains a vault.')
          // They would stay as they are, but nobody could see them in the vault. What an interrupted attempt has left does no harm.
          if (items.some(i => !isStored(i.name))) throw new BackendError('conflict', 'The folder is not empty. Create the vault in a new folder and move the files into it.')
        }
        const keys = newMasterKeys()
        const config: { cipherCombo: CipherCombo; shorteningThreshold: number } = { cipherCombo: format === 8 ? 'SIV_GCM' : 'SIV_CTRMAC', shorteningThreshold: DEFAULT_THRESHOLD }
        const vault = new Vault(directory, format, layout7(path, keys, config, format), log)
        for (const folder of vault.layout.structure) await vault.ensure(io, folder, options)
        await vault.createStorage(io, vault.layout.root, options)
        // These files make the folder a vault, so they come last. The copies help when the originals get lost.
        const files = [[MASTERKEY, await sealMasterkey(keys, passphrase, format === 8 ? VERSION_IN_CONFIG : 7)] as const, ...(format === 8 ? [[CONFIG, sealConfig(config, keys, MASTERKEY)] as const] : [])]
        const written: string[] = []
        const store = async (name: string, data: Buffer) => {
          const place = joinPath(path, name)
          written.push(place)
          await vault.writeSmall(io, place, data, options)
          // Without these files everything in the vault is lost, so their contents are checked.
          if (!(await vault.readSmall(io, place, options)).equals(data)) throw new BackendError('interoperability', 'The server has not stored the keys of the vault as they were sent.')
        }
        try {
          for (const [name, data] of files) {
            await store(`${name}.${createHash('sha256').update(data).digest('hex').slice(0, 8).toUpperCase()}.bkup`, data)
            await store(name, data)
          }
        } catch (e) {
          // Half a vault would be in the way of the next attempt.
          for (const place of written) await io.features.delete?.run([vault.ref(place)], { signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
          vault.retire()
          throw e
        }
        // Useless without the passphrase, like the one on the server, but it survives the loss of the server.
        await preferences?.set?.(`cryptomator.vault.masterkey.${placeOf(session.host, path)}`, files[0]![1].toString('base64')).catch((e: unknown) => log?.warn('Cannot keep a copy of the masterkey file', { reason: toBackendError(e).message }))
        return opened(vault)
      })
    },
    lock: directory => lock(directory.path),
    lockAll() { for (const path of [...vaults.keys()]) lock(path) },
    forget: path => registry.removed(path),
    list: () => [...registry.unlocked().map(info), ...locked.values()],
    find(path) {
      const vault = registry.at(path)
      return vault && info(vault)
    },
  }
}
