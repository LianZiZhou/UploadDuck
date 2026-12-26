import { createHash } from 'node:crypto'
import type { Logger, OptionReader } from '../contracts/context.ts'
import type { Host } from '../contracts/host.ts'
import type { PathRef } from '../contracts/item.ts'
import type { VaultInfo, VaultService } from '../contracts/services.ts'
import type { OpOptions, Session } from '../contracts/session.ts'
import { BackendError } from '../errors.ts'
import { isDescendant, isFolder, joinPath } from '../util/paths.ts'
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
  /** `set` keeps the digests of UVF seeds, which reveal when somebody puts back an old version of the vault metadata. */
  preferences?: OptionReader & { set?(key: string, value: string): Promise<void> }
  log?: Logger
}

const CONFIG = 'vault.cryptomator'
const MASTERKEY = 'masterkey.cryptomator'
const UVF = 'vault.uvf'
const MARKERS = [CONFIG, MASTERKEY, UVF]
/** Version in the masterkey file since the format is part of the vault configuration. */
const VERSION_IN_CONFIG = 999
/** Reported for the Unified Vault Format, whose own count of versions has started again. */
const FORMAT_UVF = 1
/** What belongs directly into the folder of a vault. */
const STORED = /^(d|m|(masterkey|vault)\.cryptomator.*|vault\.uvf)$/

/**
 * Vaults of one connection. They are found by path only, so every server needs a service of its own.
 * A wrong passphrase is reported as `vault-failure` with status `passphrase`; repeating the prompt helps only then.
 */
export function createVaultService(dependencies: VaultServiceDependencies = {}): VaultService {
  const { preferences, log } = dependencies
  const vaults = new Map<string, Vault>()
  const locked = new Map<string, VaultInfo>()
  /** Seed digests when there are no preferences to keep them in. */
  const pins = new Map<string, string>()
  const inner = new WeakMap<Session, Session>()
  const wrapped = new WeakMap<Session, Session>()

  const info = (v: Vault): VaultInfo => ({ directory: v.directory, format: v.format, unlocked: true })
  const ioOf = (session: Session): Io => { const s = inner.get(session) ?? session; return { features: s.features, concurrent: s.concurrent } }
  const registry: Registry = {
    at(path) {
      for (const vault of vaults.values()) if (vault.contains(path)) return vault
      return undefined
    },
    unlocked: () => [...vaults.values()],
    guard(path) {
      for (const vault of locked.keys()) {
        if (!isDescendant(path, vault)) continue
        const [first = ''] = path.slice(vault === '/' ? 1 : vault.length + 1).split('/')
        if (!STORED.test(first)) throw vaultFailure('The vault is locked. Unlock it before you add files.', { path })
      }
    },
    removed(path) {
      for (const known of [vaults, locked]) for (const vault of [...known.keys()]) if (vault === path || isDescendant(vault, path)) known.delete(vault)
    },
  }

  function opened(vault: Vault): VaultInfo {
    vaults.set(vault.directory.path, vault)
    locked.delete(vault.directory.path)
    return info(vault)
  }
  function lock(path: string): void {
    const vault = vaults.get(path)
    if (!vault) return
    vaults.delete(path)
    locked.set(path, { ...info(vault), unlocked: false })
  }
  function rejectNested(directory: PathRef): void {
    const outer = registry.at(directory.path)
    if (outer && outer.directory.path !== directory.path) throw new BackendError('unsupported', 'Vaults inside of vaults are not supported.', { path: directory.path })
  }

  /** Rejects metadata that lacks a seed seen before: it was replaced by an older or a forged version. */
  async function checkSeeds(host: Host, path: string, metadata: UvfMetadata): Promise<void> {
    const place = createHash('sha256').update(JSON.stringify([host.protocol, host.hostname, host.port, host.username ?? '', path])).digest('hex')
    const key = 'cryptomator.uvf.seeds.' + place.slice(0, 32)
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
    const opened = await openMetadata(metadata, passphrase)
    await checkSeeds(host, path, opened)
    return { format: FORMAT_UVF, layout: uvfLayout(path, opened) }
  }

  return {
    wrap(session) {
      if (inner.has(session)) return session
      let wrapper = wrapped.get(session)
      if (!wrapper) {
        wrapper = wrapSession(session, registry)
        wrapped.set(session, wrapper)
        inner.set(wrapper, session)
      }
      return wrapper
    },
    detect: (directory, items) => !registry.at(directory.path) && items.some(i => i.type === 'file' && MARKERS.includes(i.name)),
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
        if (!io.features.write || !io.features.mkdir) throw new BackendError('unsupported', 'Vaults cannot be created on this server.')
        const present = await io.features.stat(directory, signalOf(options)).catch((e: unknown) => { if (isNotFound(e)) return undefined; throw e })
        if (present && !isFolder(present)) throw new BackendError('conflict')
        if (!present) await io.features.mkdir(directory, signalOf(options))
        for await (const items of io.features.list(directory, signalOf(options))) {
          if (items.some(i => MARKERS.includes(i.name))) throw new BackendError('conflict', 'The folder already contains a vault.')
        }
        const keys = newMasterKeys()
        const config: { cipherCombo: CipherCombo; shorteningThreshold: number } = { cipherCombo: format === 8 ? 'SIV_GCM' : 'SIV_CTRMAC', shorteningThreshold: DEFAULT_THRESHOLD }
        const vault = new Vault(directory, format, layout7(path, keys, config, format), log)
        for (const folder of vault.layout.structure) await vault.ensure(io, folder, options)
        await vault.createStorage(io, vault.layout.root, options)
        // These files make the folder a vault, so they come last. The copies help when the originals get lost.
        const files = [[MASTERKEY, await sealMasterkey(keys, passphrase, format === 8 ? VERSION_IN_CONFIG : 7)] as const, ...(format === 8 ? [[CONFIG, sealConfig(config, keys, MASTERKEY)] as const] : [])]
        for (const [name, data] of files) {
          await vault.writeSmall(io, joinPath(path, `${name}.${createHash('sha256').update(data).digest('hex').slice(0, 8).toUpperCase()}.bkup`), data, options)
          await vault.writeSmall(io, joinPath(path, name), data, options)
        }
        return opened(vault)
      })
    },
    lock: directory => lock(directory.path),
    lockAll() { for (const path of [...vaults.keys()]) lock(path) },
    list: () => [...registry.unlocked().map(info), ...locked.values()],
    find(path) {
      const vault = registry.at(path)
      return vault && info(vault)
    },
  }
}
