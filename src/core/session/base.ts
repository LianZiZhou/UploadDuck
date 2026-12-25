import type { SessionContext } from '../contracts/context.ts'
import type { Credentials, Host, ProtocolDescriptor } from '../contracts/host.ts'
import type { LoginPrompt } from '../contracts/context.ts'
import type { Session, SessionFeatures } from '../contracts/session.ts'
import { BackendError, toBackendError } from '../errors.ts'

/** Shared connect/login bookkeeping. Subclasses implement `open`, `shutdown` and `features`. */
export abstract class BaseSession implements Session {
  readonly host: Host
  readonly descriptor: ProtocolDescriptor
  protected readonly context: SessionContext
  #connected = false

  constructor(host: Host, descriptor: ProtocolDescriptor, context: SessionContext) {
    this.host = host
    this.descriptor = descriptor
    this.context = context
  }

  get connected(): boolean { return this.#connected }
  get concurrent(): boolean { return false }
  abstract get features(): SessionFeatures

  /** Open the transport and authenticate. */
  protected abstract open(signal?: AbortSignal): Promise<void>
  /** Release all resources. Also called after a failed `open`. */
  protected abstract shutdown(): Promise<void>

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#connected) return
    if (signal?.aborted) throw new BackendError('canceled')
    try {
      await this.open(signal)
      this.#connected = true
    } catch (e) {
      await this.shutdown().catch(() => undefined)
      throw signal?.aborted ? new BackendError('canceled') : toBackendError(e)
    }
  }

  async close(): Promise<void> {
    this.#connected = false
    await this.shutdown().catch(e => this.context.log.debug('Error closing session', { error: String(e) }))
  }

  /** Call when the transport died so that the pool replaces this session. */
  protected markDisconnected(): void { this.#connected = false }

  /**
   * Runs `attempt` with stored credentials, prompting when they are incomplete and again after each `login-failure`.
   * Persists them on success.
   */
  protected async authenticate(prompt: Omit<LoginPrompt, 'reason'> & { reason?: string }, complete: (c: Credentials) => boolean, attempt: (c: Credentials) => Promise<void>): Promise<Credentials> {
    const { login } = this.context
    let credentials = await login.stored(this.host, this.descriptor)
    let reason = prompt.reason ?? 'No login credentials could be found.'
    let ready = complete(credentials)
    for (;;) {
      if (!ready) credentials = await login.prompt(this.host, this.descriptor, { ...prompt, reason, fields: { ...prompt.fields, ...(prompt.fields.username && { username: { ...prompt.fields.username, ...(credentials.username !== undefined && { value: credentials.username }) } }) } })
      try {
        await attempt(credentials)
        await login.succeeded(this.host, this.descriptor, credentials)
        return credentials
      } catch (e) {
        const err = toBackendError(e)
        if (err.code !== 'login-failure') throw err
        if (ready) await login.rejected?.(this.host, this.descriptor)
        reason = err.message
        ready = false
      }
    }
  }
}
