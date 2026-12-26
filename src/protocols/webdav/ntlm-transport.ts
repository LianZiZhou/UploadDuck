import type { SessionContext } from '../../core/contracts/context.ts'
import { BackendError } from '../../core/errors.ts'
import { HttpClient } from '../../core/net/http.ts'
import type { HttpClientOptions, HttpRequest, HttpResponse } from '../../core/net/http.ts'
import { headerValues, parseChallenges } from '../../core/net/challenge.ts'
import { ntlmAuthenticate, ntlmNegotiate } from '../../core/net/ntlm.ts'
import type { NtlmLogin } from '../../core/net/ntlm.ts'

interface Lane {
  client: HttpClient
  busy: boolean
  /** The current socket has completed a handshake. */
  authenticated: boolean
  /** Authorization for the next request. */
  header: string | undefined
  /** The last request carried an answer to a challenge. */
  answered: boolean
  /** Of the request that uses the lane. */
  signal: AbortSignal | undefined
}

export interface NtlmTransportOptions extends Pick<HttpClientOptions, 'tls' | 'mapError' | 'authorize'> {
  context: SessionContext
  scheme: 'NTLM' | 'Negotiate'
  login: NtlmLogin
  /** Whether credentials may be sent to this address. */
  trusted: (url: URL) => boolean
}

/**
 * NTLM authenticates connections instead of requests. Every lane is a client with a single socket that serves one
 * request at a time, so that the three messages of a handshake travel over the same connection.
 */
export class NtlmTransport {
  readonly #options: NtlmTransportOptions
  readonly #lanes: Lane[] = []

  constructor(options: NtlmTransportOptions) { this.#options = options }

  async request(request: HttpRequest & { url: URL }): Promise<HttpResponse> {
    const lane = this.#lanes.find(l => !l.busy) ?? this.#open()
    const free = () => { lane.busy = false }
    lane.busy = true
    lane.signal = request.signal
    try {
      // Uploads that cannot be repeated must not run into a challenge.
      if (!lane.authenticated || typeof request.body === 'function') await this.#handshake(lane, request.url)
      const response = await lane.client.request(request)
      lane.authenticated = true
      if (response.body.closed) free()
      else response.body.once('close', free)
      return response
    } catch (e) { free(); throw e }
  }

  close(): void {
    for (const lane of this.#lanes) lane.client.close()
    this.#lanes.length = 0
  }

  #open(): Lane {
    const { context, tls, mapError, authorize, trusted } = this.#options
    const connector: SessionContext['connector'] = {
      connect: o => { lane.authenticated = false; return context.connector.connect(o) },
      upgrade: (s, h, o) => context.connector.upgrade(s, h, o),
    }
    const lane: Lane = {
      busy: false, authenticated: false, header: undefined, answered: false, signal: undefined,
      client: new HttpClient({
        context: { ...context, connector }, maxSockets: 1, ...(tls && { tls }), ...(mapError && { mapError }),
        authorize: async request => {
          await authorize?.(request)
          lane.answered = lane.header !== undefined && trusted(request.url)
          if (lane.answered) request.headers.authorization = lane.header!
          lane.header = undefined
        },
        onUnauthorized: async response => {
          if (lane.answered || !trusted(response.url)) return false
          // The server closed the idle connection, or authenticates every request.
          await response.discard()
          await this.#handshake(lane, response.url)
          return lane.header !== undefined
        },
      }),
    }
    this.#lanes.push(lane)
    return lane
  }

  /** Exchanges the first two messages with a harmless request; the third one goes with the actual request. */
  async #handshake(lane: Lane, url: URL): Promise<void> {
    const { scheme, login } = this.#options
    const { signal } = lane
    const negotiate = ntlmNegotiate()
    const response = await lane.client.send({
      method: 'PROPFIND', url, headers: { depth: '0', 'content-length': 0, authorization: `${scheme} ${negotiate.toString('base64')}` },
      noAuth: true, allow: true, redirect: 'manual', ...(signal && { signal }),
    })
    lane.header = undefined
    if (response.status !== 401) return
    const token = parseChallenges(headerValues(response.rawHeaders, 'www-authenticate')).find(c => c.scheme === scheme.toLowerCase() && c.token)?.token
    const answer = token && ntlmAuthenticate({ ...login, target: `HTTP/${url.hostname}` }, negotiate, Buffer.from(token, 'base64'))
    if (!answer) throw new BackendError('interoperability', 'The server did not continue the NTLM login', { status: 401 })
    lane.header = `${scheme} ${answer.toString('base64')}`
  }
}
