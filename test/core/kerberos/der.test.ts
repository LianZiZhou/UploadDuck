import { describe, expect, it } from 'vitest'
import { DerReader, fields, flags, generalizedTime, integer, octets, only, readFlags, readInteger, readOctets, readString, readTime, sequence, sequenceOf, Tag, tlv } from '../../../src/core/kerberos/der.ts'
import { readError, readTgsReply } from '../../../src/core/kerberos/messages.ts'
import { error, newKey, tgsReply } from './kdc.ts'

const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex')

describe('DER', () => {
  it.each([[0, '020100'], [127, '02017f'], [128, '02020080'], [255, '020200ff'], [256, '02020100'], [-1, '0201ff'], [-128, '020180'], [-129, '0202ff7f'], [-138, '0202ff76'], [0x7fffffff, '02047fffffff'], [0xffffffff, '020500ffffffff'], [-0x80000000, '020480000000']])('encodes %i', (n, expected) => {
    expect(integer(n).toString('hex')).toBe(expected)
    expect(readInteger(hex(expected))).toBe(n)
  })
  it.each([[127, '047f'], [128, '048180'], [255, '0481ff'], [256, '04820100'], [65536, '0483010000']])('encodes %i bytes', (size, head) => {
    const data = octets(Buffer.alloc(size, 1))
    expect(data.subarray(0, head.length / 2).toString('hex')).toBe(head)
    expect(readOctets(data)).toEqual(Buffer.alloc(size, 1))
  })
  it('encodes times and flags', () => {
    expect(generalizedTime(1_000_000_000).toString('latin1')).toBe('\x18\x0f20010909014640Z')
    expect(readTime(generalizedTime(1_000_000_000))).toBe(1_000_000_000)
    expect(flags(0x40810010).toString('hex')).toBe('03050040810010')
    expect(readFlags(flags(0xffffffff))).toBe(0xffffffff)
  })
  it.each([
    ['indefinite length', '3080020101 0000'], ['length that is not minimal', '30810302 0101'], ['length with a leading zero', '3082008002'], ['length beyond the end', '3004020101'], ['huge length', '3084ffffffff'],
    ['length of five bytes', '30850000000001'], ['missing length', '30'], ['cut off length', '3082 01'], ['inner length beyond the outer one', '3003020201'], ['data after the end', '3003020101 00'], ['another tag', '3103020101'],
  ])('refuses %s', (_, data) => {
    expect(() => sequence(hex(data), f => readInteger(f.raw(Tag.INTEGER)))).toThrow(/Invalid Kerberos message/)
  })
  it.each([['', '0200'], ['zero byte', '02020001'], ['ff byte', '0202ffff'], ['six bytes', '0206010000000000'], ['more than 32 bits', '0205 01 00000000'], ['less than 32 bits', '0205 ff 7fffffff']])('refuses the integer with %s', (_, data) => { expect(() => readInteger(hex(data))).toThrow(/integer/) })
  it('refuses bad times, flags and unknown fields', () => {
    for (const text of ['20010909014640', '20011309014640Z', '20010909014640.5Z', '2001-09-0901464Z']) expect(() => readTime(tlv(Tag.TIME, Buffer.from(text)))).toThrow(/time/)
    expect(() => readFlags(hex('03020040'))).toThrow(/flags/)
    expect(() => sequence(fields({ 0: integer(1), 1: integer(2) }), f => f.read(0xa0))).toThrow(/unexpected data/)
    expect(() => readString(octets(Buffer.from('a')))).toThrow(/tag/)
    expect(() => sequenceOf(tlv(Tag.SEQUENCE, integer(1), octets(Buffer.alloc(1))), e => e.read(Tag.INTEGER))).toThrow(/tag/)
  })
  it('reads elements in order', () => {
    const reader = new DerReader(Buffer.concat([integer(1), octets(Buffer.from('a'))]))
    expect(reader.optional(Tag.OCTET_STRING)).toBeUndefined()
    expect(reader.raw(Tag.INTEGER)).toEqual(integer(1))
    expect(only(reader.raw(Tag.OCTET_STRING), Tag.OCTET_STRING).toString()).toBe('a')
    expect(reader.done).toBe(true)
  })
})

it('damaged messages only cause Kerberos errors', () => {
  const key = newKey(18), client = { type: 1, realm: 'QUACK.TEST', name: ['duck'] }, server = { type: 2, realm: 'QUACK.TEST', name: ['krbtgt', 'QUACK.TEST'] }
  const granting = { client, server, key, flags: 0, authTime: 0, startTime: 0, endTime: 0, renewTill: 0, ticket: Buffer.alloc(0) }
  const request = { server, options: 0, enctypes: [18], nonce: 5, time: { seconds: 0, microseconds: 0 } }
  const ticket = tlv(0x61, fields({ 0: integer(5), 1: tlv(Tag.STRING, Buffer.from('QUACK.TEST')), 2: fields({ 0: integer(2), 1: tlv(Tag.SEQUENCE, tlv(Tag.STRING, Buffer.from('krbtgt')), tlv(Tag.STRING, Buffer.from('QUACK.TEST'))) }), 3: integer(0) }))
  const reply = tgsReply({ client, server, sessionKey: newKey(18), key, nonce: 5, ticket, endTime: 1_800_000_000 })
  expect(readTgsReply(reply, granting, request).endTime).toBe(1_800_000_000)
  const failure = error(7, { realm: 'QUACK.TEST' })
  expect(readError(failure)?.code).toBe(7)
  for (const [message, read] of [[reply, (d: Buffer) => readTgsReply(d, granting, request)], [failure, readError]] as const) {
    for (let at = 0; at < message.length; at++) {
      for (const damaged of [message.subarray(0, at), Buffer.concat([message.subarray(0, at), Buffer.from([message[at]! ^ 0x81]), message.subarray(at + 1)])]) {
        try { read(damaged) } catch (e) { expect(e).toMatchObject({ name: 'BackendError', code: 'interoperability' }) }
      }
    }
  }
})
