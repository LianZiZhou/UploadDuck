import { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { SftpClient } from '../../../src/protocols/sftp/sftp.ts'
import { string, uint32, uint8, WireReader } from '../../../src/protocols/sftp/wire.ts'

/** A server that answers requests with whatever `reply` returns. */
function channel(reply: (type: number, id: number) => Buffer | undefined, version: Buffer = string(Buffer.concat([uint8(2), uint32(3)]))): Duplex {
  const stream: Duplex = new Duplex({
    read() {},
    write(data: Buffer, _, done) {
      const packet = new WireReader(new WireReader(data).string())
      const type = packet.uint8()
      const answer = type === 1 ? version : reply(type, packet.uint32())
      // Packets arrive in arbitrary pieces.
      if (answer) for (let i = 0; i < answer.length; i += 3) stream.push(answer.subarray(i, i + 3))
      done()
    },
  })
  return stream
}
const status = (id: number, code: number, ...rest: Buffer[]) => string(Buffer.concat([uint8(101), uint32(id), uint32(code), ...rest]))
const path = Buffer.from('/x')

describe('SFTP client', () => {
  it('gives up servers that stop answering', async () => {
    const client = await SftpClient.start(channel(() => undefined), 50)
    await new Promise(r => setTimeout(r, 100)) // idle connections are fine
    await expect(Promise.all([client.remove(path), client.rmdir(path)])).rejects.toMatchObject({ code: 'connection-timeout', retriable: true })
    await expect(client.remove(path)).rejects.toMatchObject({ code: 'connection-timeout' })
  })
  it('waits for slow operations', async () => {
    const stream = channel((type, id) => { if (type === 200) setTimeout(() => stream.push(status(id, 0)), 200); return undefined })
    const client = await SftpClient.start(stream, 50)
    await client.extendedStatus('copy-data', [], { slow: true })
  })
  it('explains text in the protocol stream', async () => {
    await expect(SftpClient.start(channel(() => undefined, Buffer.from('Welcome to the server!\n')), 1000)).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining('login script') })
  })
  it.each([
    [2, 'not-found'], [3, 'access-denied'], [4, 'interoperability'], [8, 'unsupported'], [11, 'conflict'], [14, 'quota-exceeded'], [99, 'interoperability'],
  ])('maps status %i to %s', async (code, expected) => {
    // Old servers leave out message and language.
    const client = await SftpClient.start(channel((_, id) => status(id, code)), 1000)
    await expect(client.remove(path, { path: '/x' })).rejects.toMatchObject({ code: expected, path: '/x', status: code, message: expect.stringMatching(/\w/) })
  })
  it.each([['No space left on device', 'quota-exceeded'], ['File exists', 'conflict'], ['Directory not empty', 'conflict'], ['Target does not exist', 'interoperability'], ['Failure', 'interoperability']])('understands the message %s', async (message, code) => {
    const client = await SftpClient.start(channel((_, id) => status(id, 4, string(message), string('en'))), 1000)
    await expect(client.remove(path)).rejects.toMatchObject({ code })
  })
  it('survives incomplete packets', async () => {
    // Later than the request, as an exception would not reach anybody then.
    const stream = channel(() => { setTimeout(() => stream.push(string(uint8(101))), 10); return undefined })
    const client = await SftpClient.start(stream, 1000)
    await expect(client.remove(path)).rejects.toMatchObject({ code: 'interoperability' })
  })
  it('takes an empty list of names for the end of the folder', async () => {
    const client = await SftpClient.start(channel((_, id) => string(Buffer.concat([uint8(104), uint32(id), uint32(0)]))), 1000)
    expect(await client.readdir(Buffer.from('handle'))).toBeUndefined()
  })
  it('rejects more data than it has asked for', async () => {
    const client = await SftpClient.start(channel((_, id) => string(Buffer.concat([uint8(103), uint32(id), string('too much')]))), 1000)
    await expect(client.read(Buffer.from('handle'), 0, 4)).rejects.toMatchObject({ code: 'interoperability' })
    expect((await client.read(Buffer.from('handle'), 0, 8))?.toString()).toBe('too much')
  })
  it('addresses positions above 4 GiB', async () => {
    const offsets: bigint[] = []
    const stream: Duplex = channel((_, id) => status(id, 0))
    const send = stream._write.bind(stream)
    stream._write = (data: Buffer, encoding, done) => { if (data[4] === 6) offsets.push(data.readBigUInt64BE(4 + 5 + 4 + 6)); send(data, encoding, done) }
    const client = await SftpClient.start(stream, 1000)
    await client.write(Buffer.from('handle'), 5 * 2 ** 40 + 7, Buffer.from('x'))
    expect(offsets).toEqual([5n * 2n ** 40n + 7n])
  })
  it('closes a handle that arrives after the cancellation', async () => {
    const requests: number[] = []
    const stream = channel((type, id) => {
      requests.push(type)
      if (type === 3) { setTimeout(() => stream.push(string(Buffer.concat([uint8(102), uint32(id), string('handle')]))), 50); return undefined }
      return status(id, 0)
    })
    const client = await SftpClient.start(stream, 1000)
    await expect(client.open(path, 1, {}, { signal: AbortSignal.timeout(10) })).rejects.toMatchObject({ code: 'canceled' })
    await expect.poll(() => requests).toEqual([3, 4])
  })
})
