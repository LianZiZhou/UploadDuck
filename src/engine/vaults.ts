import type { Prompts } from '../core/auth/prompts.ts'
import type { CredentialStore, Logger, OptionReader, PathRef, RemoteItem, VaultInfo, VaultService } from '../core/contracts/index.ts'
import { BackendError, toBackendError } from '../core/errors.ts'
import { basename, isDescendant } from '../core/util/paths.ts'
import type { Remote } from './tree.ts'

const SERVICE = 'Cryptomator'

export interface VaultAccessOptions {
  service: VaultService
  secrets: Pick<CredentialStore, 'getSecret' | 'setSecret'>
  options: OptionReader
  log: Logger
  /** Names the vault in the credential store. */
  account: (path: string) => string
  /** Transfers are reading the encrypted files of this vault. */
  held: (path: string) => boolean
}

/** Cryptomator vaults of one connection: detection, passphrases and what the user has decided about them. */
export class VaultAccess {
  readonly service: VaultService
  readonly #o: VaultAccessOptions
  readonly #known = new Map<string, 'locked' | 'unlocked'>()
  /** The user wants to see the encrypted files of these vaults. */
  readonly #declined = new Set<string>()
  readonly #unlocking = new Map<string, Promise<boolean>>()
  /** Folders that are being moved or copied. */
  readonly #busy = new Set<{ paths: string[] }>()

  constructor(o: VaultAccessOptions) { this.#o = o; this.service = o.service }

  /** Whether a listing shows a locked vault that should be opened without being asked to. */
  detected(directory: PathRef, items: RemoteItem[]): boolean {
    const { options } = this.#o
    if (!options.getBoolean('cryptomator.enable', true) || this.service.find(directory.path) || !this.service.detect(directory, items)) return false
    if (!this.#known.has(directory.path)) this.#known.set(directory.path, 'locked')
    if (this.#isHeld(directory.path)) return false
    return options.getBoolean('cryptomator.vault.autodetect', true) && !this.#declined.has(directory.path)
  }

  /** An unlocked vault that is `path` or lies below it: whoever copies the folder file by file gets decrypted files. */
  openWithin(path: string): boolean {
    return this.service.list().some(v => v.unlocked && (v.directory.path === path || isDescendant(v.directory.path, path)))
  }

  /** Keeps vaults in these folders locked until the returned function is called. */
  hold(paths: string[]): () => void {
    const entry = { paths }
    this.#busy.add(entry)
    return () => { this.#busy.delete(entry) }
  }
  /** Unlocked now, the rest of a running copy would be stored decrypted. */
  #isHeld(vault: string): boolean {
    return this.#o.held(vault) || [...this.#busy].some(b => b.paths.some(p => vault === p || isDescendant(vault, p)))
  }
  #requireFree(vault: string): void {
    if (this.#isHeld(vault)) throw new BackendError('locked', 'The vault is being moved or copied. Unlock it when that has finished', { path: vault })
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
    const saved = await secrets.getSecret(SERVICE, account(path))
    let problem = saved === undefined ? undefined : await attempt(saved)
    if (saved !== undefined && problem === undefined) return true
    for (;;) {
      const message = `${problem === undefined ? '' : problem + '. '}Provide your passphrase to unlock the Cryptomator Vault ${basename(path)}`
      const answer = await prompts.ask({ kind: 'text', title: 'Unlock Vault', message, secret: true, save: options.getBoolean('cryptomator.vault.keychain', false) }, remote.signal)
      if (!answer) { this.#declined.add(path); this.#known.set(path, 'locked'); return false }
      problem = await attempt(answer.value)
      if (problem !== undefined) continue
      if (answer.save) await this.#save(path, answer.value)
      return true
    }
  }

  async #save(path: string, passphrase: string): Promise<void> {
    const { secrets, account, log } = this.#o
    await secrets.setSecret(SERVICE, account(path), passphrase).catch((e: unknown) => log.warn('Cannot save the vault passphrase', { reason: toBackendError(e).message }))
  }

  #opened(path: string): void { this.#known.set(path, 'unlocked'); this.#declined.delete(path) }

  async create(remote: Remote, directory: PathRef, passphrase: string, save: boolean): Promise<VaultInfo> {
    if (!passphrase) throw new BackendError('invalid-argument', 'A vault needs a passphrase')
    this.#requireFree(directory.path)
    const format = this.#o.options.getNumber('cryptomator.vault.version', 8) === 7 ? 7 : 8
    const info = await remote.use(s => this.service.create(s, directory, passphrase, { format, signal: remote.signal }))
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

  /** A deleted or moved folder takes its vaults along. */
  forget(path: string): void {
    for (const vault of [...this.#known.keys()]) {
      if (vault !== path && !isDescendant(vault, path)) continue
      if (this.#known.get(vault) === 'unlocked') this.service.lock({ path: vault, type: 'directory' })
      this.#known.delete(vault)
      this.#declined.delete(vault)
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

  /** Unlocked vaults that hold one of `paths`. */
  containing(paths: string[]): string[] {
    return [...new Set(paths.flatMap(p => { const vault = this.service.find(p); return vault ? [vault.directory.path] : [] }))]
  }
}
