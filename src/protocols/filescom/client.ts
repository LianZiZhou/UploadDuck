import type { SessionContext } from '../../core/contracts/context.ts'
import type { Credentials, Host } from '../../core/contracts/host.ts'
import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { untilAborted } from '../../core/session/gate.ts'
import { runOnce } from '../../core/util/async.ts'

/** Moving or deleting a large folder keeps a request open for a long time. */
export const LONG_TIMEOUT = 600_000
const LOGOUT_TIMEOUT = 2000

interface ErrorBody {
  /** `<family>/<name>`, the documented way to tell errors apart. */
  type?: string
  error?: string
  data?: { host?: string; partial_session_id?: string; two_factor_authentication_methods?: string[] }
}

const FAMILIES: Record<string, BackendErrorCode> = {
  'bad-request': 'invalid-argument', 'not-authenticated': 'login-failure', 'not-authorized': 'access-denied', 'not-found': 'not-found',
  'rate-limited': 'retriable', 'service-unavailable': 'retriable', 'site-configuration': 'access-denied',
}
const TYPES: Record<string, BackendErrorCode> = {
  'bad-request/invalid-path': 'invalid-filename', 'bad-request/path-cannot-have-trailing-whitespace': 'invalid-filename',
  'processing-failure/invalid-filename': 'invalid-filename', 'processing-failure/filename-too-long': 'invalid-filename', 'processing-failure/path-too-long': 'invalid-filename',
  // A new password would not help.
  'not-authenticated/locked-out': 'access-denied', 'not-authenticated/lockout-region-mismatch': 'access-denied', 'service-unavailable/site-disabled': 'access-denied',
  'bad-request/destination-same': 'conflict', 'bad-request/folder-must-not-be-a-file': 'conflict',
  'processing-failure/destination-exists': 'conflict', 'processing-failure/destination-parent-conflict': 'conflict',
  'processing-failure/destination-parent-does-not-exist': 'conflict', 'processing-failure/could-not-create-parent': 'conflict', 'processing-failure/folder-not-empty': 'conflict',
  'processing-failure/file-locked': 'locked', 'processing-failure/folder-locked': 'locked', 'processing-failure/subfolder-locked': 'locked', 'processing-failure/resource-locked': 'locked',
  'processing-failure/file-pending-processing': 'retriable', 'processing-failure/model-save-error': 'invalid-argument',
}

/** Error of the API together with the details that the login needs. */
class ApiError extends BackendError {
  readonly type: string
  readonly data: NonNullable<ErrorBody['data']>
  constructor(response: HttpResponse, body: ErrorBody & { type: string }) {
    const retryAfter = Number(response.header('retry-after') ?? NaN) * 1000
    super(TYPES[body.type] ?? FAMILIES[body.type.split('/')[0]!] ?? httpStatusToCode(response.status), body.error, { status: response.status, ...(Number.isFinite(retryAfter) && { retryAfter }) })
    this.type = body.type
    const host = response.header('x-files-host')
    this.data = { ...(host && { host }), ...body.data }
  }
}
/** Machine readable `type` of an error, e.g. `not-found/file-upload-not-found`. */
export const typeOf = (e: unknown): string | undefined => e instanceof ApiError ? e.type : undefined

function apiError(response: HttpResponse, body: Buffer): BackendError | undefined {
  const text = body.toString('utf8')
  // Older servers answer in plain text when the site has to be reached through another region.
  if (response.status === 403 && text.startsWith('You have connected to a URL')) return new ApiError(response, { type: 'not-authenticated/lockout-region-mismatch', error: text })
  try {
    const json = JSON.parse(text) as ErrorBody
    return typeof json.type === 'string' ? new ApiError(response, { ...json, type: json.type }) : undefined
  } catch {
    return undefined
  }
}

/** Asks for a one-time password. `reason` explains why, or why the previous one was refused. */
type AskCode = (reason: string) => Promise<string>

/** Access to the REST API of one site, authenticated with a session or an API key. */
export class FilesClient {
  readonly http: HttpClient
  readonly #context: SessionContext
  #origin: string
  #auth: { header: 'x-filesapi-auth' | 'x-filesapi-key'; value: string } | undefined
  #login: (() => Promise<void>) | undefined
  #renewing: Promise<void> | undefined

  constructor(host: Host, context: SessionContext) {
    this.#context = context
    this.#origin = new URL(`https://${host.hostname}:${host.port}`).origin
    this.http = new HttpClient({
      context, mapError: apiError,
      // Storage URLs are signed and belong to other servers.
      authorize: request => { if (this.#auth && request.url.origin === this.#origin) request.headers[this.#auth.header] = this.#auth.value },
      onUnauthorized: () => this.#renew(),
    })
  }

  /** The path is relative to the API; all bodies are JSON and can be repeated. */
  async request(request: HttpRequest & { url: string }): Promise<HttpResponse> {
    // A prompt for a one-time password may be open, which does not end with the request.
    const send = () => untilAborted(this.http.request({ ...request, url: `${this.#origin}/api/rest/v1${request.url}`, headers: { accept: 'application/json', ...request.headers } }), request.signal)
    try {
      return await send()
    } catch (e) {
      // The site insists on a region; the response names its host.
      if (!(e instanceof ApiError) || e.type !== 'not-authenticated/lockout-region-mismatch' || !/^([\w-]+\.)*files\.com$/i.test(e.data.host ?? '')) throw e
      this.#origin = `https://${e.data.host!.toLowerCase()}`
      return send()
    }
  }

  async json<T>(request: HttpRequest & { url: string }): Promise<T> { return (await this.request(request)).json<T>() }
  async send(request: HttpRequest & { url: string }): Promise<void> { await (await this.request(request)).discard() }

  /** For requests that must not be executed twice: when the answer gets lost, `check` finds out what `run` has done. */
  once<T>(run: () => Promise<T>, check: () => Promise<T | undefined>, signal?: AbortSignal): Promise<T> {
    return runOnce(run, check, { retries: this.#context.options.getNumber('connection.retry', 1), ...(signal && { signal }) })
  }

  async login(credentials: Credentials, ask: AskCode, signal?: AbortSignal): Promise<void> {
    const { username = '', password = '' } = credentials
    this.#auth = undefined
    this.#login = undefined
    if (!username || /^@api(-|$)/i.test(username)) {
      this.#auth = { header: 'x-filesapi-key', value: password }
      return this.ping(signal)
    }
    this.#auth = { header: 'x-filesapi-auth', value: await this.#createSession(username, password, ask, signal) }
    this.#login = async () => { this.#auth = { header: 'x-filesapi-auth', value: await this.#createSession(username, password, ask) } }
  }

  /** A key or user may be restricted to a folder and not allowed to read the root. That proves the login, too. */
  async ping(signal?: AbortSignal): Promise<void> {
    await this.send({ url: '/folders/', query: { per_page: 1 }, ...(signal && { signal }) }).catch(e => { if (!/^not-(authorized|found)(\/|$)/.test(typeOf(e) ?? '')) throw e })
  }

  async #createSession(username: string, password: string, ask: AskCode, signal?: AbortSignal): Promise<string> {
    let json: Record<string, string> = { username, password }
    for (;;) {
      try {
        // A redirect must not carry the password to another server.
        const { id } = await this.json<{ id: string }>({ method: 'POST', url: '/sessions', json, noAuth: true, retries: 0, redirect: 'manual', ...(signal && { signal }) })
        return id
      } catch (e) {
        if (!(e instanceof ApiError) || !/^not-authenticated\/(two-factor-authentication-error|one-time-password-incorrect)$/.test(e.type)) throw e
        const { partial_session_id: partial, two_factor_authentication_methods: methods } = e.data
        if (methods?.length && !methods.some(m => !/^(u2f|webauthn)$/i.test(m))) {
          throw new BackendError('unsupported', 'This account uses a security key, which only works in a web browser. Log in with an API key instead.', { cause: e })
        }
        json = { username, password, otp: await ask(e.message), ...(partial !== undefined ? { partial_session_id: partial } : json.partial_session_id !== undefined && { partial_session_id: json.partial_session_id }) }
      }
    }
  }

  /** Sessions expire after the time set by the administrator. Parallel requests share the new login. */
  async #renew(): Promise<boolean> {
    if (!this.#login) return false
    this.#renewing ??= this.#login().finally(() => { this.#renewing = undefined })
    await this.#renewing
    return true
  }

  async close(): Promise<void> {
    if (this.#auth?.header === 'x-filesapi-auth') {
      this.#login = undefined
      await this.send({ method: 'DELETE', url: '/sessions', retries: 0, signal: AbortSignal.timeout(LOGOUT_TIMEOUT) }).catch(() => { /* the session expires anyway */ })
    }
    this.#auth = undefined
    this.http.close()
  }
}
