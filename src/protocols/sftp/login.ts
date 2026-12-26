import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Credentials, Host, LoginPrompt, ProtocolDescriptor, SessionContext } from '../../core/contracts/index.ts'
import { BackendError, isCanceled, toBackendError } from '../../core/errors.ts'
import { createInitiator, ticketStatus } from '../../core/kerberos/index.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { agentKeys } from './agent.ts'
import type { AgentKey } from './agent.ts'
import { expandHome } from './config.ts'
import type { SshHostConfig } from './config.ts'
import { certifiedKey, fingerprint, isCertificate, keyType, parsePublicKey, plainAlgorithm, readKeyFile, signatureAlgorithms } from './keys.ts'
import type { KeyFile, PrivateKey } from './keys.ts'
import type { Transport } from './transport.ts'
import type { AuthFailure, AuthReply } from './userauth.ts'
import { printable } from './wire.ts'

export interface LoginOptions {
  host: Host
  descriptor: ProtocolDescriptor
  context: SessionContext
  config: SshHostConfig
  /** Address behind the name in the bookmark. */
  server: { hostname: string; port: number }
  legacy: Legacy
  /** Opens a new connection. Servers allow neither another user name nor many attempts on the same one. */
  open(): Promise<Transport>
  signal?: AbortSignal
}

/** Whether the user allows outdated algorithms for this server. */
export interface Legacy { readonly accepted: boolean; ask(): Promise<boolean> }

/** `status` of the error raised when a password is required but none is known. */
const MISSING = 'credentials-required'
const METHODS = ['publickey', 'gssapi-with-mic', 'password', 'keyboard-interactive'] as const
type Method = typeof METHODS[number]
const PROMPT_ATTEMPTS = 3
/** No server combines so many methods. */
const MAX_STEPS = 10
/**
 * Accounts whose password works with the password method, although keyboard-interactive has refused it. A refusal alone proves
 * nothing: the password may be wrong, and accounts with a second factor are refused by the password method.
 */
const passwordFirst = new Set<string>()

/** Connects and logs in, asking the user for whatever is missing or was rejected. */
export async function login(options: LoginOptions): Promise<Transport> {
  const { host, descriptor, context, config, signal } = options
  // Passwords are filed by user name.
  const account: Host = host.username || !config.user ? host : { ...host, username: config.user }
  let credentials: Credentials = { ...await context.login.stored(account, descriptor) }
  credentials.username ||= account.username
  credentials.identityFile ||= host.identityFile
  let reason = 'No login credentials could be found.'
  let prompt = !credentials.username
  let stored = true
  let again = false
  /** Password that keyboard-interactive has refused. Who enters it once more is sure that it is right. */
  let refused: string | undefined
  for (;;) {
    if (prompt) {
      const answer = await untilAborted(context.login.prompt(account, descriptor, {
        title: loginTitle(host, credentials.username), reason,
        fields: { username: { label: 'Username', ...(credentials.username && { value: credentials.username }) }, password: { label: 'Password', secret: true }, identity: true, save: true },
      }), signal)
      credentials = { ...credentials, password: undefined, ...answer, username: answer.username || credentials.username } as Credentials
      stored = false
    }
    prompt = true
    if (!credentials.username) { reason = 'Enter a user name.'; continue }
    const transport = await options.open()
    const authentication = new Authentication(options, transport, credentials, refused)
    const onAbort = () => void transport.close()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      await authentication.run()
      await context.login.succeeded(host, descriptor, credentials)
      return transport
    } catch (e) {
      await transport.close()
      throwIfAborted(signal)
      const error = toBackendError(e)
      // Servers give up while the user is still looking for the answer. It is known now.
      if (error.code === 'connection-lost' && authentication.asked && !again) { again = true; prompt = false; continue }
      if (error.code !== 'login-failure') throw error
      refused = authentication.refusedInteractively
      if (stored && authentication.passwordRefused) await context.login.rejected?.(account, descriptor)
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
  readonly #account: string
  /** Refused by keyboard-interactive in the attempt before this one. */
  readonly #refusedBefore: string | undefined
  #offered: string[] = []
  #attempts = 0
  /** The user has a Kerberos ticket. */
  #ticket = false
  /** Methods that have sent the known password. */
  readonly #sent = new Set<Method>()
  /** Sending the password with another method would only bring the account closer to being locked. */
  #refused = false
  /** The server has refused the password itself, and not a code that was asked for together with it. */
  passwordRefused = false
  /** The password, when it was keyboard-interactive that has refused it. */
  refusedInteractively: string | undefined
  #sha1Allowed: boolean | undefined
  /** The user was asked something during the login. */
  asked = false

  constructor(options: LoginOptions, transport: Transport, credentials: Credentials, refusedBefore: string | undefined) {
    this.#o = options
    this.#transport = transport
    this.#credentials = credentials
    this.#user = credentials.username!
    this.#explicitKey = !!credentials.identityFile
    this.#account = JSON.stringify([options.server, credentials.username])
    this.#refusedBefore = refusedBefore
    this.#identities = this.#listIdentities()
  }

  async run(): Promise<void> {
    const { auth } = this.#transport
    const { context } = this.#o
    const methods: Record<Method, () => Promise<AuthReply | undefined>> = { publickey: () => this.#publicKey(), 'gssapi-with-mic': () => this.#kerberos(), password: () => this.#password(), 'keyboard-interactive': () => this.#interactive() }
    const exhausted = new Set<Method>()
    let steps = 0
    try {
      // Reveals the available methods, and suffices for servers without authentication.
      let reply: AuthReply | undefined = await auth.none(this.#user)
      for (;;) {
        if (reply?.kind === 'success') return
        if (reply?.kind === 'failure') {
          if (reply.methods.length) this.#offered = reply.methods
          if (reply.partial) {
            if (++steps > MAX_STEPS) throw new BackendError('interoperability', 'The server asks for more and more authentication')
            exhausted.clear()
            context.transcript('info', `Further authentication is required: ${printable(reply.methods.join(', '))}`)
          }
        }
        const method = this.#order().find(m => this.#offered.includes(m) && !exhausted.has(m))
        if (!method) throw this.#rejected()
        reply = await methods[method]()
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

  /**
   * A known password comes first, as many keys may exceed the attempts that the server allows. Keyboard-interactive can ask
   * for a password and a code in one go, where the password method would only cause a failed attempt.
   */
  #order(): Method[] {
    const { password } = this.#credentials
    const known = password !== undefined
    const passwords: Method[] = known && password !== this.#refusedBefore && !passwordFirst.has(this.#account) ? ['keyboard-interactive', 'password'] : ['password', 'keyboard-interactive']
    const usual: Method[] = !known ? ['publickey', 'gssapi-with-mic', ...passwords]
      : [...this.#explicitKey ? ['publickey', ...passwords] as const : [...passwords, 'publickey'] as const, 'gssapi-with-mic']
    const preferred = (this.#o.config.preferredAuthentications ?? []).filter((m): m is Method => (METHODS as readonly string[]).includes(m))
    return [...new Set([...preferred, ...usual])]
  }

  #rejected(): BackendError {
    // Another user name or password does not help when the server insists on a ticket.
    const supported = this.#offered.some(m => (METHODS as readonly string[]).includes(m) && (m !== 'gssapi-with-mic' || this.#ticket))
    const message = supported ? `The login of ${this.#user} was rejected.` : `The server only accepts the login methods ${printable(this.#offered.join(', ')) || '(none)'}, which are not supported.`
    return new BackendError(supported ? 'login-failure' : 'unsupported', [message, ...this.#notes].join('\n'))
  }

  // ---- gssapi-with-mic
  async #kerberos(): Promise<AuthReply | undefined> {
    const { context, host, server, signal } = this.#o
    if (!context.options.getBoolean('ssh.authentication.gssapi.enable', true)) return undefined
    const service = `host@${server.hostname}`
    const cache = expandHome(context.options.getString('ssh.authentication.gssapi.ticketcache', '').trim())
    const realm = host.kerberosRealm || context.options.getString('ssh.authentication.gssapi.realm', '').trim()
    const mit = context.options.getBoolean('ssh.authentication.gssapi.mit', true)
      && { directory: context.options.getString('ssh.authentication.gssapi.mit.directory', '').trim(), find: context.options.getBoolean('ssh.authentication.gssapi.mit.directory.find', true) }
    const options = { log: context.log, ...(cache && { cache }), ...(mit && { mit }), ...(realm && { realm }), ...(signal && { signal }) }
    const { usable, reason } = await ticketStatus(service, options)
    if (!usable) {
      // Most users have no Kerberos, and nobody has to know unless there is no other way.
      if (reason && this.#offered.every(m => m === 'gssapi-with-mic')) this.#note(reason)
      return undefined
    }
    this.#ticket = true
    try {
      const initiator = await createInitiator(service, options)
      context.transcript('info', `Trying the Kerberos ticket of ${printable(initiator.user)}`)
      return await this.#transport.auth.gssapi(this.#user, initiator)
    } catch (e) {
      if (isCanceled(e) || signal?.aborted || this.#transport.failure) throw e
      this.#note(toBackendError(e).message)
      return undefined
    }
  }

  // ---- password
  async #password(): Promise<AuthReply | undefined> {
    const { auth } = this.#transport
    const { password } = this.#credentials
    if (this.#refused || this.#sent.has('password')) return undefined
    if (password === undefined) throw new BackendError('login-failure', [`A password is required for ${this.#user}.`, ...this.#notes].join('\n'), { status: MISSING })
    this.#o.context.transcript('info', 'Trying the password')
    this.#sent.add('password')
    let reply = await auth.password(this.#user, password)
    while (reply.kind === 'password-change') {
      const answer = await this.#newPassword(printable(reply.prompt))
      reply = await auth.password(this.#user, password, answer.password)
      if (reply.kind === 'success' || (reply.kind === 'failure' && reply.partial)) this.#remember({ password: answer.password }, answer)
    }
    if (reply.kind === 'failure' && !reply.partial) {
      this.passwordRefused = true
      passwordFirst.delete(this.#account)
    } else if (password === this.#refusedBefore) passwordFirst.add(this.#account)
    return reply
  }

  /** Asks twice, because a typing mistake would lock the user out. */
  async #newPassword(message: string): Promise<Credentials & { password: string }> {
    let hint = ''
    for (;;) {
      const ask = (label: string) => this.#ask({ title: 'The password has expired', reason: [hint, message || 'The server requires a new password.'].filter(Boolean).join('\n'), fields: { password: { label, secret: true }, save: true } })
      const first = await ask('New password')
      if (!first.password) { hint = 'Enter a new password.'; continue }
      const second = await ask('Repeat the new password')
      if (first.password === second.password) return { ...second, password: first.password }
      hint = 'The passwords are different. Enter the new password again.'
    }
  }

  // ---- keyboard-interactive
  /** Gets the known password even if the password method has refused it, as that method cannot ask for a second factor. */
  async #interactive(): Promise<AuthReply> {
    const { auth } = this.#transport
    const { transcript } = this.#o.context
    const credentials = this.#credentials
    const automatic = !this.#sent.has('keyboard-interactive')
    for (let round = 1; ; round++) {
      let known = automatic ? credentials.password : undefined
      let sent = false
      let typed: 'password' | 'code' | undefined
      /** The server has a password already, so that the next question means something else. */
      let given = this.#sent.has('password') && !this.passwordRefused
      transcript('info', 'Trying keyboard-interactive')
      let reply = await auth.interactive(this.#user)
      while (reply.kind === 'prompts') {
        const [name, instruction] = [reply.name, reply.instruction].map(text => text.split(/\r?\n/).map(printable).join('\n').trim())
        // For example the request to confirm the login on a phone.
        if (!reply.prompts.length) for (const line of `${name}\n${instruction}`.split('\n')) if (line) transcript('response', line)
        const answers: string[] = []
        for (const { prompt, echo } of reply.prompts) {
          const question = questionOf(prompt, echo)
          const wanted = question === 'password' || question === 'secret'
          if (known !== undefined && (question === 'password' || (wanted && !given))) {
            answers.push(known)
            known = undefined
            sent = given = true
            this.#sent.add('keyboard-interactive')
            continue
          }
          const keep = question === 'new-password' || (wanted && !given)
          // The server chooses these words, so the title must not leave open who asks.
          const reason = [round > 1 ? 'The login was rejected. Try again.' : '', name, instruction].filter(Boolean).join('\n')
          const answer = await this.#ask({
            title: loginTitle(this.#o.host, this.#user),
            reason: reason || (keep ? '' : 'The server asks for additional information.'),
            fields: { password: { label: printable(prompt).trim().replace(/:$/, '') || 'Answer', secret: !echo }, ...(keep && { save: true }) },
          })
          const text = answer.password ?? ''
          if (keep) this.#remember({ password: text }, answer)
          given ||= wanted
          typed = keep ? 'password' : 'code'
          answers.push(text)
        }
        reply = await auth.answer(answers)
      }
      if (reply.kind !== 'failure' || reply.partial) return reply
      if (!typed || round === PROMPT_ATTEMPTS || !reply.methods.includes('keyboard-interactive')) {
        this.#refused = sent || typed === 'password'
        if (this.#refused && typed !== 'code') { this.passwordRefused = true; this.refusedInteractively = credentials.password }
        return reply
      }
      // Mistyped codes are more likely than a wrong password that was saved.
      if (typed === 'password') delete credentials.password
      this.#attempts++
    }
  }

  #ask(prompt: LoginPrompt): Promise<Credentials> {
    this.asked = true
    return untilAborted(this.#o.context.login.prompt(this.#o.host, this.#o.descriptor, prompt), this.#o.signal)
  }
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
    const failure: AuthFailure = { kind: 'failure', methods: this.#offered, partial: false }
    let reply: AuthReply = failure
    for (const algorithm of signatureAlgorithms(blob, auth.algorithms)) {
      transcript('info', `Offering the key ${name} (${algorithm} ${fingerprint(blob)})`)
      reply = await auth.offerKey(this.#user, algorithm, blob)
      if (reply.kind !== 'key-accepted') { if (reply.kind === 'failure') continue; return reply }
      // Signatures with SHA-1. A key by itself does not tell the server anything secret, so the question comes only now.
      if (/^ssh-(rsa|dss)$/.test(plainAlgorithm(algorithm)) && !(this.#sha1Allowed ??= this.#o.legacy.accepted || await this.#o.legacy.ask())) {
        this.#note(`${name}: the server only accepts outdated signatures (SHA-1) of this key.`)
        return failure
      }
      for (const sign of identity.sign) {
        let refused: unknown
        reply = await auth.publicKey(this.#user, algorithm, blob, data => sign(data, algorithm).catch(e => { refused = e; throw e })).catch((e: unknown): AuthReply => {
          if (!refused || isCanceled(e) || this.#o.signal?.aborted) throw e
          this.#note(`${name}: ${toBackendError(e).message}`)
          return failure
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
        const key = await loadKey(path, configured)
        keys.push(key)
        if (key.file && process.platform !== 'win32' && (await stat(path)).mode & 0o077) context.transcript('info', `Other users of this computer may be able to read the private key file ${path}. Change its permissions to 600.`)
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

const loginTitle = ({ hostname }: Host, user: string | undefined): string => user ? `Log in to ${hostname} as ${user}` : `Log in to ${hostname}`

/** `secret` is hidden, but does not say what it is. */
type Question = 'password' | 'new-password' | 'code' | 'secret'
const CODE = /code|token|otp|one.?time|verif|\bpin\b|duo|2fa|factor|authenticator|yubikey|challenge/i
const NEW_PASSWORD = /\b(new|re-?type|re-?enter|repeat|confirm|again)\b/i
function questionOf(prompt: string, echo: boolean): Question {
  // `Password for user@host:` says nothing by the name of the host.
  const words = prompt.replace(/\S+@\S+/g, '')
  return echo || CODE.test(words) ? 'code' : NEW_PASSWORD.test(words) ? 'new-password' : /passwor[dt]|kennwort/i.test(words) ? 'password' : 'secret'
}
const DEFAULT_KEYS = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_dsa']

const plainKey = (blob: Buffer): Buffer => isCertificate(blob) ? certifiedKey(blob) : blob
const readPublicKey = async (path: string): Promise<Buffer | undefined> => parsePublicKey(await readFile(path, 'utf8').catch(() => ''))

/** Reads a private key, or a public key that names a key of the agent, with the certificates next to it. */
async function loadKey(path: string, configured: Buffer[]): Promise<SelectedKey> {
  const base = path.replace(/(-cert)?\.pub$/, '')
  let file = await readKeyFile(path)
  const named = file ? undefined : await readPublicKey(path)
  if (!file && !named) throw new BackendError('invalid-argument', 'the format is unknown')
  if (named && base !== path) file = await readKeyFile(base).catch(() => undefined)
  const beside = [await readPublicKey(`${base}-cert.pub`), await readPublicKey(`${base}.pub`), named].filter(b => b !== undefined)
  const publicKey = file?.publicKey ?? [named, ...beside].filter(b => b !== undefined).map(plainKey)[0]
  const certificates = [...beside, ...configured].filter(b => isCertificate(b) && (!publicKey || certifiedKey(b).equals(publicKey)))
  return { path, certificates, ...(file && { file }), ...(publicKey && { publicKey }) }
}
