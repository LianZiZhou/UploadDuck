import type { Credentials } from '../../core/contracts/host.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse, OutgoingRequest } from '../../core/net/http.ts'
import type { Initiator } from '../../core/kerberos/index.ts'
import { headerValues, parseChallenges } from '../../core/net/challenge.ts'
import { DigestState, selectDigest } from './digest.ts'

/** Authenticates the requests of one session. Only sees requests to the server of the bookmark, never redirect targets elsewhere. */
export interface DavAuth {
  authorize(request: OutgoingRequest): void | Promise<void>
  /** Handles a 401 answer. Resolves true when repeating the request with new authorization is worthwhile. */
  challenge(response: HttpResponse): Promise<boolean>
  /** Sees every successful answer. */
  accepted?(response: HttpResponse): void
  /** Sees every answer first. Throws when the server gives a wrong proof of its identity. */
  verify?(response: HttpResponse): void
  /** Requests have to be repeatable because their content is hashed. */
  readonly hashesBody?: boolean
}

export interface HttpAuthOptions {
  /** Send Basic credentials without waiting for a challenge. */
  preemptive?: boolean
  /** Character set of user name and password, unless the server names one. */
  encoding?: string
  /** Asked before a password is sent in the clear; false refuses the login. */
  confirmInsecure?: () => Promise<boolean>
  /** Prepares a login with the Kerberos ticket of the user; undefined without a ticket for this host. */
  kerberos?: (hostname: string) => Promise<Initiator | undefined>
}

/** Kerberos, Digest and Basic authentication, chosen by the server's challenge. Detects NTLM, which needs `NtlmTransport`. */
export class HttpAuth implements DavAuth {
  readonly #credentials: Credentials
  readonly #options: HttpAuthOptions
  #scheme: 'none' | 'basic' | 'digest' | 'negotiate' = 'none'
  /** Kerberos login for the next request. */
  #prepared: Initiator | undefined
  /** Kerberos logins by request. */
  readonly #initiators = new WeakMap<URL, Initiator>()
  #digest: DigestState | undefined
  #encoding: BufferEncoding
  #verified = false
  /** A password in the clear is accepted, or the connection is encrypted. */
  #consent = false
  /** Requests that carried a login. The HTTP client uses the same `URL` object for a request and its answer. */
  readonly #sent = new WeakSet<URL>()
  #ntlm: 'NTLM' | 'Negotiate' | undefined

  constructor(credentials: Credentials, options: HttpAuthOptions = {}) {
    this.#credentials = credentials
    this.#options = options
    this.#encoding = /^(iso-?8859-?1|latin-?1|windows-1252)$/i.test(options.encoding ?? '') ? 'latin1' : 'utf8'
    if (options.preemptive && this.#usable) this.#scheme = 'basic'
  }

  get #usable(): boolean { return !this.#credentials.anonymous && Boolean(this.#credentials.username) && this.#credentials.password !== undefined }
  /** Scheme name when the server asked for NTLM. */
  get ntlm(): 'NTLM' | 'Negotiate' | undefined { return this.#ntlm }
  /** The Kerberos ticket is used, not user name and password. */
  get usesTicket(): boolean { return this.#scheme === 'negotiate' }
  get hashesBody(): boolean { return this.#scheme === 'digest' && this.#digest!.hashesBody }

  async authorize(request: OutgoingRequest): Promise<void> {
    const { username = '', password = '' } = this.#credentials
    if (this.#scheme === 'basic' && !this.#consent) {
      if (this.#options.confirmInsecure && !await this.#options.confirmInsecure()) throw new BackendError('login-canceled')
      this.#consent = true
    }
    if (this.#scheme !== 'none') this.#sent.add(request.url)
    if (this.#scheme === 'basic') request.headers.authorization = 'Basic ' + Buffer.from(`${username}:${password}`, this.#encoding).toString('base64')
    else if (this.#scheme === 'negotiate') request.headers.authorization = `Negotiate ${(await this.#token(request.url)).toString('base64')}`
    else if (this.#scheme === 'digest') request.headers.authorization = await this.#digest!.header(request, username, password, this.#encoding)
  }

  async challenge(response: HttpResponse): Promise<boolean> {
    const offered = parseChallenges(headerValues(response.rawHeaders, 'www-authenticate'))
    // Sent before another request found out how to log in, so nothing was refused yet.
    const early = !this.#sent.has(response.url)
    if (this.#scheme === 'negotiate') return early
    if (!this.#verified && offered.some(c => c.scheme === 'negotiate')) {
      const initiator = await this.#options.kerberos?.(response.url.hostname)
      if (initiator) {
        this.#prepared = initiator
        this.#scheme = 'negotiate'
        return true
      }
    }
    if (!this.#usable) return false
    const digest = selectDigest(offered)
    if (digest) {
      // A nonce that was accepted before may expire without the server saying so.
      const repeat = early || this.#scheme !== 'digest' || this.#verified || digest.params.stale?.toLowerCase() === 'true'
      // The count of a nonce must go on, or the server takes the next request for a replayed one.
      if (this.#scheme !== 'digest' || digest.params.nonce !== this.#digest!.nonce) this.#digest = new DigestState(digest)
      this.#scheme = 'digest'
      return repeat
    }
    // Negotiate without NTLM next to Basic is a Kerberos server; alone it usually accepts NTLM, too.
    const ntlm = offered.find(c => c.scheme === 'ntlm') ?? (offered.some(c => c.scheme === 'basic') ? undefined : offered.find(c => c.scheme === 'negotiate'))
    if (ntlm) { this.#ntlm = ntlm.scheme === 'ntlm' ? 'NTLM' : 'Negotiate'; return false }
    const basic = offered.find(c => c.scheme === 'basic')
    // Some servers forget the challenge.
    if (!basic && offered.length) return false
    if (this.#scheme !== 'basic') {
      this.#scheme = 'basic'
      if (basic?.params.charset?.toUpperCase() === 'UTF-8') this.#encoding = 'utf8'
      return true
    }
    return early
  }

  /** Every request carries a token of its own, because servers may accept each only once. */
  async #token(url: URL): Promise<Buffer> {
    const initiator = this.#prepared ?? await this.#options.kerberos!(url.hostname)
    this.#prepared = undefined
    if (!initiator) throw new BackendError('login-failure', 'There is no valid Kerberos ticket any more. Get a new one with kinit.')
    this.#initiators.set(url, initiator)
    return initiator.step()!
  }
  verify(response: HttpResponse): void {
    const initiator = this.#initiators.get(response.url)
    if (!initiator || response.status === 401) return
    this.#initiators.delete(response.url)
    // Servers may leave it out (RFC 4559, section 5).
    const proof = parseChallenges(headerValues(response.rawHeaders, 'www-authenticate')).find(c => c.scheme === 'negotiate')?.token
    if (!proof) return
    // Not a failed login, after which the password would be sent to this server.
    try { initiator.step(Buffer.from(proof, 'base64')) } catch (e) { throw new BackendError('interoperability', `The server could not prove its identity. ${(e as Error).message}`, { cause: e }) }
  }

  accepted(response: HttpResponse): void {
    if (this.#scheme !== 'none') this.#verified = true
    const info = this.#digest && response.header('authentication-info')
    const next = info && /\bnextnonce\s*=\s*"([^"]+)"/i.exec(info)?.[1]
    if (next) this.#digest!.renew(next)
  }
}
