import { BackendError } from '../../core/errors.ts'
import { Access, close, create, Fsctl, ioctl, parseCreate, parseIoctl, parseRead, read } from './messages.ts'
import { expectStatus, interruptible } from './server.ts'
import type { Server } from './server.ts'
import { Status } from './status.ts'
import { padding, slice, utf16 } from './wire.ts'

export interface ShareInfo {
  name: string
  comment: string
  kind: 'disk' | 'printer' | 'device' | 'ipc'
  /** Administrative share such as `C$`. */
  special: boolean
}

const SRVSVC = Buffer.from('c84f324b7016d30112785a47bf6ee18803000000', 'hex')
const NDR = Buffer.from('045d888aeb1cc9119fe808002b10486002000000', 'hex')
const Pdu = { REQUEST: 0, RESPONSE: 2, FAULT: 3, BIND: 11, BIND_ACK: 12 } as const
const LAST_FRAGMENT = 2
const FRAGMENT_SIZE = 4280
const NET_SHARE_ENUM = 15
const ERROR_ACCESS_DENIED = 5
const CHUNK = 65536
/** Enough for many thousand shares. */
const MAX_ANSWER = 16 * 1024 * 1024

function pdu(type: number, call: number, body: Buffer): Buffer {
  const head = Buffer.from([5, 0, type, 3, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  head.writeUInt16LE(head.length + body.length, 8)
  head.writeUInt32LE(call, 12)
  return Buffer.concat([head, body])
}
const words = (...values: number[]): Buffer => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32LE(v, i * 4)); return b }

/** NetrShareEnum at information level 1 ([MS-SRVS] 3.1.4.8) over the named pipe `srvsvc`. */
export async function listShares(server: Server, signal?: AbortSignal): Promise<ShareInfo[]> {
  const ipc = await server.tree('IPC$', signal)
  const on = { treeId: ipc.id, encrypt: ipc.encrypt }
  const path = '/IPC$/srvsvc'
  const release = (packet: Buffer) => server.chain([{ ...close(parseCreate(packet).id), ...on }]).then(() => undefined, () => undefined)
  const [opened] = await server.chain([{ ...create({ name: 'srvsvc', access: Access.PIPE }), ...on }], {
    signal, note: path, onLate: ([r]) => { if (r?.status === Status.SUCCESS) void release(r.packet) },
  })
  const { id } = parseCreate(expectStatus(opened!, path).packet)

  let buffered: Buffer = Buffer.alloc(0)
  const receive = async (length: number): Promise<void> => {
    while (buffered.length < length) {
      const [reply] = await server.chain([{ ...read(id, 0, CHUNK), ...on }], { signal })
      const data = parseRead(expectStatus(reply!, path, Status.BUFFER_OVERFLOW).packet)
      if (!data.length) throw new BackendError('interoperability', 'The list of shares ends unexpectedly')
      buffered = Buffer.concat([buffered, data])
    }
  }
  /** Sends one message and returns the bodies of all fragments of the answer behind their fixed part of 8 bytes. */
  const transact = async (message: Buffer, expected: number): Promise<Buffer> => {
    const [reply] = await server.chain([{ ...ioctl(id, Fsctl.PIPE_TRANSCEIVE, message, CHUNK), ...on }], { signal })
    buffered = parseIoctl(expectStatus(reply!, path, Status.BUFFER_OVERFLOW).packet)
    const fragments: Buffer[] = []
    for (let size = 0; ;) {
      await receive(16)
      const length = buffered.readUInt16LE(8), type = buffered[2]
      if (length < 24) throw new BackendError('interoperability', 'Invalid RPC message')
      await receive(length)
      if (type === Pdu.FAULT) throw new BackendError('access-denied', `The server refuses to list its shares (0x${buffered.readUInt32LE(24).toString(16)})`)
      if (type !== expected) throw new BackendError('interoperability', 'The server refuses to list its shares')
      const last = (buffered[3]! & LAST_FRAGMENT) !== 0
      fragments.push(buffered.subarray(24, length))
      if ((size += length) > MAX_ANSWER) throw new BackendError('interoperability', 'The list of shares is too long')
      buffered = buffered.subarray(length)
      if (last) return Buffer.concat(fragments)
    }
  }

  try {
    const sizes = Buffer.alloc(8)
    sizes.writeUInt16LE(FRAGMENT_SIZE, 0); sizes.writeUInt16LE(FRAGMENT_SIZE, 2)
    await transact(pdu(Pdu.BIND, 1, Buffer.concat([sizes, words(1, 0x00010000), SRVSVC, NDR])), Pdu.BIND_ACK)
    const name = utf16(`\\\\${server.host}\0`)
    const stub = Buffer.concat([
      words(0x20000, name.length / 2, 0, name.length / 2), name, Buffer.alloc(padding(name.length, 4)),
      words(1, 1, 0x20004, 0, 0), words(0xffffffff, 0x20008, 0),
    ])
    return parseShares(await transact(pdu(Pdu.REQUEST, 2, Buffer.concat([words(stub.length, NET_SHARE_ENUM << 16), stub])), Pdu.RESPONSE))
  } finally {
    await interruptible(release(opened!.packet), signal).catch(() => undefined)
  }
}

/** NDR encoded result: pointers come first, the strings they refer to follow in the same order. */
export function parseShares(stub: Buffer): ShareInfo[] {
  const result = stub.readUInt32LE(stub.length - 4)
  if (result === ERROR_ACCESS_DENIED) throw new BackendError('access-denied', 'The account is not allowed to list the shares')
  if (result !== 0) throw new BackendError('interoperability', `The server failed to list its shares (error ${result})`)
  const count = stub.readUInt32LE(12)
  if (!count || !stub.readUInt32LE(16)) return []
  const entries = 24
  let at = entries + count * 12
  const string = (pointer: number): string => {
    if (!pointer) return ''
    const length = stub.readUInt32LE(at + 8) * 2
    const text = slice(stub, at + 12, length).toString('utf16le').replace(/\0.*$/s, '')
    at += 12 + length + padding(length, 4)
    return text
  }
  return Array.from({ length: count }, (_, i) => {
    const entry = entries + i * 12
    const type = stub.readUInt32LE(entry + 4)
    const name = string(stub.readUInt32LE(entry)), comment = string(stub.readUInt32LE(entry + 8))
    return { name, comment, kind: (['disk', 'printer', 'device', 'ipc'] as const)[type & 3]!, special: type >= 0x80000000 }
  })
}
