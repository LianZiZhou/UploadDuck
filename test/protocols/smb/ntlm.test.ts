import { describe, expect, it } from 'vitest'
import { Rc4 } from '../../../src/protocols/smb/crypto.ts'
import { clientBlob, hmacMd5, messageIntegrity, MessageSigner, NtlmClient, parseChallenge, passwordKey, proof } from '../../../src/protocols/smb/ntlm.ts'
import { initToken, MECHANISMS, offersNtlm, parseResponse } from '../../../src/protocols/smb/spnego.ts'
import { utf16 } from '../../../src/protocols/smb/wire.ts'
import { ccm311, gcm311 } from './vectors.ts'

const hex = (h: string) => Buffer.from(h.replace(/\s/g, ''), 'hex')
/** The security buffer of a session setup message. */
const blob = (packet: string, at: number) => { const p = hex(packet); return p.subarray(p.readUInt16LE(at), p.readUInt16LE(at) + p.readUInt16LE(at + 2)) }
const field = (message: Buffer, at: number) => message.subarray(message.readUInt32LE(at + 4), message.readUInt32LE(at + 4) + message.readUInt16LE(at))
/** Negotiated flags of the examples: 128 bit, key exchange, extended session security, sign. */
const FLAGS = 0xe2888215

describe('smb login', () => {
  it('computes the NTLMv2 example of [MS-NLMP] 4.2.4', () => {
    const key = passwordKey({ user: 'User', domain: 'Domain', password: 'Password' })
    expect(key.toString('hex')).toBe('0c868a403bfd7a93a3001ef22ef02e3f')
    const info = Buffer.concat([hex('02000c00'), utf16('Domain'), hex('01000c00'), utf16('Server'), hex('00000000')])
    const temp = clientBlob(0n, hex('aaaaaaaaaaaaaaaa'), info)
    const answer = proof(key, hex('0123456789abcdef'), temp)
    expect(answer.toString('hex')).toBe('68cd0ab851e51c96aabc927bebef6a1c')
    const base = hmacMd5(key, answer)
    expect(base.toString('hex')).toBe('8de40ccadbc14a82f15cb0ad0de95ca3')
    expect(new Rc4(base).update(Buffer.alloc(16, 0x55)).toString('hex')).toBe('c5dad2544fc9799094ce1ce90bc9d03e')
  })
  it('computes the login that Microsoft published for its SMB 3.1.1 trace', () => {
    const key = passwordKey({ user: 'administrator', domain: 'SUT311', password: 'Password01!' })
    expect(key.toString('hex')).toBe('aee3959b44a815f1eb28c9511b4f533b')
    const temp = hex('0101000000000000a1a1f5adcbaed001bc4ad05f223cc90f0000000002000c0053005500540033003100310001000c0053005500540033003100310004000c005300550054003300310031'
      + '0003000c0053005500540033003100310007000800a1a1f5adcbaed00106000400020000000800300030000000000000000000000000300000b61fefcaa857ea57bf1edcebf8974b8e0eba'
      + '5a6dfd9d07a31d11b548f8c9d0cc0a001000000000000000000000000000000000000900160063006900660073002f00530055005400330031003100000000000000000000000000')
    const answer = proof(key, hex('0d1d8ba31179d008'), temp)
    expect(answer.toString('hex')).toBe('63078eb639fe03e20a231c3ae3bf2308')
    expect(new Rc4(hmacMd5(key, answer)).update(hex('3b9bdff38f5ee8f9663f11a0f4c03a78')).toString('hex')).toBe('270e1ba896585eeb7af3472d3b4c75a7')
  })
  it('verifies the message integrity codes of Windows', () => {
    for (const v of [gcm311, ccm311]) {
      const negotiate = blob(v.setupRequest1, 76), challenge = parseResponse(blob(v.setupResponse1, 68)).token!
      const response = parseResponse(blob(v.setupRequest2, 76))
      const authenticate = Buffer.from(response.token!)
      const mic = Buffer.from(authenticate.subarray(72, 88))
      authenticate.fill(0, 72, 88)
      expect(messageIntegrity(hex(v.sessionKey), negotiate.subarray(negotiate.indexOf('NTLMSSP')), challenge, authenticate)).toEqual(mic)
      expect(new MessageSigner(hex(v.sessionKey), 'client-to-server', FLAGS).sign(MECHANISMS)).toEqual(response.mechListMic)
      expect(new MessageSigner(hex(v.sessionKey), 'server-to-client', FLAGS).sign(MECHANISMS)).toEqual(parseResponse(blob(v.setupResponse2, 68)).mechListMic)
    }
  })
  it('answers a challenge of Windows with a consistent message', () => {
    const challenge = parseResponse(blob(gcm311.setupResponse1, 68)).token!
    const client = new NtlmClient({ user: 'jürgen', domain: '.', password: 'secret' }, 'files.example')
    const message = client.authenticate(challenge)
    expect(field(message, 28).toString('utf16le')).toBe('SUT311')
    expect(field(message, 36).toString('utf16le')).toBe('jürgen')
    const nt = field(message, 20)
    const key = passwordKey({ user: 'jürgen', domain: 'SUT311', password: 'secret' })
    expect(proof(key, parseChallenge(challenge).challenge, nt.subarray(16))).toEqual(nt.subarray(0, 16))
    expect(nt.includes(utf16('cifs/files.example'))).toBe(true)
    expect(new Rc4(hmacMd5(key, nt.subarray(0, 16))).update(field(message, 52))).toEqual(client.sessionKey)
    const mic = Buffer.from(message.subarray(72, 88))
    message.fill(0, 72, 88)
    expect(messageIntegrity(client.sessionKey, client.negotiate(), challenge, message)).toEqual(mic)
  })
  it('encodes SPNEGO like Windows', () => {
    const recorded = blob(gcm311.setupRequest1, 76)
    expect(initToken(recorded.subarray(recorded.indexOf('NTLMSSP')))).toEqual(recorded)
    expect(offersNtlm(blob(gcm311.negotiateResponse, 120))).toBe(true)
    expect(offersNtlm(hex('601806062b0601050502a00e300ca00a300806062b0601050202'))).toBe(false)
    expect(() => offersNtlm(hex('6082'))).toThrowError(expect.objectContaining({ code: 'interoperability' }))
  })
})