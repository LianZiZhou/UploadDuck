import { randomUUID } from 'node:crypto'
import type { DeleteFeature, PathRef } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { isFolder, isRoot } from '../../core/util/paths.ts'
import { blobName, isAddressable, LONG_TIMEOUT, parseRevision, revisionQuery } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { deleteDirectory } from './datalake.ts'
import { azureCode, azureError, isCode } from './errors.ts'
import { findFolder, listBlobs } from './list.ts'

/** Limit of the service for one batch. */
const BATCH_SIZE = 256
const PARALLEL = 8

/** Deletes a blob including its snapshots, or one version or snapshot of it. */
export async function deleteBlob(client: AzureClient, name: BlobName, signal?: AbortSignal, snapshots: 'include' | undefined = 'include'): Promise<void> {
  const revision = name.versionId === undefined ? undefined : parseRevision(name.versionId)
  if (revision?.kind === 'deleted' || revision?.kind === 'deletion') throw new BackendError('unsupported', 'Deleted files are removed when their retention period ends', { path: `/${name.container}/${name.key}` })
  const request = {
    container: name.container, key: name.key, query: revisionQuery(name), timeout: LONG_TIMEOUT, ...(signal && { signal }),
    headers: { 'x-ms-delete-snapshots': revision ? undefined : snapshots },
  }
  try {
    await client.remove(request)
  } catch (e) {
    if (azureCode(e) !== 'OperationNotAllowedOnRootBlob') throw e
    // The current version only becomes deletable after the blob itself was deleted. Snapshots were not asked for.
    await deleteBlob(client, { container: name.container, key: name.key }, signal, undefined)
    await client.remove(request)
  }
}

/** Deletes blobs of one container with a single request. Returns the failure of each blob. */
async function deleteBatch(client: AzureClient, container: string, keys: string[], signal?: AbortSignal): Promise<(BackendError | undefined)[]> {
  const boundary = `batch_${randomUUID()}`
  const parts = await Promise.all(keys.map(async (key, id) => {
    const request = { method: 'DELETE', url: new URL(client.url(container, key)), headers: { 'x-ms-delete-snapshots': 'include', 'content-length': '0' } as Record<string, string> }
    await client.sign(request)
    const headers = Object.entries(request.headers).map(([k, v]) => `${k}: ${v}`)
    return [
      `--${boundary}`, 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', `Content-ID: ${id}`, '',
      `DELETE ${request.url.pathname}${request.url.search} HTTP/1.1`, ...headers, '', '',
    ].join('\r\n')
  }))
  const response = await client.open({
    method: 'POST', container, query: { restype: 'container', comp: 'batch' }, timeout: LONG_TIMEOUT, retries: 0, ...(signal && { signal }),
    headers: { 'content-type': `multipart/mixed; boundary=${boundary}` }, body: `${parts.join('')}--${boundary}--\r\n`,
  })
  const answers = (await response.text()).split(/^--batchresponse_[^\r\n]*\r?\n?/m)
  const results = new Map<number, BackendError | undefined>()
  for (const answer of answers) {
    const status = Number(/^HTTP\/1\.\d (\d{3})/m.exec(answer)?.[1])
    if (!status) continue
    const id = /^Content-ID:\s*(\d+)/im.exec(answer)?.[1]
    const error = status < 300 ? undefined : azureError(status, /^x-ms-error-code:\s*(\S+)/im.exec(answer)?.[1], answer, id === undefined ? {} : { path: `/${container}/${keys[Number(id)]}` })
    // Without id it is the answer to the batch as a whole.
    if (id === undefined) { if (error) throw error } else results.set(Number(id), error)
  }
  return keys.map((key, id) => results.has(id) ? results.get(id) : new BackendError('interoperability', 'The server did not confirm the deletion', { path: `/${container}/${key}` }))
}

export function deleteFeature(client: AzureClient, hierarchical: boolean): DeleteFeature {
  let batches = true

  /** Deletes many blobs; `done` is called for each. Rejects with the first failure after trying all. */
  const deleteAll = async (container: string, keys: string[], signal: AbortSignal | undefined, done: (key: string) => void, ignoreMissing = false) => {
    let failure: unknown
    const settle = (key: string, error?: unknown, missing = ignoreMissing) => { if (error && !(missing && isCode(error, 'not-found'))) failure ??= error; else done(key) }
    const single = (key: string, missing: boolean) => deleteBlob(client, { container, key }, signal).then(() => settle(key), e => { if (isCode(e, 'canceled')) throw e; settle(key, e, missing) })
    const possible = keys.filter(key => {
      if (isAddressable(key)) return true
      settle(key, new BackendError('invalid-filename', 'Azure Storage cannot address names consisting of dots only', { path: `/${container}/${key}` }))
      return false
    })
    for (let i = 0; i < possible.length; i += BATCH_SIZE) {
      throwIfAborted(signal)
      const group = possible.slice(i, i + BATCH_SIZE)
      let results: (BackendError | undefined)[] | undefined
      // Whether the server may have deleted something without telling.
      let uncertain = false
      if (batches && group.length > 1) {
        try {
          results = await deleteBatch(client, container, group, signal)
        } catch (e) {
          // Batches are only faster, and not every server or signature supports them.
          uncertain = isCode(e, 'retriable', 'connection-lost', 'connection-timeout')
          if (!uncertain && !isCode(e, 'access-denied', 'login-failure', 'invalid-argument', 'unsupported', 'interoperability')) throw e
          batches &&= uncertain
        }
      }
      const repeat: string[] = []
      group.forEach((key, n) => { if (!results || results[n]?.retriable) repeat.push(key); else settle(key, results[n]) })
      await mapLimit(repeat, PARALLEL, key => single(key, ignoreMissing || uncertain || results !== undefined))
    }
    if (failure) throw failure
  }

  const deleteFolder = async (folder: PathRef, signal?: AbortSignal) => {
    const { container, key } = blobName(folder)
    const options = signal && { signal }
    if (hierarchical) return deleteDirectory(client, { container, key }, signal)
    const folders: string[] = []
    for await (const entries of listBlobs(client, container, { prefix: `${key}/`, include: ['metadata'], ...options })) {
      // In an account with hierarchical namespace folders have to be empty first.
      folders.push(...entries.filter(e => e.folder).map(e => e.name))
      await deleteAll(container, entries.filter(e => !e.folder).map(e => e.name), signal, () => undefined, true)
    }
    const marker = await findFolder(client, { container, key }, hierarchical, signal)
    const names = [...new Set([...folders, ...(marker ? [marker.key] : [])])].sort((a, b) => b.length - a.length)
    for (const name of names) await deleteAll(container, [name], signal, () => undefined, true)
  }

  return {
    recursive: true,
    async run(items, options = {}) {
      const { signal, onDeleted } = options
      const files = new Map<string, PathRef[]>()
      const others: PathRef[] = []
      for (const item of items) {
        if (isRoot(item)) throw new BackendError('invalid-argument', 'The storage account cannot be deleted')
        if (isFolder(item) || item.versionId !== undefined) { others.push(item); continue }
        const { container } = blobName(item)
        const list = files.get(container)
        if (list) list.push(item)
        else files.set(container, [item])
      }
      for (const [container, list] of files) {
        const byKey = new Map(list.map(item => [blobName(item).key, item]))
        await deleteAll(container, [...byKey.keys()], signal, key => onDeleted?.(byKey.get(key)!))
      }
      for (const item of others) {
        throwIfAborted(signal)
        const name = blobName(item)
        // The address of a deleted container leads to a new one with the same name.
        if (name.root && item.versionId !== undefined) throw new BackendError('unsupported', 'Deleted containers are removed when their retention period ends', { path: item.path })
        if (name.root) await client.remove({ container: name.container, query: { restype: 'container' }, ...(signal && { signal }) })
        else if (isFolder(item)) await deleteFolder(item, signal)
        else await deleteBlob(client, name, signal)
        onDeleted?.(item)
      }
    },
  }
}
