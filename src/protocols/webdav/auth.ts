import type { Credentials } from '../../core/contracts/host.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse, OutgoingRequest } from '../../core/net/http.ts'
import { headerValues, parseChallenges } from '../../core/net/challenge.ts'
import { DigestState, selectDigest } from './digest.ts'

/** Authenticates the requests of one session. Only sees requests to the server of the bookmark, never redirect targets elsewhere. */
export interface DavAuth {
  authorize(request: OutgoingRequest): void | Promise<void>
  /** Handles a 401 answer. Resolves true when repeating the request with new authorization is worthwhile. */
  challenge(response: HttpResponse): Promise<boolean>
  /** Sees every successful answer. */
  accepted?(response: HttpResponse): void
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
}

/** Basic and Digest authentication, chosen by the server's challenge. Detects NTLM, which needs `NtlmTransport`. */
export class HttpAuth implements DavAuth {
  readonly #credentials: Credentials
  readonly #options: HttpAuthOptions
  #scheme: 'none' | 'basic' | 'digest' = 'none'
  #digest: DigestState | undefined
  #encoding: BufferEncoding
  #verified = false
  /** A password in the clear is accepted, or the connection is encrypted. */
  #consent = false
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
  get hashesBody(): boolean { return this.#scheme === 'digest' && this.#digest!.hashesBody }

  async authorize(request: OutgoingRequest): Promise<void> {
    const { username = '', password = '' } = this.#credentials
    if (this.#scheme === 'basic' && !this.#consent) {
      if (this.#options.confirmInsecure && !await this.#options.confirmInsecure()) throw new BackendError('login-canceled')
      this.#consent = true
    }
    if (this.#scheme === 'basic') request.headers.authorization = 'Basic ' + Buffer.from(`${username}:${password}`, this.#encoding).toString('base64')
    else if (this.#scheme === 'digest') request.headers.authorization = await this.#digest!.header(request, username, password, this.#encoding)
  }

  async challenge(response: HttpResponse): Promise<boolean> {
    if (!this.#usable) return false
    const offered = parseChallenges(headerValues(response.rawHeaders, 'www-authenticate'))
    const digest = selectDigest(offered)
    if (digest) {
      // A nonce that was accepted before may expire without the server saying so.
      const repeat = this.#scheme !== 'digest' || this.#verified || digest.params.stale?.toLowerCase() === 'true'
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
    return false
  }

  accepted(response: HttpResponse): void {
    if (this.#scheme !== 'none') this.#verified = true
    const info = this.#digest && response.header('authentication-info')
    const next = info && /\bnextnonce\s*=\s*"([^"]+)"/i.exec(info)?.[1]
    if (next) this.#digest!.renew(next)
  }
}
