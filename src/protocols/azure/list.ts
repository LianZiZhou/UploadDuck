import type { ItemAttributes, PathRef, RemoteItem } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import { child, childrenOf, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { joinPath, makeItem } from '../../core/util/paths.ts'
import { pathOfKey } from '../googlestorage/names.ts'
import { blobName } from './client.ts'
import type { AzureClient, BlobName } from './client.ts'
import { azureCode, isCode } from './errors.ts'
import { elementAttributes, folderAttributes, isFolderMarker, responseAttributes, responseMetadata } from './properties.ts'

export interface BlobEntry {
  /** Full blob name; ends with a slash for prefixes. */
  name: string
  folder: boolean
  attributes: ItemAttributes
  /** Set for everything except the current state of a blob. */
  versionId?: string
  deleted: boolean
  /** Has staged blocks but was never committed. */
  uncommitted: boolean
}

export interface ListQuery {
  prefix?: string
  delimiter?: string
  include?: string[]
  showonly?: string
  maxresults?: number
  signal?: AbortSignal
}

/** Names with characters that XML cannot hold arrive percent-encoded. */
function nameOf(node: XmlNode): string {
  const name = child(node, 'Name')
  if (name?.attrs.Encoded !== 'true') return name?.text ?? ''
  try { return decodeURIComponent(name.text) } catch { throw new BackendError('interoperability', 'The server sent an invalid file name') }
}

function entryOf(node: XmlNode): BlobEntry {
  const name = nameOf(node), attributes = elementAttributes(node)
  if (node.name === 'BlobPrefix') return { name, folder: true, attributes, deleted: false, uncommitted: false }
  const deleted = textOf(node, 'Deleted') === 'true'
  const snapshot = textOf(node, 'Snapshot'), version = textOf(node, 'VersionId'), deletion = textOf(node, 'DeletionId')
  const versionId = snapshot ? `snapshot:${snapshot}` : deletion ? `deletion:${deletion}`
    : version && textOf(node, 'IsCurrentVersion') !== 'true' ? version : deleted ? 'deleted' : undefined
  return {
    name, attributes, deleted, ...(versionId !== undefined && { versionId }),
    folder: textOf(node, 'Properties', 'ResourceType') === 'directory' || isFolderMarker(attributes.metadata ?? {}),
    // The properties of such blobs are not set yet, while every committed one has a content type.
    uncommitted: !deleted && !attributes.size && attributes.contentType === undefined && !attributes.checksum && attributes.custom?.['azure.blobType'] === 'BlockBlob',
  }
}

async function* pages(client: AzureClient, request: Parameters<AzureClient['xml']>[0]): AsyncGenerator<XmlNode> {
  let marker: string | undefined
  do {
    const page = await client.xml({ ...request, query: { ...request.query, marker } })
    yield page
    const next = textOf(page, 'NextMarker') || undefined
    if (next && next === marker) throw new BackendError('interoperability', 'The server repeats a page of the listing')
    marker = next
  } while (marker)
}

/** Pages of List Blobs. */
export async function* listBlobs(client: AzureClient, container: string, q: ListQuery = {}): AsyncGenerator<BlobEntry[]> {
  const query = {
    restype: 'container', comp: 'list', prefix: q.prefix || undefined, delimiter: q.delimiter, include: q.include?.join(',') || undefined,
    showonly: q.showonly, maxresults: q.maxresults,
  }
  for await (const page of pages(client, { container, query, ...(q.signal && { signal: q.signal }) })) {
    yield (child(page, 'Blobs')?.children ?? []).map(entryOf)
  }
}

export async function* listContainers(client: AzureClient, options: { versions?: boolean; signal?: AbortSignal }): AsyncGenerator<RemoteItem[]> {
  const query = { comp: 'list', include: ['metadata', 'system', ...(options.versions ? ['deleted'] : [])].join(',') }
  for await (const page of pages(client, { query, ...(options.signal && { signal: options.signal }) })) {
    yield childrenOf(child(page, 'Containers'), 'Container').map(node => {
      const name = nameOf(node), version = textOf(node, 'Version'), deleted = textOf(node, 'Deleted') === 'true'
      const attributes: ItemAttributes = {
        ...elementAttributes(node), ...(deleted && { trashed: true, previousVersion: true }),
        // `$web` and `$root` are ordinary content, the others belong to the service.
        ...(name.startsWith('$') && name !== '$web' && name !== '$root' && { hidden: true }),
      }
      return makeItem(`/${name}`, 'volume', attributes, deleted && version ? { versionId: version } : {})
    })
  }
}

function itemOf(directory: string, name: string, entry: BlobEntry): RemoteItem {
  const path = joinPath(directory, pathOfKey(name))
  if (entry.folder) return makeItem(path, 'directory', folderAttributes(entry.attributes))
  return makeItem(path, 'file', {
    ...entry.attributes, ...(entry.versionId !== undefined && { previousVersion: true }), ...(entry.deleted && { trashed: true }),
    ...(entry.uncommitted && { incompleteUpload: true }),
  }, entry.versionId === undefined ? {} : { versionId: entry.versionId })
}

export interface FolderOptions { versions?: boolean; hierarchical: boolean; signal?: AbortSignal }

/** Children of a container or folder. */
export async function* listFolder(client: AzureClient, directory: PathRef, o: FolderOptions): AsyncGenerator<RemoteItem[]> {
  const { container, key, root = false } = blobName(directory)
  const prefix = root ? '' : key + '/'
  const signal = o.signal && { signal: o.signal }
  // A folder may appear twice: as placeholder blob `a` and as common prefix `a/`.
  const folders = new Set<string>()
  let found = root
  const convert = (entries: BlobEntry[]): RemoteItem[] => entries.flatMap(entry => {
    found = true
    // The placeholder of the folder itself. When it has content, that is a file without a name.
    if (entry.name === prefix) return entry.folder || !entry.attributes.size ? [] : [itemOf(directory.path, '', entry)]
    const name = entry.name.slice(prefix.length).replace(/\/$/, '')
    if (entry.folder || entry.name.endsWith('/')) {
      if (folders.has(name) || entry.deleted) return []
      folders.add(name)
      return [itemOf(directory.path, name, { ...entry, folder: true })]
    }
    return [itemOf(directory.path, name, entry)]
  })
  const more = [...(o.hierarchical ? ['permissions'] : []), ...(o.versions ? ['uncommittedblobs', ...(o.hierarchical ? [] : ['snapshots', 'versions', 'deleted'])] : [])]
  for (let include = ['metadata', ...more], started = false; ; include = ['metadata']) {
    try {
      for await (const entries of listBlobs(client, container, { prefix, delimiter: '/', include, ...signal })) {
        started = true
        const items = convert(entries)
        if (items.length) yield items
      }
      break
    } catch (e) {
      // Signatures and older servers may permit the plain listing only.
      if (started || include.length === 1 || !isCode(e, 'access-denied', 'unsupported', 'invalid-argument')) throw e
    }
  }
  if (o.versions && o.hierarchical) {
    for await (const entries of listBlobs(client, container, { prefix, delimiter: '/', showonly: 'deleted', ...signal })) {
      const items = convert(entries)
      if (items.length) yield items
    }
  }
  if (!found && !await findFolder(client, { container, key }, o.hierarchical, o.signal)) throw new BackendError('not-found', undefined, { path: directory.path })
}

/**
 * Placeholder blob of a folder together with its attributes, or undefined when there is none. Accounts without hierarchical
 * namespace have two conventions: `folder/`, and `folder` marked by metadata.
 */
export async function findFolder(client: AzureClient, name: BlobName, hierarchical: boolean, signal?: AbortSignal): Promise<{ key: string; attributes: ItemAttributes } | undefined> {
  for (const key of hierarchical ? [name.key] : [name.key + '/', ...(name.key ? [name.key] : [])]) {
    try {
      const response = await client.head({ container: name.container, key }, signal)
      if (key.endsWith('/') || isFolderMarker(responseMetadata(response))) return { key, attributes: responseAttributes(response) }
    } catch (e) {
      if (!isCode(e, 'not-found')) throw e
    }
  }
  return undefined
}

/** Whether the entries of a container have what only a hierarchical namespace knows: owners and permissions. */
export async function listsPermissions(client: AzureClient, container: string, signal?: AbortSignal): Promise<boolean> {
  for await (const [entry] of listBlobs(client, container, { include: ['permissions'], maxresults: 1, ...(signal && { signal }) })) {
    if (entry) return entry.attributes.mode !== undefined
  }
  return false
}

/** Whether anything is stored below `key`. */
export async function hasChildren(client: AzureClient, name: BlobName, signal?: AbortSignal): Promise<boolean> {
  try {
    for await (const entries of listBlobs(client, name.container, { prefix: name.key + '/', maxresults: 1, ...(signal && { signal }) })) {
      if (entries.length) return true
    }
  } catch (e) {
    // A file in an account with hierarchical namespace.
    if (azureCode(e) !== 'PathConflict') throw e
  }
  return false
}
