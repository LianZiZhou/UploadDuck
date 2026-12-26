import { createHash, randomBytes } from 'node:crypto'
import type { Readable } from 'node:stream'
import { sha512_256 } from '@noble/hashes/sha2.js'
import type { OutgoingRequest } from '../../core/net/http.ts'
import type { Challenge } from '../../core/net/challenge.ts'

interface Hash { update(data: Uint8Array): unknown; digest(): Uint8Array }
/** Weakest first. SHA-512/256 is not part of BoringSSL. */
const ALGORITHMS: Record<string, () => Hash> = {
  'MD5': () => createHash('md5'),
  'SHA-512-256': () => sha512_256.create(),
  'SHA-256': () => createHash('sha256'),
}
const NAMES = Object.keys(ALGORITHMS)

function hex(algorithm: string, ...parts: Uint8Array[]): string {
  const h = ALGORITHMS[algorithm]!()
  for (const p of parts) h.update(p)
  return Buffer.from(h.digest()).toString('hex')
}

const algorithmOf = (c: Challenge): string => (c.params.algorithm ?? 'MD5').toUpperCase()
const qopOf = (c: Challenge): string[] => (c.params.qop ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean)

/** The strongest digest challenge this client can answer. */
export function selectDigest(challenges: Challenge[]): Challenge | undefined {
  const rank = (c: Challenge) => NAMES.indexOf(algorithmOf(c).replace(/-SESS$/, ''))
  const usable = (c: Challenge) => {
    const qop = qopOf(c)
    return c.scheme === 'digest' && c.params.nonce !== undefined && rank(c) >= 0 && (!qop.length || qop.includes('auth') || qop.includes('auth-int'))
  }
  return challenges.filter(usable).sort((a, b) => rank(b) - rank(a))[0]
}

const quote = (value: string): string => `"${value.replace(/["\\]/g, '\\$&')}"`

/** HTTP Digest authentication (RFC 7616, and RFC 2069 for servers without `qop`) for one server nonce. */
export class DigestState {
  readonly #params: Record<string, string>
  readonly #algorithm: string
  readonly #session: boolean
  readonly #qop: 'auth' | 'auth-int' | undefined
  readonly #cnonce: string
  /** Nonce that began the authentication session; it stays part of the session key (RFC 7616, section 3.4.2). */
  readonly #first: string
  #nonce: string
  #count = 0

  constructor(challenge: Challenge, cnonce = randomBytes(16).toString('hex')) {
    this.#params = challenge.params
    this.#first = this.#nonce = challenge.params.nonce!
    const name = algorithmOf(challenge)
    this.#session = name.endsWith('-SESS')
    this.#algorithm = name.replace(/-SESS$/, '')
    const qop = qopOf(challenge)
    this.#qop = qop.includes('auth') ? 'auth' : qop.includes('auth-int') ? 'auth-int' : undefined
    this.#cnonce = cnonce
  }

  get nonce(): string { return this.#nonce }
  /** The server demands a hash over the request content. */
  get hashesBody(): boolean { return this.#qop === 'auth-int' }

  /** Continues with the `nextnonce` of an `Authentication-Info` header. */
  renew(nonce: string): void { this.#nonce = nonce; this.#count = 0 }

  async header(request: OutgoingRequest, username: string, password: string, encoding: BufferEncoding = 'utf8'): Promise<string> {
    const { realm = '', opaque, charset, userhash } = this.#params
    const unicode = charset?.toUpperCase() === 'UTF-8'
    const bytes = (text: string) => unicode ? Buffer.from(text.normalize('NFC')) : Buffer.from(text, encoding)
    const hash = (...parts: string[]) => hex(this.#algorithm, bytes(parts.join(':')))
    // Taken before anything is awaited: parallel requests need distinct counts.
    const nonce = this.#nonce
    const nc = (++this.#count).toString(16).padStart(8, '0')
    const uri = request.url.pathname + request.url.search
    // The realm arrives as Latin-1 text of the original bytes.
    const a1 = hex(this.#algorithm, bytes(username + ':'), Buffer.from(realm, 'latin1'), bytes(':' + password))
    const ha1 = this.#session ? hash(a1, this.#first, this.#cnonce) : a1
    const ha2 = this.#qop === 'auth-int' ? hash(request.method, uri, await this.#bodyHash(request)) : hash(request.method, uri)
    const response = this.#qop ? hash(ha1, nonce, nc, this.#cnonce, this.#qop, ha2) : hash(ha1, nonce, ha2)
    const hashed = userhash?.toLowerCase() === 'true'
    const user = hashed ? `username=${quote(hex(this.#algorithm, bytes(username + ':'), Buffer.from(realm, 'latin1')))}`
      : unicode && /[^\x20-\x7e]/.test(username) ? `username*=UTF-8''${encodeURIComponent(username).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`
      : `username=${quote(bytes(username).toString('latin1'))}`
    return 'Digest ' + [
      user, `realm=${quote(realm)}`, `nonce=${quote(nonce)}`, `uri=${quote(uri)}`, `response="${response}"`,
      ...(this.#params.algorithm !== undefined ? [`algorithm=${this.#params.algorithm}`] : []),
      ...(this.#qop || this.#session ? [`cnonce="${this.#cnonce}"`] : []),
      ...(this.#qop ? [`qop=${this.#qop}`, `nc=${nc}`] : []),
      ...(opaque !== undefined ? [`opaque=${quote(opaque)}`] : []),
      ...(hashed ? ['userhash=true'] : []),
    ].join(', ')
  }

  /** One-shot streams never get here: `WebDavSession.upload` makes them repeatable first. */
  async #bodyHash({ body }: OutgoingRequest): Promise<string> {
    if (typeof body !== 'function') return hex(this.#algorithm, ...(body === undefined ? [] : [Buffer.from(body as Uint8Array)]))
    const h = ALGORITHMS[this.#algorithm]!()
    for await (const chunk of (body as () => Readable)()) h.update(chunk as Buffer)
    return Buffer.from(h.digest()).toString('hex')
  }
}
