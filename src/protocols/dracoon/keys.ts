import type { KeyObject } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import type { Credentials, Host, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { Mutex, throwIfAborted } from '../../core/util/async.ts'
import type { MissingKeys } from './api.ts'
import { decryptFileKey, decryptPrivateKey, encryptFileKey, generateUserKeyPair, isKeyPairVersion, keyPairOf } from './crypto.ts'
import type { EncryptedKey, FileKey, KeyPairContainer, KeyPairVersion, PublicKeyContainer } from './crypto.ts'
import { isMissing } from './nodes.ts'

/** Unlocked keys of an account, shared by all its sessions so that the password is asked for once. */
interface Vault {
  sessions: number
  keys: Map<KeyPairVersion, KeyObject>
  password?: string
  lock: Mutex
  /** File keys of running uploads by upload id. The parts of a file may be sent by several sessions. */
  uploads: Map<string, FileKey>
}
const vaults = new Map<string, Vault>()

/** Character classes of password policies. */
const CHARACTERS: Record<string, { label: string; pattern: RegExp }> = {
  alpha: { label: 'Letters', pattern: /[a-z]/i }, uppercase: { label: 'Uppercase letters', pattern: /[A-Z]/ }, lowercase: { label: 'Lowercase letters', pattern: /[a-z]/ },
  numeric: { label: 'Digits', pattern: /\d/ }, special: { label: 'Special characters', pattern: /[!"#$%()*+,\-./:;=?@[\\\]^_{|}~]/ },
}
/** Limit of the API for missing file keys. */
const BATCH = 100

/** Key pairs of the account, and the keys of encrypted files. */
export class KeyRing {
  readonly #http: HttpClient
  readonly #context: SessionContext
  readonly #host: Host
  readonly #descriptor: ProtocolDescriptor
  readonly #vaultId: string
  readonly #vault: Vault
  readonly #closed = new AbortController()
  /** Rooms served in the background, `undefined` when finished. */
  readonly #tasks = new Map<number, Promise<void> | undefined>()
  #pairs: Promise<KeyPairContainer[]> | undefined

  constructor(http: HttpClient, host: Host, descriptor: ProtocolDescriptor, server: string, userName: string) {
    this.#http = http
    this.#context = http.context
    this.#descriptor = descriptor
    // Keeps the decryption password apart from the password of the account.
    const { identityFile: _key, clientCertificate: _certificate, ...plain } = host
    this.#host = { ...plain, username: `Triple-Crypt ${userName}` }
    this.#vaultId = `${server} ${userName}`
    this.#vault = vaults.get(this.#vaultId) ?? { sessions: 0, keys: new Map(), lock: new Mutex(), uploads: new Map() }
    this.#vault.sessions++
    vaults.set(this.#vaultId, this.#vault)
  }

  /** Forgets the unlocked keys with the last session. */
  async close(): Promise<void> {
    if (this.#closed.signal.aborted) return
    this.#closed.abort()
    if (--this.#vault.sessions === 0) vaults.delete(this.#vaultId)
    await Promise.all(this.#tasks.values())
  }

  // ---- key pairs of the account

  /** Shared by all operations, so none of them may cancel it. */
  async #load(): Promise<KeyPairContainer[]> {
    const get = <T>(url: string) => this.#http.json<T>({ url, signal: this.#closed.signal }).catch(e => { if (isMissing(e)) return undefined; throw e })
    // Servers before RSA-4096 know a single key pair only.
    const pairs = await get<KeyPairContainer[]>('/user/account/keypairs') ?? [await get<KeyPairContainer>('/user/account/keypair')]
    return pairs.filter((p): p is KeyPairContainer => p !== undefined && isKeyPairVersion(p.publicKeyContainer.version))
  }

  async #keyPairs(signal?: AbortSignal): Promise<KeyPairContainer[]> {
    throwIfAborted(signal)
    const pairs = this.#pairs ??= this.#load()
    try {
      const found = await pairs
      throwIfAborted(signal)
      if (!found.length) this.#pairs = undefined
      return found
    } catch (e) { if (!signal?.aborted) this.#pairs = undefined; throw e }
  }

  /** Algorithm for new key pairs. */
  async newVersion(signal?: AbortSignal): Promise<KeyPairVersion> {
    try {
      const { keyPairAlgorithms } = await this.#http.json<{ keyPairAlgorithms: { version: string; status: string }[] }>({ url: '/config/info/policies/algorithms', ...(signal && { signal }) })
      const known = keyPairAlgorithms.filter(a => isKeyPairVersion(a.version))
      return (known.find(a => a.status === 'REQUIRED') ?? known[0])?.version as KeyPairVersion | undefined ?? 'RSA-4096'
    } catch (e) { if (isMissing(e)) return 'A'; throw e }
  }

  /** Tells what is wrong with a new decryption password. Only clients can check it, since the server never sees it. */
  async checkPassword(password: string, signal?: AbortSignal): Promise<string | undefined> {
    interface Policy { minLength?: number; characterRules?: { mustContainCharacters: string[]; numberOfCharacteristicsToEnforce: number } }
    const { encryptionPasswordPolicies: policy } = await this.#http.json<{ encryptionPasswordPolicies?: Policy }>({ url: '/config/info/policies/passwords', ...(signal && { signal }) })
      .catch(e => { if (isMissing(e)) return {} as { encryptionPasswordPolicies?: Policy }; throw e })
    const minimum = Math.max(1, policy?.minLength ?? 1)
    if (password.length < minimum) return `The password must have at least ${minimum} characters.`
    const { mustContainCharacters = [], numberOfCharacteristicsToEnforce: required = 0 } = policy?.characterRules ?? {}
    const demanded = mustContainCharacters.includes('all') ? ['uppercase', 'lowercase', 'numeric', 'special'] : mustContainCharacters.filter(c => c in CHARACTERS)
    const missing = demanded.filter(c => !CHARACTERS[c]!.pattern.test(password))
    const count = Math.min(required, demanded.length)
    if (demanded.length - missing.length >= count) return undefined
    const rule = count === demanded.length ? 'The password must contain all of these kinds of characters:' : `The password must contain ${count} of these kinds of characters:`
    // One text on each line, so that the interface can translate them.
    return [rule, ...demanded.map(c => CHARACTERS[c]!.label)].join('\n')
  }

  /** Key for the own copy of file keys. Offers to create a key pair for accounts without one. */
  async publicKey(signal?: AbortSignal): Promise<PublicKeyContainer> {
    const best = (pairs: KeyPairContainer[]) => (pairs.find(p => p.publicKeyContainer.version === 'RSA-4096') ?? pairs[0])?.publicKeyContainer
    return best(await this.#keyPairs(signal)) ?? await this.#vault.lock.run(async () => best(await this.#keyPairs(signal)) ?? await this.#createKeyPair(signal))
  }

  async #createKeyPair(signal?: AbortSignal): Promise<PublicKeyContainer> {
    const first = 'Your account has no key for encrypted data rooms yet. Choose a decryption password. It cannot be recovered when you forget it.'
    for (let reason = first; ;) {
      const { password } = await this.#prompt('Set Decryption Password', reason, false)
      throwIfAborted(signal)
      const problem = await this.checkPassword(password ?? '', signal)
      if (problem) { reason = `${problem}\n${first}`; continue }
      const repeated = await this.#prompt('Set Decryption Password', 'Repeat the decryption password.', true)
      throwIfAborted(signal)
      if (!password || repeated.password !== password) { reason = 'The passwords do not match.\n' + first; continue }
      const pair = await generateUserKeyPair(await this.newVersion(signal), password)
      await this.#http.send({ method: 'POST', url: '/user/account/keypair', json: pair, retries: 0, ...(signal && { signal }) })
      this.#pairs = undefined
      this.#vault.password = password
      await this.#context.login.succeeded(this.#host, this.#descriptor, { ...repeated, username: this.#host.username! })
      return pair.publicKeyContainer
    }
  }

  #prompt(title: string, reason: string, save: boolean): Promise<Credentials> {
    return this.#context.login.prompt(this.#host, this.#descriptor, { title, reason, fields: { password: { label: 'Decryption password', secret: true }, ...(save && { save }) } })
  }

  async #privateKey(version: KeyPairVersion, signal?: AbortSignal): Promise<KeyObject> {
    const { keys, lock } = this.#vault
    return keys.get(version) ?? lock.run(async () => {
      const unlocked = keys.get(version)
      if (unlocked) return unlocked
      const pair = (await this.#keyPairs(signal)).find(p => p.privateKeyContainer.version === version)
      if (!pair) throw new BackendError('access-denied', 'The file is encrypted for a key pair that your account does not have anymore.')
      const { login } = this.#context
      const open = async (credentials: Credentials): Promise<KeyObject | undefined> => {
        if (!credentials.password) return undefined
        try {
          const key = await decryptPrivateKey(pair.privateKeyContainer, credentials.password)
          this.#vault.password = credentials.password
          keys.set(version, key)
          return key
        } catch (e) { if (e instanceof BackendError && e.code === 'login-failure') return undefined; throw e }
      }
      const known = this.#vault.password !== undefined && await open({ password: this.#vault.password })
      if (known) return known
      const stored = await login.stored(this.#host, this.#descriptor)
      const key = await open(stored)
      if (key) return key
      if (stored.password) await login.rejected?.(this.#host, this.#descriptor)
      for (let reason = 'Enter your decryption password to open encrypted data rooms.'; ; reason = 'The decryption password is wrong.') {
        throwIfAborted(signal)
        const entered = await this.#prompt('Decryption Password', reason, true)
        const key = await open(entered)
        if (key) { await login.succeeded(this.#host, this.#descriptor, { ...entered, username: this.#host.username! }); return key }
      }
    })
  }

  // ---- file keys

  /** Decrypts a file key that was encrypted for this account. */
  async open(encrypted: EncryptedKey, signal?: AbortSignal): Promise<FileKey> {
    const version = keyPairOf(encrypted.version)
    if (!version) throw new BackendError('unsupported', `Unknown file key algorithm ${encrypted.version}`)
    return decryptFileKey(encrypted, await this.#privateKey(version, signal))
  }

  #unlocked(encrypted: EncryptedKey): KeyObject | undefined {
    const version = keyPairOf(encrypted.version)
    return version && this.#vault.keys.get(version)
  }

  /** Remembers the key of an upload. The returned form can be stored, as only this account can open it. */
  async startUpload(uploadId: string, key: FileKey, signal?: AbortSignal): Promise<string> {
    const stored = JSON.stringify(encryptFileKey(key, await this.publicKey(signal)))
    this.#vault.uploads.set(uploadId, key)
    return stored
  }
  async uploadKey(uploadId: string, stored: string, signal?: AbortSignal): Promise<FileKey> {
    const known = this.#vault.uploads.get(uploadId)
    if (known) return known
    const key = await this.open(JSON.parse(stored) as EncryptedKey, signal)
    this.#vault.uploads.set(uploadId, key)
    return key
  }
  endUpload(uploadId: string): void { this.#vault.uploads.delete(uploadId) }

  /** The file key as it is stored for this account. */
  encryptedKey(fileId: number, signal?: AbortSignal): Promise<EncryptedKey> {
    return this.#http.json<EncryptedKey>({ url: `/nodes/files/${fileId}/user_file_key`, ...(signal && { signal }) })
  }
  async fileKey(fileId: number, signal?: AbortSignal): Promise<FileKey> { return this.open(await this.encryptedKey(fileId, signal), signal) }

  /**
   * Encrypts file keys for all users that can access the files but have no key yet. The server names them.
   * Without `known` it needs the file key of this account, and handles only what the unlocked private keys can open.
   */
  async distribute(query: { file_id: number } | { room_id: number }, known?: FileKey, signal?: AbortSignal, limit = 10_000): Promise<void> {
    // Entries that cannot be handled stay in the list of the server.
    for (let skipped = 0, seen = 0; seen < limit;) {
      const { items = [], users = [], files = [], range } = await this.#http.json<MissingKeys>({ url: '/nodes/missingFileKeys', query: { ...query, offset: skipped, limit: BATCH }, ...(signal && { signal }) })
      if (!items.length) return
      const opened = new Map<number, FileKey | undefined>()
      const keys: { fileId: number; userId: number; fileKey: EncryptedKey }[] = []
      let handled = 0
      for (const { userId, fileId } of items) {
        throwIfAborted(signal)
        if (!opened.has(fileId)) {
          const own = known ? undefined : files.find(f => f.id === fileId && this.#unlocked(f.fileKeyContainer))
          opened.set(fileId, known ?? (own && decryptFileKey(own.fileKeyContainer, this.#unlocked(own.fileKeyContainer)!)))
        }
        const key = opened.get(fileId)
        const before = keys.length
        for (const user of users) {
          if (user.id !== userId || !key?.tag) continue
          // One damaged public key must not keep the others from getting their file key.
          try { keys.push({ fileId, userId, fileKey: encryptFileKey(key, user.publicKeyContainer) }) } catch (e) { this.#context.log.warn('Cannot encrypt a file key', { userId, reason: toBackendError(e).message }) }
        }
        if (keys.length > before) handled++
        await setImmediate()
      }
      if (keys.length) await this.#http.send({ method: 'POST', url: '/nodes/files/keys', json: { items: keys }, ...(signal && { signal }) })
      // The total is not exact, but a page that is not full is the last one.
      if (items.length < BATCH && (range?.total ?? 0) <= skipped + items.length) return
      skipped += items.length - handled
      seen += items.length
    }
  }

  /** Helps other users of a data room, once per session unless `again`, and only when the private key is unlocked anyway. */
  distributeInBackground(roomId: number, again = false): void {
    if ((this.#tasks.has(roomId) && (!again || this.#tasks.get(roomId))) || !this.#vault.keys.size || this.#closed.signal.aborted) return
    this.#tasks.set(roomId, this.distribute({ room_id: roomId }, undefined, this.#closed.signal, 1000)
      .catch(e => this.#context.log.debug('Missing file keys were not created', { reason: toBackendError(e).message }))
      .then(() => { this.#tasks.set(roomId, undefined) }))
  }
}