import type { ItemType } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { checkPath } from './catalog.ts'
import type { IrodsConnection } from './connection.ts'
import type { Field } from './packing.ts'
import { keyValues, numberOf, pack, textOf } from './packing.ts'

/** Open flags have the values of Linux, whatever the platform of client and server. */
export const O_RDONLY = 0
export const O_WRONLY = 1
export const O_CREAT = 0o100
export const O_TRUNC = 0o1000

export const PUT = 1
const COPY_TARGET = 9
const COPY_SOURCE = 10
const RENAME_FILE = 11
const RENAME_FOLDER = 12

type Keywords = Record<string, string | undefined>
interface ObjectInput { flags?: number; size?: number; operation?: number; keywords?: Keywords }
interface Options { signal?: AbortSignal | undefined }

function objectInput(path: string, { flags = 0, size = 0, operation = 0, keywords = {} }: ObjectInput = {}): Field[] {
  return [
    ['objPath', checkPath(path)], ['createMode', 0o600], ['openFlags', flags], ['offset', 0], ['dataSize', size], ['numThreads', 0], ['oprType', operation],
    keyValues(keywords),
  ]
}

/** Keywords without a value act by being present. */
const flag = (on: boolean): string | undefined => on ? '' : undefined

/** An open data object with a position that is advanced by reads and writes. */
export class ObjectHandle {
  readonly connection: IrodsConnection
  readonly #descriptor: number
  readonly #path: string
  #position = 0
  #open = true

  private constructor(connection: IrodsConnection, descriptor: number, path: string) {
    this.connection = connection
    this.#descriptor = descriptor
    this.#path = path
  }

  /** Opening may stage a file from an archive, so there is no time limit. */
  static async open(connection: IrodsConnection, path: string, input: ObjectInput, { signal }: Options = {}): Promise<ObjectHandle> {
    const { status } = await connection.call('DATA_OBJ_OPEN', pack('DataObjInp_PI', objectInput(path, input)), { signal, path, patient: true })
    return new ObjectHandle(connection, status, path)
  }

  /** False as soon as closing has been requested. */
  get isOpen(): boolean { return this.#open }

  /** At most `size` bytes; an empty buffer at the end of the file. */
  async read(offset: number, size: number, { signal }: Options = {}): Promise<Buffer> {
    await this.#seek(offset, signal)
    const { status, stream } = await this.connection.call('DATA_OBJ_READ', this.#input({ len: size }), { signal, path: this.#path, expect: size })
    if (stream.length < status) throw new BackendError('interoperability', `The server sent ${stream.length} of ${status} bytes`, { path: this.#path })
    this.#position += stream.length
    return stream
  }

  async write(offset: number, data: Buffer, { signal }: Options = {}): Promise<void> {
    await this.#seek(offset, signal)
    const { status } = await this.connection.call('DATA_OBJ_WRITE', this.#input({ len: data.length }), { signal, path: this.#path, stream: data })
    if (status !== data.length) throw new BackendError('interoperability', `The server stored ${status} of ${data.length} bytes`, { path: this.#path })
    this.#position += data.length
  }

  /** Finishes the operation. After writing, the server verifies the checksum and updates the catalog. Idempotent. */
  async close(options: Options = {}): Promise<void> {
    if (!this.#open) return
    this.#open = false
    const { status } = await this.connection.call('DATA_OBJ_CLOSE', this.#input({}), { ...options, path: this.#path, patient: true })
    // Since 4.2.9 an unexpected size is no error: the server marks the file as incomplete and answers with the bytes it found.
    if (status > 0 && this.connection.atLeast(4, 2, 9)) throw new BackendError('checksum-mismatch', `The server only stored ${status} bytes`, { path: this.#path })
  }

  /** What other connections need to write to the same replica. */
  async share(options: Options = {}): Promise<Keywords | undefined> {
    const info = await this.connection.callJson('GET_FILE_DESCRIPTOR_INFO', { fd: this.#descriptor }, { ...options, path: this.#path })
    const hierarchy = (info.data_object_info as { resource_hierarchy?: unknown } | undefined)?.resource_hierarchy
    return typeof info.replica_token === 'string' && info.replica_token && typeof hierarchy === 'string' ? { replicaToken: info.replica_token, resc_hier: hierarchy } : undefined
  }

  /** Closes a shared replica and leaves the catalog to the connection that opened it first. */
  async closeShared(options: Options = {}): Promise<void> {
    if (!this.#open) return
    this.#open = false
    await this.connection.callJson('REPLICA_CLOSE', {
      fd: this.#descriptor, send_notification: false, update_size: false, update_status: false, compute_checksum: false,
    }, { ...options, path: this.#path })
  }

  async #seek(offset: number, signal: AbortSignal | undefined): Promise<void> {
    if (offset === this.#position) return
    const { body } = await this.connection.call('DATA_OBJ_LSEEK', this.#input({ offset }), { signal, path: this.#path })
    this.#position = numberOf(body, 'offset')
    if (this.#position !== offset) throw new BackendError('interoperability', 'The server cannot seek in this file', { path: this.#path })
  }

  #input({ len = 0, offset = 0 }: { len?: number; offset?: number }): string {
    return pack('OpenedDataObjInp_PI', [
      ['l1descInx', this.#descriptor], ['len', len], ['whence', 0], ['oprType', 0], ['offset', offset], ['bytesWritten', 0], keyValues({}),
    ])
  }
}

export async function createCollection(connection: IrodsConnection, path: string, { signal }: Options): Promise<void> {
  await connection.call('COLL_CREATE', pack('CollInpNew_PI', [['collName', checkPath(path)], ['flags', 0], ['oprType', 0], keyValues({})]), { signal, path })
}

/**
 * Folders go with their contents; for links and mount points these are the ones of the collection or directory behind them.
 * Without `permanently` the item is moved to the trash collection.
 */
export async function remove(connection: IrodsConnection, path: string, type: ItemType, permanently: boolean, { signal }: Options): Promise<void> {
  const forceFlag = flag(permanently)
  if (type === 'file') await connection.call('DATA_OBJ_UNLINK', pack('DataObjInp_PI', objectInput(path, { keywords: { forceFlag } })), { signal, path, patient: true })
  else await connection.call('RM_COLL', pack('CollInpNew_PI', [['collName', checkPath(path)], ['flags', 0], ['oprType', 0], keyValues({ recursiveOpr: '', forceFlag })]), { signal, path, patient: true })
}

/** Fails when the target exists. */
export async function rename(connection: IrodsConnection, source: string, target: string, type: ItemType, { signal }: Options = {}): Promise<void> {
  const operation = type === 'file' ? RENAME_FILE : RENAME_FOLDER
  await connection.call('DATA_OBJ_RENAME', pack('DataObjCopyInp_PI', [
    ['DataObjInp_PI', objectInput(source, { operation })],
    ['DataObjInp_PI', objectInput(target, { operation })],
  ]), { signal, path: target, patient: true })
}

export async function copyObject(connection: IrodsConnection, source: string, target: string, overwrite: boolean, resource: string | undefined, { signal }: Options): Promise<void> {
  await connection.call('DATA_OBJ_COPY', pack('DataObjCopyInp_PI', [
    ['DataObjInp_PI', objectInput(source, { operation: COPY_SOURCE })],
    ['DataObjInp_PI', objectInput(target, { operation: COPY_TARGET, keywords: { forceFlag: flag(overwrite), destRescName: resource } })],
  ]), { signal, path: target, patient: true })
}

/** Registered checksum in catalog notation; the server calculates a missing one. */
export async function checksumObject(connection: IrodsConnection, path: string, { signal }: Options): Promise<string> {
  const { body } = await connection.call('DATA_OBJ_CHKSUM', pack('DataObjInp_PI', objectInput(path)), { signal, path, patient: true })
  return textOf(body, 'myStr').trim()
}

/** Sets the modification time in seconds. `replica` selects one of several. Does nothing when the item is gone. */
export async function touch(connection: IrodsConnection, path: string, seconds: number, replica: number | undefined, { signal }: Options): Promise<void> {
  await connection.callJson('TOUCH', {
    logical_path: checkPath(path), options: { seconds_since_epoch: seconds, no_create: true, ...(replica !== undefined && { replica_number: replica }) },
  }, { signal, path })
}
