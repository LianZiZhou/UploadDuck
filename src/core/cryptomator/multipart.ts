import type { Readable } from 'node:stream'
import type { PathRef } from '../contracts/item.ts'
import type { MultipartFeature, MultipartUpload, OpOptions, PartOptions, UploadedPart, WriteOptions, WriteResult } from '../contracts/session.ts'
import { BackendError } from '../errors.ts'
import { dirname } from '../util/paths.ts'
import { sealedSize } from './content.ts'
import type { ContentCipher } from './content.ts'
import { encryptedOptions, target, within, writeResult } from './operations.ts'
import { vaultFailure } from './primitives.ts'
import { encryptStream } from './streams.ts'
import { signalOf } from './vault.ts'
import type { Io, Vault } from './vault.ts'

/** Kept in `MultipartUpload.state`. The header is encrypted and part of the stored file, so it is no secret. */
const HEADER = 'cryptomator.header'
const FILE = 'cryptomator.file'
const SIZE = 'cryptomator.size'

export function isEncrypted(upload: MultipartUpload): boolean { return upload.state?.[HEADER] !== undefined }

/** Encrypted parts have odd sizes, which some services do not take; others want to know the stored content in advance. */
export function partsPossible(inner: MultipartFeature): boolean { return inner.partMultiple === undefined && inner.checksum === undefined }

/** Multiple of the chunk size that satisfies the limits of the server once it is encrypted. */
export function partSize(cipher: ContentCipher, inner: MultipartFeature, size: number, file?: PathRef): number {
  const step = cipher.chunkSize + cipher.overhead
  const wanted = Math.max(inner.partSize(sealedSize(cipher, size), file), inner.minPartSize)
  return Math.max(Math.ceil(wanted / step), Math.ceil(size / cipher.chunkSize / inner.maxParts)) * cipher.chunkSize
}

/** Splits the state into the upload known to the server and what the vault needs. */
function unwrap(upload: MultipartUpload): { inner: MultipartUpload; header: Buffer; total: number | undefined } {
  const { [HEADER]: header, [FILE]: file, [SIZE]: size, ...state } = upload.state ?? {}
  if (header === undefined || file === undefined) throw vaultFailure('This upload was started without encryption and cannot be continued in a vault.', { path: upload.file.path })
  return {
    inner: { ...upload, file: JSON.parse(file) as PathRef, state },
    header: Buffer.from(header, 'base64'),
    total: size === undefined ? undefined : Number(size),
  }
}

export function createUpload(vault: Vault, io: Io, file: PathRef, options: WriteOptions): Promise<MultipartUpload> {
  const multipart = io.features.multipart!
  const cipher = vault.layout.content
  return within(vault, file.path, async () => {
    if (options.size === undefined && cipher.terminated) throw new BackendError('unsupported', 'The size of the file has to be known in advance.')
    vault.renew()
    const { upload, slot } = await target(vault, io, file, options, async (content, slot) => {
      const upload = await multipart.create(content, encryptedOptions(vault, options))
      if (upload.partSize !== undefined) {
        await multipart.abort(upload, signalOf(options)).catch(() => undefined)
        throw new BackendError('unsupported', 'The server demands a part size that encrypted files cannot have.')
      }
      return { upload, slot }
    })
    if (slot.container) vault.filling.add(slot.container)
    return {
      ...upload,
      file: { path: file.path, type: 'file' },
      state: {
        ...upload.state,
        [HEADER]: cipher.createHeader('file').header.toString('base64'),
        [FILE]: JSON.stringify(upload.file),
        ...(options.size !== undefined && { [SIZE]: String(options.size) }),
      },
    }
  })
}

/** Bytes that part `number` has on the server. */
function sealedPart(cipher: ContentCipher, size: number, first: boolean, last: boolean): number {
  const terminator = cipher.terminated && last && size % cipher.chunkSize === 0 ? 1 : 0
  return (first ? cipher.headerSize : 0) + size + (Math.ceil(size / cipher.chunkSize) + terminator) * cipher.overhead
}
function clearPart(cipher: ContentCipher, size: number, first: boolean): number {
  const body = size - (first ? cipher.headerSize : 0)
  return body - Math.ceil(body / (cipher.chunkSize + cipher.overhead)) * cipher.overhead
}

export function uploadPart(vault: Vault, io: Io, upload: MultipartUpload, number: number, source: Readable, part: PartOptions): Promise<UploadedPart> {
  const cipher = vault.layout.content
  return within(vault, upload.file.path, async () => {
    const { inner, header, total } = unwrap(upload)
    const { offset, size } = part
    const last = total !== undefined && offset + size === total
    if (offset % cipher.chunkSize !== 0 || (total !== undefined && !last && size % cipher.chunkSize !== 0)) {
      throw new BackendError('invalid-argument', `Parts of files in a vault have to consist of blocks of ${cipher.chunkSize} bytes.`)
    }
    const first = offset === 0
    const chunk = offset / cipher.chunkSize
    const file = cipher.openHeader(header, 'file')
    const encrypted = encryptStream(source, cipher, { file, first: chunk, last, size, ...(first && { header }) }, part.signal)
    try {
      const position = first ? 0 : cipher.headerSize + chunk * (cipher.chunkSize + cipher.overhead)
      const stored = await io.features.multipart!.uploadPart(inner, number, encrypted, { offset: position, size: sealedPart(cipher, size, first, last), ...signalOf(part) })
      // Checksums of parts are receipts for `complete`; they describe the encrypted part.
      return { ...stored, size }
    } finally { encrypted.destroy() }
  })
}

export function listParts(vault: Vault, io: Io, upload: MultipartUpload, options?: OpOptions): Promise<UploadedPart[]> {
  return within(vault, upload.file.path, async () => {
    const parts = await io.features.multipart!.listParts!(unwrap(upload).inner, options)
    return parts.map(p => ({ ...p, size: clearPart(vault.layout.content, p.size, p.number === 1) }))
  })
}

export function completeUpload(vault: Vault, io: Io, upload: MultipartUpload, parts: UploadedPart[], options?: OpOptions): Promise<WriteResult> {
  const cipher = vault.layout.content
  return within(vault, upload.file.path, async () => {
    const size = parts.reduce((n, p) => n + p.size, 0)
    const { inner, total } = unwrap(upload)
    if (total !== undefined && size !== total) throw new BackendError('interoperability', `Expected ${total} bytes but the parts have ${size}`)
    const last = Math.max(...parts.map(p => p.number))
    const result = await io.features.multipart!.complete(inner, parts.map(p => ({ ...p, size: sealedPart(cipher, p.size, p.number === 1, p.number === last) })), options)
    const slot = await vault.slot(io, upload.file.path, 'file', options)
    if (slot.container) vault.filling.delete(slot.container)
    // The place was chosen when the upload began.
    await vault.confirm(io, upload.file.path, slot.container ? { path: inner.file.path, container: dirname(inner.file.path) } : { path: inner.file.path }, options)
    return writeResult(vault, upload.file.path, slot, result, size)
  })
}

/** Possible without the keys, since nothing is written. With them, the place that was prepared for the file is removed. */
export async function abortUpload(vault: Vault | undefined, io: Io, upload: MultipartUpload, options?: OpOptions): Promise<void> {
  await io.features.multipart!.abort(unwrap(upload).inner, options)
  if (!vault) return
  const slot = await within(vault, upload.file.path, () => vault.slot(io, upload.file.path, 'file', options)).catch(() => undefined)
  if (!slot?.container) return
  vault.filling.delete(slot.container)
  await vault.tidy(io, slot)
}
