import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Credentials, Host, LoginPrompt, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { agentKeys } from './agent.ts'
import type { AgentKey } from './agent.ts'
import { expandHome } from './config.ts'
import type { SshHostConfig } from './config.ts'
import { certifiedKey, fingerprint, isCertificate, keyType, parsePrivateKey, parsePublicKey, signatureAlgorithms } from './keys.ts'
import type { KeyFile, PrivateKey } from './keys.ts'
import type { Transport } from './transport.ts'
import type { AuthFailure, AuthReply } from './userauth.ts'

export interface LoginOptions {
  host: Host
  descriptor: ProtocolDescriptor
  context: SessionContext
  config: SshHostConfig
  /** Opens a new connection. Servers allow neither another user name nor many attempts on the same one. */
  open(): Promise<Transport>
  signal?: AbortSignal
}

/** `status` of the error raised when a password is required but none is known. */
const MISSING = 'credentials-required'
const METHODS = ['publickey', 'password', 'keyboard-interactive'] as const
type Method = typeof METHODS[number]
const PROMPT_ATTEMPTS = 3

/** Connects and logs in, asking the user for whatever is missing or was rejected. */
export async function login(options: LoginOptions): Promise<Transport> {
  const { host, descriptor, context, config, signal } = options
  let credentials: Credentials = { ...await context.login.stored(host, descriptor) }
  credentials.username ||= host.username || config.user
  credentials.identityFile ||= host.identityFile
  let reason = 'No login credentials could be found.'
  let prompt = !credentials.username
  let stored = true
  for (;;) {
    if (prompt) {
      const answer = await untilAborted(context.login.prompt(host, descriptor, {
        title: credentials.username ? `Login ${credentials.username}@${host.hostname}` : `Login ${host.hostname}`, reason,
        fields: { username: { label: 'Username', ...(credentials.username && { value: credentials.username }) }, password: { label: 'Password', secret: true }, identity: true, save: true },
      }), signal)
      credentials = { ...credentials, password: undefined, ...answer, username: answer.username || credentials.username } as Credentials
      stored = false
    }
    prompt = true
    if (!credentials.username) { reason = 'Enter a user name.'; continue }
    const transport = await options.open()
    const onAbort = () => void transport.close()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      await new Authentication(options, transport, credentials).run()
      await context.login.succeeded(host, descriptor, credentials)
      return transport
    } catch (e) {
      await transport.close()
      throwIfAborted(signal)
      const error = toBackendError(e)
      if (error.code !== 'login-failure') throw error
      if (stored && error.status !== MISSING) await context.login.rejected?.(host, descriptor)
      reason = error.message
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** A key to offer. Several sources may be able to sign for it. */
interface Identity { blob: Buffer; name: string; sign: ((data: Buffer, algorithm: string) => Promise<Buffer>)[] }
/** A key selected in the bookmark or the configuration. */
interface SelectedKey { path: string; file?: KeyFile; publicKey?: Buffer; certificates: Buffer[] }

/** One pass through the authentication methods on one connection. */
class Authentication {
  readonly #o: LoginOptions
  readonly #transport: Transport
  readonly #credentials: Credentials
  readonly #user: string
  /** Explains to the user why keys were not used. */
  readonly #notes: string[] = []
  readonly #identities: AsyncGenerator<Identity>
  readonly #explicitKey: boolean
  #offered: string[] = []
  #attempts = 0

  constructor(options: LoginOptions, transport: Transport, credentials: Credentials) {
    this.#o = options
    this.#transport = transport
    this.#credentials = credentials
    this.#user = credentials.username!
    this.#explicitKey = !!credentials.identityFile
    this.#identities = this.#listIdentities()
  }

  async run(): Promise<void> {
    const { auth } = this.#transport
    const { context } = this.#o
    const steps: Record<Method, () => Promise<AuthReply | undefined>> = { publickey: () => this.#publicKey(), password: () => this.#password(), 'keyboard-interactive': () => this.#interactive() }
    const exhausted = new Set<Method>()
    try {
      // Reveals the available methods, and suffices for servers without authentication.
      let reply: AuthReply | undefined = await auth.none(this.#user)
      for (;;) {
        if (reply?.kind === 'success') return
        if (reply?.kind === 'failure') {
          if (reply.methods.length) this.#offered = reply.methods
          if (reply.partial) { exhausted.clear(); context.transcript('info', `Further authentication is required: ${reply.methods.join(', ')}`) }
        }
        const method = this.#order().find(m => this.#offered.includes(m) && !exhausted.has(m))
        if (!method) throw this.#rejected()
        reply = await steps[method]()
        if (reply?.kind === 'failure' && !reply.partial) this.#attempts++
        // Keys are offered one by one; the other methods get one attempt.
        if (reply === undefined || method !== 'publickey') exhausted.add(method)
      }
    } catch (e) {
      const error = toBackendError(e)
      if (error.code === 'connection-lost' && this.#attempts > 0) throw new BackendError('login-failure', `The server closed the connection after ${this.#attempts} failed login attempts.`, { cause: e })
      throw error
    } finally {
      await this.#identities.return(undefined)
    }
  }

  /** A known password comes first, as many keys may exceed the attempts that the server allows. */
  #order(): Method[] {
    const usual: Method[] = this.#credentials.password !== undefined && !this.#explicitKey ? ['password', 'keyboard-interactive', 'publickey'] : [...METHODS]
    const preferred = (this.#o.config.preferredAuthentications ?? []).filter((m): m is Method => (METHODS as readonly string[]).includes(m))
    return [...new Set([...preferred, ...usual])]
  }

  #rejected(): BackendError {
    const supported = this.#offered.some(m => (METHODS as readonly string[]).includes(m))
    const message = supported ? `The login of ${this.#user} was rejected.` : `The server only accepts the login methods ${this.#offered.join(', ') || '(none)'}, which are not supported.`
    return new BackendError(supported ? 'login-failure' : 'unsupported', [message, ...this.#notes].join('\n'))
  }

  // ---- password
  async #password(): Promise<AuthReply> {
    const { auth } = this.#transport
    const credentials = this.#credentials
    if (credentials.password === undefined) throw new BackendError('login-failure', [`A password is required for ${this.#user}.`, ...this.#notes].join('\n'), { status: MISSING })
    this.#o.context.transcript('info', 'Trying the password')
    let reply = await auth.password(this.#user, credentials.password)
    while (reply.kind === 'password-change') {
      const answer = await this.#ask({ title: 'The password has expired', reason: reply.prompt || 'The server requires a new password.', fields: { password: { label: 'New password', secret: true }, save: true } })
      const replacement = answer.password ?? ''
      reply = await auth.password(this.#user, credentials.password, replacement)
      if (reply.kind === 'success' || (reply.kind === 'failure' && reply.partial)) this.#remember({ password: replacement }, answer)
    }
    return reply
  }

  // ---- keyboard-interactive
  async #interactive(): Promise<AuthReply> {
    const { auth } = this.#transport
    const credentials = this.#credentials
    for (let round = 1; ; round++) {
      let known = credentials.password
      let typed: 'password' | 'code' | undefined
      this.#o.context.transcript('info', 'Trying keyboard-interactive')
      let reply = await auth.interactive(this.#user)
      while (reply.kind === 'prompts') {
        const answers: string[] = []
        for (const { prompt, echo } of reply.prompts) {
          const password = !echo && !CODE.test(prompt)
          if (password && known !== undefined) { answers.push(known); known = undefined; continue }
          const answer = await this.#ask({
            title: reply.name || `Login ${this.#user}@${this.#o.host.hostname}`,
            reason: [round > 1 ? 'The login was rejected. Try again.' : '', reply.instruction.trim() || (password ? '' : 'The server asks for additional information.')].filter(Boolean).join('\n'),
            fields: { password: { label: prompt.trim().replace(/:$/, '') || 'Answer', secret: !echo }, ...(password && { save: true }) },
          })
          const text = answer.password ?? ''
          if (password) this.#remember({ password: text }, answer)
          typed = password ? 'password' : 'code'
          answers.push(text)
        }
        reply = await auth.answer(answers)
      }
      if (reply.kind !== 'failure' || reply.partial || !typed || round === PROMPT_ATTEMPTS || !reply.methods.includes('keyboard-interactive')) return reply
      if (typed === 'password') delete credentials.password
      this.#attempts++
    }
  }

  #ask(prompt: LoginPrompt): Promise<Credentials> { return untilAborted(this.#o.context.login.prompt(this.#o.host, this.#o.descriptor, prompt), this.#o.signal) }
  #remember(secret: Credentials, answer: Credentials): void {
    Object.assign(this.#credentials, secret, answer.save !== undefined && { save: answer.save })
  }

  // ---- publickey
  async #publicKey(): Promise<AuthReply | undefined> {
    const { auth } = this.#transport
    const { transcript } = this.#o.context
    const { value: identity, done } = await this.#identities.next()
    if (done) return undefined
    const { blob, name } = identity
    let reply: AuthReply = { kind: 'failure', methods: this.#offered, partial: false } satisfies AuthFailure
    for (const algorithm of signatureAlgorithms(blob, auth.algorithms)) {
      transcript('info', `Offering the key ${name} (${algorithm} ${fingerprint(blob)})`)
      reply = await auth.offerKey(this.#user, algorithm, blob)
      if (reply.kind !== 'key-accepted') { if (reply.kind === 'failure') continue; return reply }
      for (const sign of identity.sign) {
        let refused: unknown
        reply = await auth.publicKey(this.#user, algorithm, blob, data => sign(data, algorithm).catch(e => { refused = e; throw e })).catch((e: unknown): AuthReply => {
          if (!refused || isCanceled(e) || this.#o.signal?.aborted) throw e
          this.#note(`${name}: ${toBackendError(e).message}`)
          return { kind: 'failure', methods: this.#offered, partial: false }
        })
        if (!refused) return reply
      }
      return reply
    }
    return reply
  }

  #note(text: string): void {
    this.#notes.push(text)
    this.#o.context.transcript('info', text)
  }

  /** Selected keys first, those held by the agent without asking for a passphrase; then the other keys of the agent. */
  async *#listIdentities(): AsyncGenerator<Identity, undefined> {
    const { context, config, signal } = this.#o
    const selected = await this.#selectedKeys()
    const inAgent = context.options.getBoolean('ssh.authentication.agent.enable', true) ? await agentKeys(config.identityAgent, signal) : []
    const offered = new Set<AgentKey>()
    let matched = false
    for (const key of selected) {
      const holders = inAgent.filter(k => key.publicKey?.equals(plainKey(k.blob)))
      const fromFile = key.file && [async (data: Buffer, algorithm: string) => (await this.#unlock(key.file!, key.path)).sign(data, algorithm)]
      // Only the private half tells which key it is.
      if (key.file && !key.publicKey) key.publicKey = (await this.#unlock(key.file, key.path)).publicKey
      if (!key.publicKey) continue
      const fromAgent = holders.map(k => (data: Buffer, algorithm: string) => k.sign(data, algorithm, signal))
      if (fromAgent.length) matched = true
      else if (!fromFile) this.#note(`The private key for ${key.path} is not available in an SSH agent.`)
      const sign = [...fromAgent, ...fromFile ?? []]
      const blobs = [...key.certificates, ...holders.map(k => k.blob).sort((a, b) => Number(isCertificate(b)) - Number(isCertificate(a))), key.publicKey]
      for (const holder of holders) offered.add(holder)
      if (sign.length) for (const blob of blobs.filter((b, i) => blobs.findIndex(other => other.equals(b)) === i)) yield { blob, name: key.path, sign }
    }
    if (config.identitiesOnly || matched) return
    for (const key of inAgent) if (!offered.has(key)) yield { blob: key.blob, name: key.comment || keyType(key.blob), sign: [(data, algorithm) => key.sign(data, algorithm, signal)] }
  }

  async #selectedKeys(): Promise<SelectedKey[]> {
    const { config, context } = this.#o
    const explicit = this.#credentials.identityFile
    const paths = [...explicit ? [expandHome(explicit)] : [], ...!explicit || config.identitiesOnly ? config.identityFiles : []]
    if (!paths.length && context.options.getBoolean('ssh.authentication.publickey.default.enable', false)) paths.push(...DEFAULT_KEYS.map(n => join(homedir(), '.ssh', n)).filter(p => existsSync(p)))
    const configured = (await Promise.all(config.certificateFiles.map(readPublicKey))).filter(b => b !== undefined)
    const keys: SelectedKey[] = []
    for (const path of new Set(paths)) {
      try {
        keys.push(await loadKey(path, configured))
      } catch (e) {
        const missing = (e as { code?: string }).code === 'ENOENT'
        this.#note(missing ? `The private key file ${path} does not exist.` : `The private key file ${path} cannot be used: ${toBackendError(e).message}`)
      }
    }
    return keys
  }

  async #unlock(file: KeyFile, path: string): Promise<PrivateKey> {
    if (!file.encrypted) return file.unlock()
    let passphrase = this.#credentials.identityPassphrase
    let reason = `Enter the passphrase for the private key file ${path}.`
    for (let attempt = 0; ; attempt++) {
      if (passphrase !== undefined) {
        try { return file.unlock(passphrase) } catch (e) { if (toBackendError(e).code !== 'login-failure' || attempt === PROMPT_ATTEMPTS) throw e; reason = `The passphrase for the private key file ${path} is wrong. Try again.` }
      }
      const answer = await this.#ask({ title: 'Private key password protected', reason, fields: { password: { label: 'Passphrase', secret: true }, save: true } })
      passphrase = answer.password ?? answer.identityPassphrase ?? ''
      this.#remember({ identityPassphrase: passphrase }, answer)
    }
  }
}

/** Prompts for one-time codes and the like, which must not be answered with the password. */
const CODE = /code|token|otp|one.?time|verif|\bpin\b|duo|2fa|factor|authenticator|yubikey|challenge/i
const DEFAULT_KEYS = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_dsa']

const plainKey = (blob: Buffer): Buffer => isCertificate(blob) ? certifiedKey(blob) : blob
const readPublicKey = async (path: string): Promise<Buffer | undefined> => parsePublicKey(await readFile(path, 'utf8').catch(() => ''))

/** Prompts cannot be withdrawn, but nobody has to wait for them. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BackendError('canceled'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Reads a private key, or a public key that names a key of the agent, with the certificates next to it. */
async function loadKey(path: string, configured: Buffer[]): Promise<SelectedKey> {
  const text = await readFile(path, 'utf8')
  const base = path.replace(/(-cert)?\.pub$/, '')
  let file = parsePrivateKey(text)
  const named = file ? undefined : parsePublicKey(text)
  if (!file && !named) throw new BackendError('invalid-argument', 'the format is unknown')
  if (named && base !== path) file = parsePrivateKey(await readFile(base, 'utf8').catch(() => ''))
  const beside = [await readPublicKey(`${base}-cert.pub`), await readPublicKey(`${base}.pub`), named].filter(b => b !== undefined)
  const publicKey = file?.publicKey ?? [named, ...beside].filter(b => b !== undefined).map(plainKey)[0]
  const certificates = [...beside, ...configured].filter(b => isCertificate(b) && (!publicKey || certifiedKey(b).equals(publicKey)))
  return { path, certificates, ...(file && { file }), ...(publicKey && { publicKey }) }
}
