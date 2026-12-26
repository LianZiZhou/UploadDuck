import { BackendError } from '../../core/errors.ts'
import { slice } from './wire.ts'

/** The parts of DER and SPNEGO (RFC 4178, [MS-SPNG]) that a login with NTLM needs. */
const SPNEGO_OID = Buffer.from('2b0601050502', 'hex')
const NTLM_OID = Buffer.from('2b06010401823702020a', 'hex')

function tlv(tag: number, ...content: Uint8Array[]): Buffer {
  const value = Buffer.concat(content)
  const n = value.length
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 255]
  return Buffer.concat([Buffer.from([tag, ...length]), value])
}

function* elements(data: Buffer): Generator<{ tag: number; value: Buffer }> {
  for (let i = 0; i < data.length;) {
    const tag = data.readUInt8(i++)
    let length = data.readUInt8(i++)
    if (length & 0x80) { const n = length & 0x7f; length = data.readUIntBE(i, n); i += n }
    yield { tag, value: slice(data, i, length) }
    i += length
  }
}
const first = (data: Buffer): Buffer => { for (const e of elements(data)) return e.value; throw new RangeError('Empty element') }

/** DER of the mechanism list; signed to detect a downgrade. */
export const MECHANISMS = tlv(0x30, tlv(0x06, NTLM_OID))

export function initToken(ntlm: Uint8Array): Buffer {
  return tlv(0x60, tlv(0x06, SPNEGO_OID), tlv(0xa0, tlv(0x30, tlv(0xa0, MECHANISMS), tlv(0xa2, tlv(0x04, ntlm)))))
}

export function responseToken(ntlm: Uint8Array, mechListMic: Uint8Array): Buffer {
  return tlv(0xa1, tlv(0x30, tlv(0xa2, tlv(0x04, ntlm)), tlv(0xa3, tlv(0x04, mechListMic))))
}

/** Whether the token of the negotiate response offers NTLM. An empty token leaves the choice to the client. */
export function offersNtlm(token: Buffer): boolean {
  if (!token.length) return true
  try {
    const [oid, init] = [...elements(first(token))]
    if (!oid?.value.equals(SPNEGO_OID) || !init) return false
    for (const e of elements(first(init.value))) {
      if (e.tag === 0xa0) return [...elements(first(e.value))].some(m => m.value.equals(NTLM_OID))
    }
    return true
  } catch (e) {
    throw new BackendError('interoperability', 'Invalid SPNEGO token', { cause: e })
  }
}

export interface NegotiationResponse { rejected: boolean; token?: Buffer; mechListMic?: Buffer }

export function parseResponse(token: Buffer): NegotiationResponse {
  // Some servers answer with a bare NTLM message.
  if (token.subarray(0, 7).toString('latin1') === 'NTLMSSP') return { rejected: false, token }
  const out: NegotiationResponse = { rejected: false }
  try {
    for (const e of elements(first(first(token)))) {
      if (e.tag === 0xa0) out.rejected = first(e.value)[0] === 2
      else if (e.tag === 0xa2) out.token = first(e.value)
      else if (e.tag === 0xa3) out.mechListMic = first(e.value)
    }
  } catch (e) {
    throw new BackendError('interoperability', 'Invalid SPNEGO token', { cause: e })
  }
  return out
}
