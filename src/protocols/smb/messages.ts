import type { Operation } from './connection.ts'
import { fromFileTime, padding, slice, toFileTime, utf16 } from './wire.ts'

/** Message bodies of [MS-SMB2] 2.2. Offsets inside messages count from the start of the 64 byte header. */
export const HEADER = 64

export const Command = {
  NEGOTIATE: 0, SESSION_SETUP: 1, LOGOFF: 2, TREE_CONNECT: 3, TREE_DISCONNECT: 4, CREATE: 5, CLOSE: 6, FLUSH: 7, READ: 8, WRITE: 9,
  LOCK: 10, IOCTL: 11, CANCEL: 12, ECHO: 13, QUERY_DIRECTORY: 14, CHANGE_NOTIFY: 15, QUERY_INFO: 16, SET_INFO: 17, OPLOCK_BREAK: 18,
} as const
export const COMMAND_NAMES = Object.keys(Command)

export const Access = {
  READ_DATA: 0x1, WRITE_DATA: 0x2, READ_ATTRIBUTES: 0x80, WRITE_ATTRIBUTES: 0x100, DELETE: 0x10000, READ_CONTROL: 0x20000, WRITE_DAC: 0x40000, SYNCHRONIZE: 0x100000,
  /** Read, write and query a named pipe. */
  PIPE: 0x12019f,
} as const
export const Share = { NONE: 0, READ: 1, ALL: 7 } as const
export const Disposition = { OPEN: 1, CREATE: 2, OPEN_IF: 3, OVERWRITE_IF: 5 } as const
export const Options = { DIRECTORY: 0x1, SEQUENTIAL_ONLY: 0x4, NON_DIRECTORY: 0x40, OPEN_REPARSE_POINT: 0x200000 } as const
export const Attribute = { READONLY: 0x1, HIDDEN: 0x2, SYSTEM: 0x4, DIRECTORY: 0x10, ARCHIVE: 0x20, NORMAL: 0x80, REPARSE_POINT: 0x400 } as const
const FileInfo = { BASIC: 4, RENAME: 10, DISPOSITION: 13, END_OF_FILE: 20, ID_FULL_DIRECTORY: 38 } as const
const FS_FULL_SIZE = 7
const INFO_FILE = 1
const INFO_FILESYSTEM = 2
const INFO_SECURITY = 3
/** Selects the access control list of a security descriptor. */
const DACL = 4
export const Fsctl = {
  DFS_GET_REFERRALS: 0x00060194, GET_REPARSE_POINT: 0x000900a8, PIPE_TRANSCEIVE: 0x0011c017, ENUMERATE_SNAPSHOTS: 0x00144064,
  REQUEST_RESUME_KEY: 0x00140078, COPYCHUNK: 0x001440f2, VALIDATE_NEGOTIATE_INFO: 0x00140204,
} as const
export const HeaderFlag = { RESPONSE: 0x1, ASYNC: 0x2, RELATED: 0x4, SIGNED: 0x8, DFS: 0x10000000 } as const
export const LockFlag = { SHARED: 0x1, UNLOCK: 0x4, FAIL_IMMEDIATELY: 0x10 } as const

/** Stands for the file opened by the preceding CREATE of the same chain. */
export const RELATED_FILE = Buffer.alloc(16, 0xff)

export interface FileStatus {
  size: number
  attributes: number
  created?: number
  accessed?: number
  modified?: number
}

function body(structureSize: number, length = structureSize & ~1): Buffer {
  const b = Buffer.alloc(length)
  b.writeUInt16LE(structureSize)
  return b
}
/** Variable parts must not be empty: the structure size counts their first byte. */
const withBuffer = (fixed: Buffer, ...buffer: Buffer[]): Buffer => {
  const out = Buffer.concat([fixed, ...buffer])
  return out.length > fixed.length ? out : Buffer.concat([fixed, Buffer.alloc(1)])
}
const bigint = (n: number): bigint => BigInt(n)

/** `previous` is a session of the same user whose connection was lost, which the server ends now. */
export function sessionSetup(token: Buffer, securityMode: number, previous: bigint): Operation {
  const b = body(25)
  b[3] = securityMode
  b.writeUInt32LE(1, 4) // Capabilities: DFS
  b.writeUInt16LE(HEADER + b.length, 12)
  b.writeUInt16LE(token.length, 14)
  b.writeBigUInt64LE(previous, 16)
  return { command: Command.SESSION_SETUP, body: withBuffer(b, token) }
}

export function treeConnect(path: string): Operation {
  const name = utf16(path)
  const b = body(9)
  b.writeUInt16LE(HEADER + b.length, 4)
  b.writeUInt16LE(name.length, 6)
  return { command: Command.TREE_CONNECT, body: withBuffer(b, name) }
}

export const empty = (command: number): Operation => ({ command, body: body(4) })

export interface CreateParameters {
  name: string
  access: number
  share?: number
  disposition?: number
  options?: number
  attributes?: number
  /** Opens the file as it was at this time (100 ns since 1601). */
  snapshot?: bigint | undefined
}
export function create(p: CreateParameters): Operation {
  const b = body(57)
  const name = utf16(p.name)
  b.writeUInt32LE(2, 4) // Impersonation
  b.writeUInt32LE((p.access | Access.SYNCHRONIZE) >>> 0, 24)
  b.writeUInt32LE(p.attributes ?? 0, 28)
  b.writeUInt32LE(p.share ?? Share.ALL, 32)
  b.writeUInt32LE(p.disposition ?? Disposition.OPEN, 36)
  b.writeUInt32LE(p.options ?? 0, 40)
  b.writeUInt16LE(HEADER + b.length, 44)
  b.writeUInt16LE(name.length, 46)
  if (p.snapshot === undefined) return { command: Command.CREATE, body: withBuffer(b, name) }
  // One create context: SMB2_CREATE_TIMEWARP_TOKEN
  const pad = Buffer.alloc(padding(b.length + name.length))
  const context = Buffer.alloc(32)
  context.writeUInt16LE(16, 4); context.writeUInt16LE(4, 6)
  context.writeUInt16LE(24, 10); context.writeUInt32LE(8, 12)
  context.write('TWrp', 16, 'latin1')
  context.writeBigUInt64LE(p.snapshot, 24)
  b.writeUInt32LE(HEADER + b.length + name.length + pad.length, 48)
  b.writeUInt32LE(context.length, 52)
  return { command: Command.CREATE, body: Buffer.concat([b, name, pad, context]) }
}
export function parseCreate(packet: Buffer): { id: Buffer; status: FileStatus } {
  return { id: Buffer.from(slice(packet, HEADER + 64, 16)), status: parseStatus(packet, HEADER + 8, HEADER + 48, HEADER + 56) }
}

function parseStatus(packet: Buffer, times: number, size: number, attributes: number): FileStatus {
  const time = (i: number) => fromFileTime(packet.readBigUInt64LE(times + i * 8))
  const created = time(0), accessed = time(1), modified = time(2)
  return {
    size: Number(packet.readBigUInt64LE(size)), attributes: packet.readUInt32LE(attributes),
    ...(created !== undefined && { created }), ...(accessed !== undefined && { accessed }), ...(modified !== undefined && { modified }),
  }
}

export function close(id: Buffer, queryStatus = false): Operation {
  const b = body(24)
  b.writeUInt16LE(queryStatus ? 1 : 0, 2)
  id.copy(b, 8)
  return { command: Command.CLOSE, body: b }
}
/** Undefined when the server did not return the attributes. */
export function parseClose(packet: Buffer): FileStatus | undefined {
  return packet.readUInt16LE(HEADER + 2) & 1 ? parseStatus(packet, HEADER + 8, HEADER + 48, HEADER + 56) : undefined
}

export function flush(id: Buffer): Operation {
  const b = body(24)
  id.copy(b, 8)
  return { command: Command.FLUSH, body: b }
}

export function read(id: Buffer, offset: number, length: number): Operation {
  const b = body(49)
  b[2] = HEADER + 16 // Preferred offset of the data in the response
  b.writeUInt32LE(length, 4)
  b.writeBigUInt64LE(bigint(offset), 8)
  id.copy(b, 16)
  return { command: Command.READ, body: withBuffer(b), payload: length }
}
export function parseRead(packet: Buffer): Buffer {
  return slice(packet, packet.readUInt8(HEADER + 2), packet.readUInt32LE(HEADER + 4))
}

export function write(id: Buffer, offset: number, data: Buffer): Operation {
  const b = body(49)
  b.writeUInt16LE(HEADER + b.length, 2)
  b.writeUInt32LE(data.length, 4)
  b.writeBigUInt64LE(bigint(offset), 8)
  id.copy(b, 16)
  return { command: Command.WRITE, body: b, data, payload: data.length }
}
export function parseWrite(packet: Buffer): number { return packet.readUInt32LE(HEADER + 4) }

export function lock(id: Buffer, flags: number): Operation {
  const b = body(48)
  b.writeUInt16LE(1, 2)
  id.copy(b, 8)
  b.writeBigUInt64LE(0x7fffffffffffffffn, 32)
  b.writeUInt32LE(flags, 40)
  return { command: Command.LOCK, body: b }
}

export const NO_FILE = RELATED_FILE
export function ioctl(id: Buffer, code: number, input: Buffer, maxOutput: number): Operation {
  const b = body(57)
  b.writeUInt32LE(code, 4)
  id.copy(b, 8)
  b.writeUInt32LE(HEADER + b.length, 24)
  b.writeUInt32LE(input.length, 28)
  b.writeUInt32LE(maxOutput, 44)
  b.writeUInt32LE(1, 48) // FSCTL
  return { command: Command.IOCTL, body: withBuffer(b, input), payload: Math.max(input.length, maxOutput) }
}
export function parseIoctl(packet: Buffer): Buffer {
  const length = packet.readUInt32LE(HEADER + 36)
  return length ? slice(packet, packet.readUInt32LE(HEADER + 32), length) : Buffer.alloc(0)
}

export function queryDirectory(id: Buffer, pattern: string, maxOutput: number): Operation {
  const name = utf16(pattern)
  const b = body(33)
  b[2] = FileInfo.ID_FULL_DIRECTORY
  id.copy(b, 8)
  b.writeUInt16LE(HEADER + b.length, 24)
  b.writeUInt16LE(name.length, 26)
  b.writeUInt32LE(maxOutput, 28)
  return { command: Command.QUERY_DIRECTORY, body: withBuffer(b, name), payload: maxOutput }
}

export interface DirectoryEntry extends FileStatus {
  name: string
  /** Kind of reparse point, 0 for ordinary files. */
  reparseTag: number
}
export function parseDirectory(packet: Buffer): DirectoryEntry[] {
  const data = parseBuffer(packet)
  const out: DirectoryEntry[] = []
  for (let i = 0; i < data.length;) {
    const status = parseStatus(data, i + 8, i + 40, i + 56)
    const nameLength = data.readUInt32LE(i + 60)
    const name = slice(data, i + 80, nameLength).toString('utf16le')
    if (name !== '.' && name !== '..') out.push({ ...status, name, reparseTag: status.attributes & Attribute.REPARSE_POINT ? data.readUInt32LE(i + 64) : 0 })
    const next = data.readUInt32LE(i)
    if (!next) break
    if (next < 80 + nameLength) throw new RangeError('Entries of a folder overlap')
    i += next
  }
  return out
}

/** Buffer of QUERY_DIRECTORY and QUERY_INFO responses. */
function parseBuffer(packet: Buffer): Buffer {
  return slice(packet, packet.readUInt16LE(HEADER + 2), packet.readUInt32LE(HEADER + 4))
}

export function queryFileSystemSize(id: Buffer): Operation {
  const b = body(41)
  b[2] = INFO_FILESYSTEM; b[3] = FS_FULL_SIZE
  b.writeUInt32LE(32, 4)
  id.copy(b, 24)
  return { command: Command.QUERY_INFO, body: withBuffer(b) }
}
export function parseFileSystemSize(packet: Buffer): { total: number; available: number; free: number } {
  const data = parseBuffer(packet)
  const unit = data.readUInt32LE(24) * data.readUInt32LE(28)
  const bytes = (at: number) => Number(data.readBigUInt64LE(at)) * unit
  return { total: bytes(0), available: bytes(8), free: bytes(16) }
}

/** Self-relative security descriptor with the access control list. */
export function querySecurity(id: Buffer): Operation {
  const b = body(41)
  b[2] = INFO_SECURITY
  b.writeUInt32LE(65536, 4)
  b.writeUInt32LE(DACL, 16)
  id.copy(b, 24)
  return { command: Command.QUERY_INFO, body: withBuffer(b), payload: 65536 }
}
export const parseSecurity = parseBuffer
export function setSecurity(id: Buffer, descriptor: Buffer): Operation {
  const o = setInfo(id, 0, descriptor)
  o.body[2] = INFO_SECURITY
  o.body.writeUInt32LE(DACL, 12)
  return o
}

function setInfo(id: Buffer, kind: number, data: Buffer): Operation {
  const b = body(33)
  b[2] = INFO_FILE; b[3] = kind
  b.writeUInt32LE(data.length, 4)
  b.writeUInt16LE(HEADER + b.length, 8)
  id.copy(b, 16)
  return { command: Command.SET_INFO, body: withBuffer(b, data) }
}
/** Fields that are left out stay unchanged. */
export function setBasicInfo(id: Buffer, info: { created?: number | undefined; modified?: number | undefined; attributes?: number }): Operation {
  const data = Buffer.alloc(40)
  if (info.created !== undefined) data.writeBigUInt64LE(toFileTime(info.created), 0)
  if (info.modified !== undefined) data.writeBigUInt64LE(toFileTime(info.modified), 16)
  data.writeUInt32LE(info.attributes ?? 0, 32)
  return setInfo(id, FileInfo.BASIC, data)
}
export function setRename(id: Buffer, target: string, replace: boolean): Operation {
  const name = utf16(target)
  // Servers reject buffers shorter than the structure with its padding.
  const data = Buffer.alloc(Math.max(24, 20 + name.length))
  data[0] = replace ? 1 : 0
  data.writeUInt32LE(name.length, 16)
  name.copy(data, 20)
  return setInfo(id, FileInfo.RENAME, data)
}
export const setDeletion = (id: Buffer): Operation => setInfo(id, FileInfo.DISPOSITION, Buffer.from([1]))
export function setEndOfFile(id: Buffer, size: number): Operation {
  const data = Buffer.alloc(8)
  data.writeBigUInt64LE(bigint(size))
  return setInfo(id, FileInfo.END_OF_FILE, data)
}

/** Error data; SMB 3.1.1 wraps it into error contexts. */
export function parseError(packet: Buffer): Buffer {
  if (packet.length < HEADER + 8 || packet.readUInt16LE(HEADER) !== 9) return Buffer.alloc(0)
  const data = packet.subarray(HEADER + 8, HEADER + 8 + packet.readUInt32LE(HEADER + 4))
  return packet[HEADER + 2] && data.length >= 8 ? data.subarray(8, 8 + data.readUInt32LE(0)) : data
}
