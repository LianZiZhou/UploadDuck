import type { Prompts } from '../core/auth/prompts.ts'
import type { CredentialStore, Logger, OptionReader, PathRef, RemoteItem, Session, VaultInfo, VaultService } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { basename, isDescendant } from '../core/util/paths.ts'
import { quoted } from './context.ts'
import type { Remote } from './tree.ts'

const SERVICE = 'Cryptomator'

export interface VaultAccessOptions {
  service: VaultService
  secrets: Pick<CredentialStore, 'getSecret' | 'setSecret'>
  options: OptionReader
  log: Logger
  /** Names the vault in the credential store. */
  account: (path: string) => string
  /** Transfers rely on this vault to stay locked. */
  held?: (path: string) => boolean
}

/** Cryptomator vaults of one connection: detection, passphrases and what the user has decided about them. */
export class VaultAccess {
  readonly service: VaultService
  readonly #o: VaultAccessOptions
  readonly #known = new Map<string, 'locked' | 'unlocked'>()
  /** The user wants to see the encrypted files of these vaults. */
  readonly #declined = new Set<string>()
  readonly #unlocking = new Map<string, Promise<boolean>>()

  constructor(o: VaultAccessOptions) { this.#o = o; this.service = o.service }

  /** Whether a listing shows a locked vault that should be opened without being asked to. */
  detected(directory: PathRef, items: RemoteItem[]): boolean {
    const { options, held } = this.#o
    if (!options.getBoolean('cryptomator.enable', true) || this.service.find(directory.path) || !this.service.detect(directory, items)) return false
    if (!this.#known.has(directory.path)) this.#known.set(directory.path, 'locked')
    if (held?.(directory.path)) return false
    return options.getBoolean('cryptomator.vault.autodetect', true) && !this.#declined.has(directory.path)
  }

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
        await remote.use(s => this.service.unlock(s, directory, passphrase, remote.signal))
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
      const message = `${problem === undefined ? '' : problem + '. '}Provide your passphrase to unlock the Cryptomator Vault ${basename(path)}`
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

  #opened(path: string): void { this.#known.set(path, 'unlocked'); this.#declined.delete(path) }

  async create(remote: Remote, directory: PathRef, passphrase: string, save: boolean): Promise<VaultInfo> {
    if (!passphrase) throw new BackendError('invalid-argument', 'A vault needs a passphrase')
    this.#requireFree(directory.path)
    const format = this.#o.options.getNumber('cryptomator.vault.version', 8) === 7 ? 7 : 8
    const info = await remote.use(s => this.service.create(s, directory, passphrase, { format, signal: remote.signal }), { retries: 0 })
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

  /** Marks the folders that are vaults for the browser. */
  mark(items: RemoteItem[]): RemoteItem[] {
    if (!this.#known.size) return items
    return items.map(item => {
      const vault = this.#known.get(item.path)
      return vault ? { ...item, attributes: { ...item.attributes, custom: { ...item.attributes.custom, vault } } } : item
    })
  }
}

/** Turns the `use` of a pool or task into one whose sessions show all vaults as they are stored, even unlocked ones. */
export function asStored<O>(service: Pick<VaultService, 'unwrap'>, use: <T>(fn: (session: Session) => Promise<T>, options?: O) => Promise<T>): <T>(fn: (session: Session) => Promise<T>, options?: O) => Promise<T> {
  return (fn, options) => use(session => fn(service.unwrap(session)), options)
}

/**
 * A session for files that belong to a vault. `check` throws when the vault is not open anymore. That is found out before every
 * single call, because a file would be stored in the clear then, and after it, because a vault that was moved meanwhile does
 * not have the file.
 */
export function whileOpen(session: Session, check: () => void): Session {
  const guarded = <T extends object>(target: T): T => new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key, t) as unknown
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          check()
          const result = (value as (...a: unknown[]) => unknown).apply(t, args)
          return result instanceof Promise ? result.then(r => { check(); return r as unknown }) : result
        }
      }
      return value && typeof value === 'object' && !Array.isArray(value) ? guarded(value) : value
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
