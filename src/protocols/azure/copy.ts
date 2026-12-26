import type { PathRef, RemoteItem } from '../../core/contracts/item.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { sleep } from '../../core/util/async.ts'
import { encodePath, makeItem } from '../../core/util/paths.ts'
import { blobName, LONG_TIMEOUT, parseRevision } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { isCode } from './errors.ts'
import { listBlobs } from './list.ts'
import type { ListQuery } from './list.ts'

/** Limit of Copy Blob From URL. */
const SYNC_LIMIT = 256 * 1024 * 1024
const MAX_POLL_DELAY = 10_000

export interface CopyOptions { overwrite?: boolean; signal?: AbortSignal }

/** Server-side copy of a blob, version or snapshot with its properties and metadata. */
export async function copyBlob(client: AzureClient, source: BlobName, target: BlobName, o: CopyOptions = {}): Promise<void> {
  const properties = await client.head(source, o.signal)
  const tier = properties.header('x-ms-access-tier')
  const block = properties.header('x-ms-blob-type') === 'BlockBlob'
  const headers = {
    ...(!o.overwrite && { 'if-none-match': '*' }),
    // Copies get the default tier of the account unless told otherwise. Copying into the archive would hide the content.
    ...(block && tier && tier !== 'Archive' && properties.header('x-ms-access-tier-inferred') !== 'true' && { 'x-ms-access-tier': tier }),
  }
  const request = { method: 'PUT', container: target.container, key: target.key, ...(o.signal && { signal: o.signal }) }
  if (block && Number(properties.header('content-length')) <= SYNC_LIMIT) {
    try {
      await client.send({ ...request, headers: { ...headers, ...await client.copySource(source, false), 'x-ms-requires-sync': 'true' }, timeout: LONG_TIMEOUT })
      return
    } catch (e) {
      // The service reads the source like an anonymous client here, which for example the firewall of the account may refuse.
      if (!isCode(e, 'access-denied', 'login-failure', 'invalid-argument', 'unsupported', 'retriable', 'not-found', 'interoperability')) throw e
    }
  }
  await waitForCopy(client, target, await client.send({ ...request, headers: { ...headers, ...await client.copySource(source, true) } }), o.signal)
}

/** Waits for an asynchronous copy. Canceling also ends it on the server. */
async function waitForCopy(client: AzureClient, target: BlobName, started: HttpResponse, signal?: AbortSignal): Promise<void> {
  const id = started.header('x-ms-copy-id')
  let status = started.header('x-ms-copy-status'), reason: string | undefined
  try {
    for (let delay = 250; status === 'pending'; delay = Math.min(delay * 2, MAX_POLL_DELAY)) {
      await sleep(delay, signal)
      const current = await client.head(target, signal)
      if (current.header('x-ms-copy-id') !== id) throw new BackendError('conflict', 'The file was replaced while it was copied', { path: `/${target.container}/${target.key}` })
      status = current.header('x-ms-copy-status')
      reason = current.header('x-ms-copy-status-description')
    }
  } catch (e) {
    if (isCanceled(e) && id) await abortCopy(client, target, id).catch(() => undefined)
    throw e
  }
  if (status === 'success' || status === undefined) return
  // Failed copies leave an empty file.
  await client.send({ method: 'DELETE', container: target.container, key: target.key, ...(signal && { signal }) }).catch(() => undefined)
  throw new BackendError('interoperability', `The server could not copy the file${reason ? `: ${reason}` : ''}`, { path: `/${target.container}/${target.key}` })
}

async function abortCopy(client: AzureClient, target: BlobName, id: string): Promise<void> {
  const blob = { container: target.container, key: target.key }
  await client.send({ ...blob, method: 'PUT', query: { comp: 'copy', copyid: id }, headers: { 'x-ms-copy-action': 'abort' } })
  await client.send({ ...blob, method: 'DELETE' })
}

/** Time of a version, snapshot or deletion, for sorting. */
function timeOf(item: RemoteItem): string {
  return /\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(item.versionId ?? '')?.[0] ?? new Date(item.attributes.modified ?? 0).toISOString()
}

/** Previous versions, snapshots and soft-deleted states of one file, newest first. */
export async function listVersions(client: AzureClient, file: PathRef, hierarchical: boolean, signal?: AbortSignal): Promise<RemoteItem[]> {
  const { container, key } = blobName({ path: file.path, type: 'file' })
  const found = new Map<string, RemoteItem>()
  const collect = async (query: ListQuery) => {
    for await (const entries of listBlobs(client, container, { ...query, prefix: key, ...(signal && { signal }) })) {
      for (const entry of entries) {
        // Names are sorted, so everything about this file comes first.
        if (entry.name !== key) return
        if (entry.folder || entry.versionId === undefined || found.has(entry.versionId)) continue
        found.set(entry.versionId, makeItem(file.path, 'file', { ...entry.attributes, previousVersion: true, ...(entry.deleted && { trashed: true }) }, { versionId: entry.versionId }))
      }
    }
  }
  if (hierarchical) {
    // Snapshots have to be enabled for such accounts.
    await collect({ include: ['metadata', 'snapshots'] }).catch(e => { if (!isCode(e, 'unsupported', 'invalid-argument')) throw e })
    await collect({ showonly: 'deleted' })
  } else {
    await collect({ include: ['metadata', 'snapshots', 'versions', 'deleted'] })
  }
  return [...found.values()].sort((a, b) => timeOf(a) < timeOf(b) ? 1 : -1)
}

/** Makes a version current by copying it over the file, or restores what was deleted. */
export async function revertVersion(client: AzureClient, version: PathRef, signal?: AbortSignal): Promise<void> {
  const source = blobName(version)
  if (source.versionId === undefined) throw new BackendError('invalid-argument', 'No version given', { path: version.path })
  const target = { container: source.container, key: source.key }
  const request = { ...target, method: 'PUT', ...(signal && { signal }) }
  if (!source.key) {
    await client.send({
      ...request, query: { restype: 'container', comp: 'undelete' },
      headers: { 'x-ms-deleted-container-name': source.container, 'x-ms-deleted-container-version': source.versionId },
    })
    return
  }
  const undelete = (from?: string) => client.send({ ...request, query: { comp: 'undelete' }, headers: { 'x-ms-undelete-source': from } })
  const revision = parseRevision(source.versionId)
  if (revision.kind === 'deletion') return void await undelete(`${encodePath(source.key)}?deletionid=${revision.value}`)
  if (revision.kind === 'deleted') return void await undelete()
  try {
    await copyBlob(client, source, target, { overwrite: true, ...(signal && { signal }) })
  } catch (e) {
    // Soft-deleted versions and snapshots cannot be read until all of them are restored.
    if (!isCode(e, 'not-found')) throw e
    await undelete()
    await copyBlob(client, source, target, { overwrite: true, ...(signal && { signal }) })
  }
}
