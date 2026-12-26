import type { Prompts } from '../core/auth/prompts.ts'
import type { CredentialStore, Logger, OptionReader, PathRef, RemoteItem, Session, VaultInfo, VaultService } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { MARKERS, storageOwners, vaultAbove, vaultAt } from '../core/cryptomator/approach.ts'
import { basename, dirname, isDescendant } from '../core/util/paths.ts'
import { vaultRequest } from './activities.ts'
import { quoted } from './context.ts'
import { replaceFeatures } from './capabilities.ts'
import { statItem } from './tree.ts'
import type { Remote } from './tree.ts'

const SERVICE = 'Cryptomator'

export interface VaultAccessOptions {
  service: VaultService
  secrets: Pick<CredentialStore, 'getSecret' | 'setSecret'>
  options: OptionReader
  log: Logger
  /** Names the vault in the credential store. */
  account: (path: string) => string
  /** The top of the server is a list of volumes, not a folder. */
  volumesAtRoot?: boolean
  /** Transfers rely on this vault to stay locked. */
  held?: (path: string) => boolean
}

/** `check` throws when the paths of the items mean other files than before, because one of `vaults` was opened or locked. */
export interface Watch { vaults: string[]; check: Check }
/** With `paths`, only the vaults around them count. */
export type Check = (paths?: string[]) => void

/** Cryptomator vaults of one connection: detection, passphrases and what the user has decided about them. */
export class VaultAccess {
  readonly service: VaultService
  readonly #o: VaultAccessOptions
  readonly #known = new Map<string, 'locked' | 'unlocked'>()
  /** The user wants to see the encrypted files of these vaults. */
  readonly #declined = new Set<string>()
  readonly #unlocking = new Map<string, Promise<boolean>>()
  /** About to be locked. */
  readonly #closing = new Set<string>()
  /** Folders that are no vaults and in none that nobody knows about. What lies directly in them needs no further look. */
  readonly #plain = new Set<string>()
  readonly #requests = new Set<{ vaults: string[]; abort(): void; ended: Promise<void> }>()

  constructor(o: VaultAccessOptions) { this.#o = o; this.service = o.service }

  /** Whether a listing shows a locked vault that should be opened without being asked to. */
  detected(directory: PathRef, items: RemoteItem[]): boolean {
    const { options, held } = this.#o
    if (!options.getBoolean('cryptomator.enable', true) || this.service.find(directory.path)) return false
    if (!this.service.detect(directory, items)) return false
    this.#plain.delete(directory.path)
    if (!this.#known.has(directory.path)) this.#known.set(directory.path, 'locked')
    if (held?.(directory.path)) return false
    return options.getBoolean('cryptomator.vault.autodetect', true) && !this.#declined.has(directory.path)
  }

  /** A complete listing has shown that the folder is no vault. */
  passed(path: string): void { if (!this.#known.has(path) && !this.service.find(path)) this.#plain.add(path) }
  /** Whether it is known if `path` leads into a vault. */
  isCharted(path: string): boolean { return path === '/' || this.#plain.has(dirname(path)) || this.#view(path) !== undefined || this.service.find(path) !== undefined || !this.#searches }
  get #searches(): boolean { return this.#o.options.getBoolean('cryptomator.enable', true) && this.#o.options.getBoolean('cryptomator.vault.autodetect', true) }

  /**
   * Looks for vaults that paths lead into which no listing vouches for, see `vaultAbove`. Returns the vaults around them that are
   * locked. For what goes into a folder, pass the path of something in it.
   */
  async approach(remote: Remote, paths: string[]): Promise<PathRef[]> {
    const found = new Map<string, PathRef>()
    for (const path of new Set(paths)) {
      if (!this.isCharted(path)) {
        const above = await vaultAbove(path, ref => this.#look(remote, ref), f => this.#plain.has(f) || (f === '/' && this.#o.volumesAtRoot === true))
        if (above) this.detected(above.folder, above.markers); else this.#plain.add(dirname(path))
      }
      const view = this.#view(path)
      if (view && !view.unlocked) found.set(view.path, { path: view.path, type: 'directory' })
    }
    return [...found.values()]
  }
  /** The same for items that the index of the server has found: only storage folders and what is in them can be mistaken. */
  async approachFound(remote: Remote, items: RemoteItem[]): Promise<void> {
    if (!this.#searches) return
    const owners = new Set(items.flatMap(i => [...storageOwners(i.path), ...MARKERS.includes(i.name) ? [dirname(i.path)] : []]))
    for (const owner of owners) {
      if (this.#plain.has(owner) || this.#known.has(owner) || this.service.find(owner)) continue
      const vault = await vaultAt(owner, ref => this.#look(remote, ref))
      if (vault) this.detected(vault.folder, vault.markers)
    }
  }
  async #look(remote: Remote, ref: PathRef): Promise<RemoteItem | undefined> {
    try { return await statItem(remote, ref) } catch (e) {
      // A server that does not accept the name has no such file.
      if (['not-found', 'access-denied', 'invalid-filename', 'unsupported'].includes(toBackendError(e).code)) return undefined
      throw e
    }
  }
  /** Rejects when deleting or moving these files would destroy a vault. Nothing may have been changed before. */
  protect(remote: Remote, paths: string[]): Promise<void> {
    return remote.use(s => this.service.protect(sourceOf(s).session, paths, { signal: remote.signal }))
  }
  /** The user has decided to see the encrypted files. */
  isDeclined(vault: string): boolean { return this.#declined.has(vault) }

  /** Unlocked vaults that are one of `paths` or lie below them. */
  within(paths: string[]): string[] {
    return this.service.list().filter(v => v.unlocked && paths.some(p => v.directory.path === p || isDescendant(v.directory.path, p))).map(v => v.directory.path)
  }
  /** The unlocked vault around `path`, which is not the vault itself. */
  around(path: string): string | undefined {
    const vault = this.service.find(path)?.directory.path
    return vault === path ? undefined : vault
  }
  /** Unlocked vaults that hold one of `paths` or start there. */
  containing(paths: string[]): string[] {
    return [...new Set(paths.flatMap(p => { const vault = this.service.find(p); return vault ? [vault.directory.path] : [] }))]
  }
  /** Whether `path` is in a vault that was locked. Nothing readable may be stored there. */
  isLocked(path: string): boolean {
    return this.service.list().some(v => !v.unlocked && isDescendant(path, v.directory.path))
  }

  /** Whether the vault is open and is going to stay so. */
  isOpen(vault: string): boolean { return this.service.find(vault) !== undefined && !this.#closing.has(vault) }
  /** Vaults that are known to be locked and are one of `paths`, around one of them or below. */
  lockedNear(paths: string[]): string[] {
    return [...this.#known].flatMap(([vault, state]) => state === 'locked' && paths.some(p => p === vault || isDescendant(p, vault) || isDescendant(vault, p)) ? [vault] : [])
  }

  /** The vault around `path` and its present state. Vaults that nobody has come across yet are not known. */
  #view(path: string): PathRef['vault'] {
    const open = this.around(path)
    if (open !== undefined) return { path: open, unlocked: true }
    for (const [vault, state] of this.#known) if (state === 'locked' && isDescendant(path, vault)) return { path: vault, unlocked: false }
    return undefined
  }
  /**
   * Remembers what the paths of these items mean: what they did in the listing they are from, or else what they do now. A folder
   * `d` in an open vault, for instance, has the path of the folder with all encrypted files. `target` receives files.
   */
  watch(items: PathRef[], target?: PathRef): Watch {
    const seen = items.map(i => ({ item: i.path, view: i.vault ?? this.#view(i.path) }))
    if (target) seen.push({ item: target.path, view: target.vault ?? this.#view(target.path) ?? (this.service.find(target.path) && { path: target.path, unlocked: true }) })
    const expected = [...new Map(seen.flatMap(({ item, view }) => view ? [[JSON.stringify(view), { item, ...view }] as const] : [])).values()]
    return {
      vaults: expected.map(e => e.path),
      check: paths => {
        for (const { item, path, unlocked } of expected) {
          if (this.isOpen(path) === unlocked || (paths && !paths.some(p => p === path || isDescendant(p, path)))) continue
          throw new BackendError('vault-failure', unlocked ? `The vault ${basename(path)} is not open anymore` : `The file ${basename(item)} does not exist any more.`, { path: item })
        }
      },
    }
  }
  /** Whether the items look the same on this connection as where they were listed. */
  matches(items: PathRef[]): boolean { try { this.watch(items).check(); return true } catch { return false } }

  /** Carries out a request about watched items. It ends when their vault is locked or unlocked. */
  async during<T>({ vaults, check }: Watch, run: () => Promise<T>): Promise<T> {
    check()
    if (!vaults.length) return run()
    const controller = new AbortController()
    const work = vaultRequest.run({ check, signal: controller.signal }, run)
    const request = { vaults, abort: () => controller.abort(), ended: work.then(() => undefined, () => undefined) }
    this.#requests.add(request)
    try { return await work } catch (e) {
      // Tells the reason instead of `canceled`.
      if (controller.signal.aborted) check()
      throw e
    } finally { this.#requests.delete(request) }
  }

  /**
   * Locks a vault when nothing works in it anymore: requests of windows are stopped after their present step, and so is what
   * `stop` knows about. New ones are refused in the meantime.
   */
  async close(directory: PathRef, stop: () => Promise<void>): Promise<void> {
    const { path } = directory
    this.#closing.add(path)
    try {
      const running = [...this.#requests].filter(r => r.vaults.includes(path))
      for (const r of running) r.abort()
      await Promise.all([stop(), ...running.map(r => r.ended)])
      this.lock(directory)
    } finally { this.#closing.delete(path) }
  }

  /** Unlocked now, the files of a running transfer would change under its hands. */
  #requireFree(vault: string): void {
    if (this.#o.held?.(vault)) throw new BackendError('locked', 'The encrypted files of the vault are being transferred. Unlock it when that has finished', { path: vault })
  }

  /** Unlocks with the saved passphrase or asks for it. False when the user does not want to. */
  unlock(remote: Remote, directory: PathRef, prompts: Prompts): Promise<boolean> {
    const { path } = directory
    let running = this.#unlocking.get(path)
    if (!running) {
      running = this.#unlock(remote, directory, prompts).finally(() => this.#unlocking.delete(path))
      this.#unlocking.set(path, running)
    }
    return running
  }

  async #unlock(remote: Remote, directory: PathRef, prompts: Prompts): Promise<boolean> {
    const { secrets, options, account } = this.#o
    const { path } = directory
    this.#requireFree(path)
    /** Resolves with the reason when the passphrase is wrong. */
    const attempt = async (passphrase: string): Promise<string | undefined> => {
      // Something may have started while the user was typing.
      this.#requireFree(path)
      try {
        await remote.use(s => this.service.unlock(sourceOf(s).session, directory, passphrase, remote.signal))
        this.#opened(path)
        return undefined
      } catch (e) {
        const err = toBackendError(e)
        if (err.code === 'vault-failure' && err.status === 'passphrase') return err.message
        throw err
      }
    }
    // Without the credential store there is nothing to offer.
    const offer = options.getBoolean('connection.login.keychain', true) && { save: true, saveDefault: options.getBoolean('cryptomator.vault.keychain', false) }
    const saved = await secrets.getSecret(SERVICE, account(path))
    let problem = saved === undefined ? undefined : await attempt(saved)
    if (saved !== undefined && problem === undefined) return true
    for (;;) {
      const message = `${problem === undefined ? '' : problem + '\n'}Provide your passphrase to unlock the Cryptomator Vault ${basename(path)}`
      const answer = await prompts.ask({ kind: 'text', title: 'Unlock Vault', message, secret: true, ...offer }, remote.signal)
      if (!answer) { this.#declined.add(path); this.#known.set(path, 'locked'); return false }
      problem = await attempt(answer.value)
      if (problem !== undefined) continue
      if (answer.save) await this.#save(path, answer.value)
      return true
    }
  }

  async #save(path: string, passphrase: string | undefined): Promise<void> {
    const { secrets, account, log } = this.#o
    await secrets.setSecret(SERVICE, account(path), passphrase).catch((e: unknown) => log.warn('Cannot save the vault passphrase', { reason: toBackendError(e).message }))
  }

  #opened(path: string): void { this.#plain.delete(path); this.#known.set(path, 'unlocked'); this.#declined.delete(path) }

  async create(remote: Remote, directory: PathRef, passphrase: string, save: boolean): Promise<VaultInfo> {
    if (!passphrase) throw new BackendError('invalid-argument', 'A vault needs a passphrase')
    this.#requireFree(directory.path)
    const format = this.#o.options.getNumber('cryptomator.vault.version', 8) === 7 ? 7 : 8
    const info = await remote.use(s => this.service.create(sourceOf(s).session, directory, passphrase, { format, signal: remote.signal }), { retries: 0 })
    this.#opened(directory.path)
    if (save) await this.#save(directory.path, passphrase)
    return info
  }

  lock(directory: PathRef): void {
    this.service.lock(directory)
    this.#known.set(directory.path, 'locked')
    // Otherwise the next listing would ask for the passphrase again.
    this.#declined.add(directory.path)
  }

  /** A deleted or moved folder takes its vaults along. Returns those that were known. */
  forget(path: string): string[] {
    this.service.forget(path)
    const gone = [...this.#known.keys()].filter(vault => vault === path || isDescendant(vault, path))
    for (const vault of gone) { this.#known.delete(vault); this.#declined.delete(vault) }
    return gone
  }
  /** The vaults in a folder that was moved are locked at their new place, where a saved passphrase still opens them. */
  async moved(from: string, to: string): Promise<void> {
    const { secrets, account } = this.#o
    for (const vault of this.forget(from)) {
      const now = to + vault.slice(from.length)
      this.#known.set(now, 'locked')
      const saved = await secrets.getSecret(SERVICE, account(vault)).catch(() => undefined)
      if (saved === undefined) continue
      await this.#save(now, saved)
      await this.#save(vault, undefined)
    }
  }

  /** Marks folders that are vaults, and items in vaults with the state in which they were seen. */
  mark<T extends RemoteItem>(items: T[]): T[] {
    if (!this.#known.size) return items
    return items.map(item => {
      const state = this.#known.get(item.path), vault = this.#view(item.path)
      if (!state && !vault) return item
      return { ...item, ...(vault && { vault }), ...(state && { attributes: { ...item.attributes, custom: { ...item.attributes.custom, vault: state } } }) }
    })
  }
}

/** Turns the `use` of a pool or task into one whose sessions show all vaults as they are stored, even unlocked ones. */
export function asStored<O>(service: Pick<VaultService, 'unwrap'>, use: <T>(fn: (session: Session) => Promise<T>, options?: O) => Promise<T>): <T>(fn: (session: Session) => Promise<T>, options?: O) => Promise<T> {
  return (fn, options) => use(session => {
    const { session: own, checks } = sourceOf(session), stored = service.unwrap(own)
    return fn(checks.length ? whileOpen(stored, paths => { for (const check of checks) check(paths) }) : stored)
  }, options)
}

/**
 * A session for files that belong to a vault. `check` throws when the vault is not open anymore. That is found out before every
 * single call, because a file would be stored in the clear then, and after it, because a vault that was moved meanwhile does
 * not have the file.
 */
export function whileOpen(session: Session, check: Check): Session {
  const watched = watch(session, check)
  sources.set(watched, { session, check })
  return watched
}
/** A session that takes note of the vaults in its listings, so that nothing readable is added to one that nobody has opened. */
export function noticing(session: Session, vaults: VaultAccess): Session {
  const watched = replaceFeatures(session, f => ({
    ...f, async *list(directory, options) { for await (const items of f.list(directory, options)) { vaults.detected(directory, items); yield items } },
  }))
  sources.set(watched, { session })
  return watched
}
/** The vault service knows its sessions, but not those that are watched. */
const sources = new WeakMap<Session, { session: Session; check?: Check }>()
function sourceOf(session: Session): { session: Session; checks: Check[] } {
  const checks: Check[] = []
  for (let source; (source = sources.get(session)); session = source.session) if (source.check) checks.push(source.check)
  return { session, checks }
}

function watch(session: Session, check: Check): Session {
  /** Half a copy can be deleted at any time, as long as it is not in the vault itself. Its content may come from there. */
  const deleted = (args: unknown[]) => (args[0] as PathRef[]).map(i => i.path)
  const guarded = <T extends object>(target: T, pathsOf?: (args: unknown[]) => string[]): T => new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key, t) as unknown
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const paths = pathsOf?.(args)
          check(paths)
          const result = (value as (...a: unknown[]) => unknown).apply(t, args)
          return result instanceof Promise ? result.then(r => { check(paths); return r as unknown }) : result
        }
      }
      return value && typeof value === 'object' && !Array.isArray(value) ? guarded(value, key === 'delete' ? deleted : undefined) : value
    },
  })
  return new Proxy(session, {
    get(t, key) {
      const value = Reflect.get(t, key, t) as unknown
      return key === 'features' ? guarded(value as object) : typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value
    },
  })
}

export interface Crossing { source: PathRef; target: PathRef }
export interface CrossingOptions<T> {
  prompts: Prompts
  signal?: AbortSignal
  /** Stays encrypted without a question. */
  settled?: (item: T) => boolean | Promise<boolean>
}
/**
 * Decides about items that are moved or copied to a place outside of an unlocked vault. Returns those that have to be handled
 * with sessions that show vaults `asStored`: whole vaults, folders that hold one, and everything that has to do with none. The
 * others are decrypted, but never without the consent of the user. Asks at most once, and rejects with `canceled` when declined.
 */
export async function crossVaults<T extends Crossing>(items: T[], from: VaultAccess, to: VaultAccess | undefined, { prompts, signal, settled }: CrossingOptions<T>): Promise<Set<T>> {
  const outside = items.filter(i => !to?.service.find(i.target.path))
  // Sessions refuse everything in a locked vault but its own files, which they do not know in a vault that is unlocked.
  const locked = new Set(outside.filter(i => to?.isLocked(i.target.path)))
  for (const { source, target } of locked) if (from.containing([source.path]).length || from.within([source.path]).length) throw new BackendError('vault-failure', 'The vault is locked. Unlock it before you add files', { path: target.path })
  const names = (list: T[]) => quoted(list.map(i => ({ name: basename(i.source.path) })))
  const ask = async (message: string, more: { ok: string; other?: string; cautious?: boolean }) => {
    const answer = await prompts.ask({ kind: 'confirm', title: 'Unlocked Vault', message, cancel: 'Cancel', ...more }, signal)
    if (!answer.ok && !answer.other) throw new BackendError('canceled')
    return answer
  }
  const leaving = outside.filter(i => from.around(i.source.path) !== undefined)
  const stored = new Set(outside.filter(i => !leaving.includes(i) && !locked.has(i)))
  if (leaving.length) {
    await ask(`Files that leave a vault are stored decrypted at the new location: ${names(leaving)}. Do you want to continue?`, { ok: 'Store Decrypted', cautious: true })
    return stored
  }
  const open: T[] = []
  for (const item of stored) if (from.within([item.source.path]).length && !await settled?.(item)) open.push(item)
  if (open.length && (await ask(`An unlocked vault is about to be moved or copied: ${names(open)}. Its files can stay encrypted, or be stored decrypted at the new location.`, { ok: 'Keep Encrypted', other: 'Store Decrypted' })).other) for (const item of open) stored.delete(item)
  return stored
}
