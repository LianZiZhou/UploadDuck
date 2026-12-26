import { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { BackendError } from '../../../src/core/errors.ts'
import { Connection } from '../../../src/protocols/smb/connection.ts'
import { Command, empty, HeaderFlag, parseDirectory } from '../../../src/protocols/smb/messages.ts'
import { parseReferral } from '../../../src/protocols/smb/namespace.ts'
import { fromWire, toWire } from '../../../src/protocols/smb/names.ts'
import { Cipher, Dialect, hasOwnPermissions, SessionKeys, Signing } from '../../../src/protocols/smb/security.ts'
import { Status } from '../../../src/protocols/smb/status.ts'
import { fromFileTime, toFileTime } from '../../../src/protocols/smb/wire.ts'
import { createTestContext } from '../../support/context.ts'

/** What a peer or somebody on the way can send at the level of single messages. */
class Wire extends Duplex {
  readonly sent: Buffer[] = []
  #rest: Buffer = Buffer.alloc(0)
  override _read(): void {}
  override _write(chunk: Buffer, _: BufferEncoding, done: () => void): void {
    this.#rest = Buffer.concat([this.#rest, chunk])
    while (this.#rest.length >= 4 && this.#rest.length >= 4 + this.#rest.readUInt32BE()) {
      const end = 4 + this.#rest.readUInt32BE()
      this.sent.push(Buffer.from(this.#rest.subarray(4, end)))
      this.#rest = this.#rest.subarray(end)
    }
    done()
  }
  answer(request: Buffer, status: number, change: (reply: Buffer) => void = () => undefined): void {
    const reply = Buffer.alloc(4 + 64 + 9)
    reply.writeUInt32BE(73)
    const packet = reply.subarray(4)
    request.copy(packet, 0, 0, 48)
    packet.writeUInt32LE(status, 8)
    packet.writeUInt16LE(10, 14)
    packet.writeUInt32LE(HeaderFlag.RESPONSE, 16)
    packet.writeUInt32LE(0, 20)
    change(packet)
    this.push(reply)
  }
}
const later = () => new Promise(resolve => setImmediate(resolve))
const connect = (signing: number, cipher: number = Cipher.NONE) => {
  const wire = new Wire()
  const errors: string[] = []
  const connection = new Connection(wire, { log: createTestContext().log, timeout: 5000, onClose: e => errors.push(e.message) })
  connection.sessionId = 7n
  connection.keys = new SessionKeys({ dialect: Dialect.V311, cipher, signing, sessionKey: Buffer.alloc(16, 1), preauthHash: Buffer.alloc(64), signAll: true, encryptAll: cipher !== Cipher.NONE })
  return { wire, connection, errors }
}

describe('smb connection', () => {
  it('signs at most one cancellation per request', async () => {
    const { wire, connection } = connect(Signing.AES_GMAC)
    const controller = new AbortController()
    const pending = connection.exchange([empty(Command.ECHO)], { signal: controller.signal })
    await later()
    const interim = (id: bigint) => wire.answer(wire.sent[0]!, Status.PENDING, p => { p.writeUInt32LE(HeaderFlag.RESPONSE | HeaderFlag.ASYNC, 16); p.writeBigUInt64LE(id, 32) })
    interim(1n)
    await later()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'canceled' })
    // Anybody can forge interim replies, because they are not signed.
    for (const id of [2n, 3n]) interim(id)
    await later()
    const cancellations = wire.sent.filter(p => p.readUInt16LE(12) === Command.CANCEL)
    expect(cancellations.map(p => p.readBigUInt64LE(32))).toEqual([1n])
    connection.destroy(new BackendError('connection-lost'))
  })
  it('refuses unencrypted errors as answers to encrypted requests', async () => {
    for (const [status, code] of [[Status.FILE_CLOSED, 'interoperability'], [Status.NETWORK_NAME_DELETED, 'interoperability'], [Status.ACCESS_DENIED, 'interoperability'], [Status.USER_SESSION_DELETED, undefined]] as const) {
      const { wire, connection } = connect(Signing.AES_GMAC, Cipher.AES128_GCM)
      const pending = connection.exchange([empty(Command.ECHO)])
      await later()
      expect(wire.sent[0]!.readUInt32LE()).toBe(0x424d53fd)
      const request = Buffer.alloc(64)
      request.writeUInt32LE(0x424d53fe, 0); request.writeUInt16LE(64, 4); request.writeUInt16LE(Command.ECHO, 12)
      wire.answer(request, status)
      // Only a server that has lost the session cannot encrypt.
      if (code) await expect(pending).rejects.toMatchObject({ code })
      else expect((await pending)[0]!.status).toBe(status)
      connection.destroy(new BackendError('connection-lost'))
    }
  })
  it('never uses a nonce of AES-GCM twice', () => {
    const keys = new SessionKeys({ dialect: Dialect.V311, cipher: Cipher.AES128_GCM, signing: Signing.AES_GMAC, sessionKey: Buffer.alloc(16, 1), preauthHash: Buffer.alloc(64), signAll: true, encryptAll: true })
    const nonces = Array.from({ length: 1000 }, () => keys.seal([Buffer.from('x')], 7n)[0]!.toString('hex', 20, 32))
    expect(new Set(nonces).size).toBe(1000)
  })
})

describe('smb hostile input', () => {
  it('rejects entries of a folder that overlap', () => {
    const entry = (next: number, name: string) => { const e = Buffer.alloc(80 + name.length * 2); e.writeUInt32LE(next, 0); e.writeUInt32LE(name.length * 2, 60); e.write(name, 80, 'utf16le'); return e }
    const packet = (data: Buffer) => { const head = Buffer.alloc(72); head.writeUInt16LE(72, 66); head.writeUInt32LE(data.length, 68); return Buffer.concat([head, data]) }
    expect(parseDirectory(packet(Buffer.concat([entry(88, 'abcd'), entry(0, 'x')]))).map(e => e.name)).toEqual(['abcd', 'x'])
    expect(() => parseDirectory(packet(Buffer.concat([entry(1, 'a'.repeat(500)), Buffer.alloc(4000)])))).toThrow(RangeError)
  })
  it('limits the targets of a DFS referral', () => {
    const data = Buffer.alloc(200)
    data.writeUInt16LE(65535, 2)
    data.writeUInt16LE(1, 8) // Version 1 with size 0: every entry is the same one.
    expect(parseReferral(data).targets.length).toBeLessThanOrEqual(32)
  })
  it('maps names without ambiguity', () => {
    for (const stored of ['a\uf022b', 'end\uf029', 'end\uf028', '\uf001x', 'two.\uf029']) expect(toWire(fromWire(stored, true), true)).toBe(stored)
    for (const stored of ['a\uf029b', 'a\uf028b']) expect(fromWire(stored, true)).toBe(stored)
    for (const stored of ['.\uf029', '\uf029']) expect(['.', '..']).not.toContain(fromWire(stored, true))
    for (const name of ['', '.', '..', 'a\0', 'a:b', 'a\\b']) expect(() => toWire(name, false)).toThrow('Invalid file name')
  })
})

describe('smb values', () => {
  it('converts times from 1601 on', () => {
    for (const ms of [0, 315532799999, Date.UTC(1979, 11, 31), Date.UTC(1969, 6, 20, 20, 17, 40, 123), Date.UTC(1602, 0, 1), Date.UTC(2107, 1, 7)]) expect(fromFileTime(toFileTime(ms))).toBe(ms)
    // 0 would mean that the time stays as it is, and negative values have other meanings.
    expect(toFileTime(Date.UTC(1500, 0, 1))).toBe(1n)
  })
  it('recognises permissions that do not come from the folder', () => {
    const descriptor = (control: number, ...flags: number[]) => {
      const out = Buffer.alloc(28 + flags.length * 20)
      out.writeUInt16LE(control, 2); out.writeUInt32LE(20, 16); out.writeUInt16LE(flags.length, 24)
      flags.forEach((f, i) => { out[28 + i * 20 + 1] = f; out.writeUInt16LE(20, 28 + i * 20 + 2) })
      return out
    }
    expect(hasOwnPermissions(descriptor(0x8404, 0x10, 0x10))).toBe(false)
    expect(hasOwnPermissions(descriptor(0x8404, 0x10, 0))).toBe(true)
    expect(hasOwnPermissions(descriptor(0x9404))).toBe(true)
    expect(hasOwnPermissions(descriptor(0x8000))).toBe(false)
  })
})
