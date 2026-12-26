import type { CopyFeature, EncryptionSetting, MetadataFeature, MoveFeature, OpOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { isDescendant, isFolder, makeItem } from '../../core/util/paths.ts'
import { locate, notFound, versionItem } from './files.ts'
import { finish, giveUp, partSize } from './large.ts'
import { HEADERS, largeCopyInfo, metadataOf, replaceInfo } from './metadata.ts'
import { removeCurrent } from './remove.ts'
import { MAX_SINGLE_SIZE, PARALLEL, SLOW_TIMEOUT } from './services.ts'
import type { B2Services } from './services.ts'
import type { B2File, B2Part } from './types.ts'
import { requestedEncryption } from './upload.ts'

interface CopyChanges { info?: { contentType: string; fileInfo: Record<string, string> }; encryption?: EncryptionSetting; signal?: AbortSignal }

/** Copies one version on the server; the result becomes the current version of the target. */
async function copyVersion(b2: B2Services, file: B2File, target: PathRef, { info, encryption, signal }: CopyChanges): Promise<B2File> {
  if (file.action === 'hide' || file.action === 'start') throw new BackendError('unsupported', 'Delete markers and unfinished uploads have no content', { path: target.path })
  const { bucket, key } = locate(target)
  const bucketId = await b2.buckets.id(bucket, signal)
  const sse = requestedEncryption(encryption)
  const size = Number(file.contentLength)
  const call = { timeout: SLOW_TIMEOUT, ...(signal && { signal }) }
  if (size < MAX_SINGLE_SIZE) {
    return b2.client.call<B2File>('b2_copy_file', {
      sourceFileId: file.fileId, destinationBucketId: bucketId, fileName: key, ...(info ? { metadataDirective: 'REPLACE', ...info } : { metadataDirective: 'COPY' }), ...(sse && { destinationServerSideEncryption: sse }),
    }, call)
  }
  const { fileId } = await b2.client.call<B2File>('b2_start_large_file', {
    bucketId, fileName: key, contentType: info?.contentType ?? file.contentType, fileInfo: largeCopyInfo(file, info?.fileInfo ?? file.fileInfo ?? {}), ...(sse && { serverSideEncryption: sse }),
  }, { ...(signal && { signal }) })
  try {
    const length = partSize(b2, size)
    const parts = await mapLimit(Array.from({ length: Math.ceil(size / length) }, (_, i) => i), PARALLEL, i => b2.client.call<B2Part>('b2_copy_part', {
      sourceFileId: file.fileId, largeFileId: fileId, partNumber: i + 1, range: `bytes=${i * length}-${Math.min(size, (i + 1) * length) - 1}`,
    }, call))
    return await finish(b2, fileId, parts, signal)
  } catch (e) {
    await giveUp(b2, fileId, signal)
    throw e
  }
}

/** Copies a file, or everything below a folder. `done` runs after each file. */
async function copyTree(b2: B2Services, source: PathRef, target: PathRef, options: OpOptions & { overwrite?: boolean }, done?: (file: PathRef) => Promise<void>): Promise<RemoteItem> {
  const { signal, overwrite } = options
  throwIfAborted(signal)
  const folder = isFolder(source)
  if (folder && isDescendant(target.path, source.path)) throw new BackendError('invalid-argument', 'A folder cannot be copied into itself', { path: target.path })
  // Copies would turn up in the listing of the source while it is being read.
  if (folder && isDescendant(source.path, target.path)) throw new BackendError('invalid-argument', 'A folder cannot be replaced by something inside of it', { path: target.path })
  if (!overwrite && await (folder ? b2.files.folderExists(target, signal) : b2.files.current(target, signal))) throw new BackendError('conflict', 'The target already exists', { path: target.path })
  if (!folder) {
    const { file } = await b2.files.find(source, signal)
    const copy = await copyVersion(b2, file, target, { ...(signal && { signal }) })
    await done?.(source)
    return versionItem(locate(target).bucket, { file: copy, current: true })
  }
  const from = locate(source)
  let found = false
  for await (const files of b2.files.tree(source, false, signal)) {
    found ||= files.length > 0
    await mapLimit(files, PARALLEL, async file => {
      await copyVersion(b2, file, { path: target.path + file.fileName.slice(from.key.length), type: 'file' }, { ...(signal && { signal }) })
      await done?.({ path: `/${from.bucket}/${file.fileName}`, type: 'file' })
    })
  }
  if (!found) throw notFound(source)
  return makeItem(target.path, 'directory')
}

const inBucket = (ref: PathRef) => ref.type !== 'volume' && ref.path.split('/').length > 2

export function copyFeature(b2: B2Services): CopyFeature {
  return { recursive: true, supported: (source, target) => inBucket(source) && inBucket(target), run: (source, target, options = {}) => copyTree(b2, source, target, options) }
}

/** B2 cannot rename. The original is hidden after copying, so its history remains available under the old name. */
export function moveFeature(b2: B2Services): MoveFeature {
  return {
    recursive: true,
    supported: (source, target) => inBucket(source) && inBucket(target) && source.versionId === undefined,
    async run(source, target, options = {}) {
      if (source.path === target.path) throw new BackendError('conflict', 'Source and target are the same', { path: target.path })
      return copyTree(b2, source, target, options, file => removeCurrent(b2, file, options.signal))
    },
  }
}

export async function revert(b2: B2Services, version: PathRef, { signal }: OpOptions = {}): Promise<void> {
  throwIfAborted(signal)
  const { file, current } = await b2.files.find(version, signal)
  if (!current) await copyVersion(b2, file, version, { ...(signal && { signal }) })
}

/** Files are immutable, so changing attributes stores a copy as new version. */
export async function encryptFile(b2: B2Services, item: PathRef, encryption: EncryptionSetting, signal?: AbortSignal): Promise<void> {
  const { file } = await b2.files.find(item, signal)
  await copyVersion(b2, file, item, { encryption, ...(signal && { signal }) })
}

export function metadataFeature(b2: B2Services, writable: boolean): MetadataFeature {
  return {
    suggestions: ['Content-Type', ...HEADERS],
    async get(item, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      if (isFolder(item)) return {}
      const { file } = await b2.files.find(item, signal)
      return { ...metadataOf(file.fileInfo), ...(file.contentType && { 'Content-Type': file.contentType }) }
    },
    async set(item, metadata, { signal }: OpOptions = {}) {
      throwIfAborted(signal)
      if (!writable) throw new BackendError('access-denied', 'The application key does not allow changing files', { path: item.path })
      if (isFolder(item)) throw new BackendError('unsupported', 'Only files have metadata', { path: item.path })
      const { file } = await b2.files.find(item, signal)
      await copyVersion(b2, file, item, { info: replaceInfo(file, metadata), ...(signal && { signal }) })
    },
  }
}
