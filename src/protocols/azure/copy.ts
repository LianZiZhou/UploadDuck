import type { PathRef, RemoteItem } from '../../core/contracts/item.ts'
import { BackendError, isCanceled } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import { sleep } from '../../core/util/async.ts'
import { encodePath, makeItem } from '../../core/util/paths.ts'
import { blobName, createdSince, LONG_TIMEOUT, parseRevision, revisionQuery } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { azureCode, isCode } from './errors.ts'
import { listBlobs } from './list.ts'
import type { ListQuery } from './list.ts'

/** Limit of Copy Blob From URL. */
const SYNC_LIMIT = 256 * 1024 * 1024
const MAX_POLL_DELAY = 10_000

export interface CopyOptions { overwrite?: boolean; signal?: AbortSignal }

/** Index tags as header. Copies do not get them by themselves. */
async function tagsOf(client: AzureClient, source: BlobName, properties: HttpResponse, signal?: AbortSignal): Promise<Record<string, string>> {
  // Only reported to those who may read them.
  if (!Number(properties.header('x-ms-tag-count') ?? 0)) return {}
  const tags = await client.xml({ container: source.container, key: source.key, query: { ...revisionQuery(source), comp: 'tags' }, ...(signal && { signal }) })
  return { 'x-ms-tags': childrenOf(child(tags, 'TagSet'), 'Tag').map(t => `${encodeURIComponent(textOf(t, 'Key') ?? '')}=${encodeURIComponent(textOf(t, 'Value') ?? '')}`).join('&') }
}

/** Server-side copy of a blob, version or snapshot with its properties, metadata and tags. Resolves with the ETag of what was copied. */
export async function copyBlob(client: AzureClient, source: BlobName, target: BlobName, o: CopyOptions = {}): Promise<string | undefined> {
  if (source.container === target.container && source.key === target.key && source.versionId === undefined) throw new BackendError('conflict', 'A file cannot be copied onto itself', { path: `/${target.container}/${target.key}` })
  const properties = await client.head(source, o.signal)
  const type = properties.header('x-ms-blob-type') ?? 'BlockBlob', tier = properties.header('x-ms-access-tier')
  const etag = properties.header('etag')
  const headers = {
    ...(etag && { 'x-ms-source-if-match': etag }), ...(!o.overwrite && { 'if-none-match': '*' }), ...await tagsOf(client, source, properties, o.signal),
    // Copies get the default tier of the account unless told otherwise. The service does not copy into the archive.
    ...(type === 'BlockBlob' && tier && tier !== 'Archive' && properties.header('x-ms-access-tier-inferred') !== 'true' && { 'x-ms-access-tier': tier }),
  }
  const request = { method: 'PUT', container: target.container, key: target.key, ...(o.signal && { signal: o.signal }) }
  const run = async () => {
    if (type === 'BlockBlob' && Number(properties.header('content-length')) <= SYNC_LIMIT && await copyAtOnce()) return
    const background = { ...request, headers: { ...headers, ...await client.copySource(source, true) } }
    await waitForCopy(client, target, await client.once(background, copied), o.signal)
  }
  /** False when the server has to copy in the background instead. */
  const copyAtOnce = async () => {
    try {
      await client.once({ ...request, headers: { ...headers, ...await client.copySource(source, false), 'x-ms-requires-sync': 'true' }, timeout: LONG_TIMEOUT }, copied)
      return true
    } catch (e) {
      // The service reads the source like an anonymous client here, which for example the firewall of the account may refuse.
      if (!isCode(e, 'access-denied', 'login-failure', 'invalid-argument', 'unsupported', 'retriable', 'not-found', 'interoperability')) throw e
      return false
    }
  }
  /** The copy that a request with lost answer has started: new, and from this source. */
  const copied = async (started: number) => {
    const found = await client.head(target, o.signal), from = found.header('x-ms-copy-source')
    if (!createdSince(started, found, 'last-modified') || (from && new URL(from).pathname !== new URL(client.url(source.container, source.key)).pathname)) return undefined
    const same = ['content-length', 'content-md5'].every(name => found.header(name) === properties.header(name))
    return same || found.header('x-ms-copy-status') === 'pending' ? found : undefined
  }
  try {
    await run()
  } catch (e) {
    if (!o.overwrite || azureCode(e) !== 'InvalidBlobType') throw e
    // Copies only replace blobs of the same type. The source still has the content if the second attempt fails.
    await client.send({ ...request, headers: { 'x-ms-blob-type': type, ...(type === 'PageBlob' && { 'x-ms-blob-content-length': '0' }) } })
    await run()
  }
  return etag
}

/** Renames a file by copying it. The original is deleted when the copy is complete, unless it was changed meanwhile. */
export async function moveBlob(client: AzureClient, source: BlobName, target: BlobName, o: CopyOptions = {}): Promise<void> {
  const etag = await copyBlob(client, source, target, o)
  await client.remove({ ...source, headers: { 'if-match': etag, 'x-ms-delete-snapshots': 'include' }, ...(o.signal && { signal: o.signal }) })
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
  await client.remove({ ...target, ...(signal && { signal }) }).catch(() => undefined)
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
  if (source.root) {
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
