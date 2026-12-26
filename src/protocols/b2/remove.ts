import type { DeleteFeature, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { mapLimit, runOnce, throwIfAborted } from '../../core/util/async.ts'
import { basename, isFolder, keyOf, volumeOf } from '../../core/util/paths.ts'
import { B2Error } from './errors.ts'
import { PLACEHOLDER, locate } from './files.ts'
import { PARALLEL } from './services.ts'
import type { B2Services } from './services.ts'

/** Adds a hide marker: the file disappears from normal listings, its versions stay until they are deleted. */
async function hide(b2: B2Services, file: PathRef, signal?: AbortSignal): Promise<void> {
  const { bucket, key } = locate(file)
  try {
    await b2.client.call('b2_hide_file', { bucketId: await b2.buckets.id(bucket, signal), fileName: key }, { ...(signal && { signal }) })
  } catch (e) {
    // Happens when the call is repeated because the first reply got lost.
    if (!(e instanceof B2Error && e.reason === 'already_hidden')) throw e
  }
}

/** Deletes one version permanently. Also cancels unfinished large files. */
async function deleteVersion(b2: B2Services, fileName: string, fileId: string, signal?: AbortSignal): Promise<void> {
  const o = { ...(signal && { signal }) }
  await once(b2, () => b2.client.call('b2_delete_file_version', { fileName, fileId }, { ...o, retries: 0 }), () => b2.client.call('b2_get_file_info', { fileId }, o), signal)
}

/** Deletes something. When the answer got lost, `find` tells by failing with `not-found` that it is gone. */
async function once(b2: B2Services, run: () => Promise<unknown>, find: () => Promise<unknown>, signal?: AbortSignal): Promise<void> {
  const gone = () => find().then(() => undefined, (e: BackendError) => e.code === 'not-found' ? true : undefined)
  await runOnce(async () => { await run(); return true }, gone, { retries: b2.options.getNumber('connection.retry', 2), ...(signal && { signal }) })
}

/** Takes a file out of sight. Folder placeholders have no history worth keeping; hidden ones would only leave folders that never go away. */
export async function removeCurrent(b2: B2Services, file: PathRef, signal?: AbortSignal): Promise<void> {
  if (basename(file.path) !== PLACEHOLDER || !b2.client.can('deleteFiles')) return hide(b2, file, signal)
  for await (const { file: version } of b2.files.history(file, signal)) await deleteVersion(b2, version.fileName, version.fileId, signal)
}

async function removeFolder(b2: B2Services, folder: PathRef, signal?: AbortSignal): Promise<void> {
  for await (const files of b2.files.tree(folder, false, signal)) {
    await mapLimit(files, PARALLEL, file => removeCurrent(b2, { path: `/${volumeOf(folder.path)}/${file.fileName}`, type: 'file' }, signal))
  }
}

/** Only buckets without any version of a file can be deleted, therefore this removes the history as well. */
async function removeBucket(b2: B2Services, volume: PathRef, signal?: AbortSignal): Promise<void> {
  // Check first, before files are lost for nothing.
  if (!b2.client.can('deleteBuckets') || !b2.client.can('deleteFiles') || b2.client.authorization.prefix) throw new BackendError('access-denied', 'The application key does not allow deleting buckets', { path: volume.path })
  for await (const files of b2.files.tree(volume, true, signal)) await mapLimit(files, PARALLEL, file => deleteVersion(b2, file.fileName, file.fileId, signal))
  const name = volumeOf(volume.path)!
  await once(b2, () => b2.buckets.remove(name, signal), () => b2.buckets.read(name, signal), signal)
}

/** A ref with a wrong type must never lead to more being deleted than the user has selected. */
function assertDeletable(item: PathRef): void {
  if (item.type !== 'volume') locate(item)
  else if (!volumeOf(item.path) || keyOf(item.path)) throw new BackendError('unsupported', 'This is not a bucket', { path: item.path })
}

export function deleteFeature(b2: B2Services): DeleteFeature {
  return {
    recursive: true,
    async run(items, { signal, onDeleted } = {}) {
      throwIfAborted(signal)
      items.forEach(assertDeletable)
      await mapLimit(items.filter(i => !isFolder(i)), PARALLEL, async item => {
        throwIfAborted(signal)
        if (item.versionId === undefined) await removeCurrent(b2, item, signal)
        else await deleteVersion(b2, locate(item).key, item.versionId, signal)
        onDeleted?.(item)
      })
      // Folders come last, in case their files are among the items as well.
      for (const item of items.filter(isFolder)) {
        await (item.type === 'volume' ? removeBucket : removeFolder)(b2, item, signal)
        onDeleted?.(item)
      }
    },
  }
}
