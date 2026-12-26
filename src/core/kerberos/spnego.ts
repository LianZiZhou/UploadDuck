import { BackendError } from '../errors.ts'
import { application, context, DerReader, fields, invalid, only, octets, readOctets, sequence, Tag, tlv } from './der.ts'
import { KERBEROS_OID } from './gss.ts'
import type { Initiator, KerberosInitiator } from './gss.ts'

const SPNEGO_OID = Buffer.from('2b0601050502', 'hex')
/** Kerberos with the typing error of Windows 2000, 1.2.840.48018.1.2.2, which some servers name in their answer. */
const MICROSOFT_OID = Buffer.from('2a864882f712010202', 'hex')
const MECHANISMS = tlv(Tag.SEQUENCE, tlv(Tag.OID, KERBEROS_OID))
const State = { COMPLETED: 0, INCOMPLETE: 1, REJECTED: 2, REQUEST_MIC: 3 } as const

interface Response { state?: number; token?: Buffer; mic?: Buffer }

/** SPNEGO (RFC 4178) that offers Kerberos only. */
export class SpnegoInitiator implements Initiator {
  readonly #kerberos: KerberosInitiator
  #sent = false
  #signed = false
  #established = false

  constructor(kerberos: KerberosInitiator) { this.#kerberos = kerberos }

  get user(): string { return this.#kerberos.user }
  get service(): string { return this.#kerberos.service }
  get established(): boolean { return this.#established }
  mic(data: Uint8Array): Buffer { return this.#kerberos.mic(data) }

  step(token?: Uint8Array): Buffer | undefined {
    if (!this.#sent) {
      if (token?.length) throw invalid('unexpected token')
      this.#sent = true
      return tlv(application(0), tlv(Tag.OID, SPNEGO_OID), tlv(context(0), fields({ 0: MECHANISMS, 2: octets(this.#kerberos.step()!) })))
    }
    if (!token || this.#established) throw invalid('unexpected token')
    const response = readResponse(Buffer.from(token))
    if (response.state === State.REJECTED && !response.token) throw new BackendError('login-failure', `${this.service} refused the Kerberos login`)
    // Contains the reason when the server has rejected the ticket.
    if (response.token?.length && !this.#kerberos.established) this.#kerberos.step(response.token)
    if (response.state === State.REJECTED || !this.#kerberos.established) throw new BackendError('login-failure', `${this.service} did not complete the Kerberos login`)
    if (response.mic && !this.#kerberos.verifyMic(MECHANISMS, response.mic)) throw invalid('the list of mechanisms was modified')
    if (response.state === State.COMPLETED || response.state === undefined || this.#signed) {
      if (response.state === State.INCOMPLETE || response.state === State.REQUEST_MIC) throw invalid('the negotiation does not end')
      this.#established = true
      return undefined
    }
    this.#signed = true
    return tlv(context(1), fields({ 3: octets(this.#kerberos.mic(MECHANISMS)) }))
  }
}

function readResponse(token: Buffer): Response {
  // Some servers answer with the token of the mechanism itself.
  if (token[0] === application(0)) return { token }
  return sequence(only(token, context(1)), f => {
    const response: Response = {}
    const state = f.optional(context(0))
    if (state) response.state = only(state, Tag.ENUMERATED)[0] ?? State.REJECTED
    const mechanism = f.optional(context(1))
    if (mechanism) {
      const oid = new DerReader(mechanism).read(Tag.OID)
      if (!oid.equals(KERBEROS_OID) && !oid.equals(MICROSOFT_OID)) throw new BackendError('login-failure', 'The server does not accept Kerberos')
    }
    const answer = f.optional(context(2)), mic = f.optional(context(3))
    if (answer) response.token = readOctets(answer)
    if (mic) response.mic = readOctets(mic)
    return response
  })
}
