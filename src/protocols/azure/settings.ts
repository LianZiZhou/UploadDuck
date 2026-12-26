import { isDeepStrictEqual } from 'node:util'
import type { AclFeature, Choice, LoggingFeature, MetadataFeature, PathRef, RestoreFeature, StorageClassFeature, TimestampFeature } from '../../core/contracts/index.ts'
import type { Acl } from '../../core/contracts/item.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { child, escapeXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { isFolder } from '../../core/util/paths.ts'
import { blobName, createdSince, revisionQuery } from './client.ts'
import type { AzureClient, AzureRequest, BlobName } from './client.ts'
import { getPosixAcl, POSIX_ROLES, setPosixAcl } from './datalake.ts'
import { findFolder } from './list.ts'
import { CONTENT_HEADERS, contentHeaders, FOLDER_MARKER, metadataHeaders, responseMetadata, splitMetadata, withModified } from './properties.ts'

/** Anonymous read access: to files only, or also to the list of files. */
const READ = 'READ', LIST = 'LIST'
const EVERYONE = { kind: 'group', identifier: 'Everyone' } as const

function serialize(node: XmlNode): string { return `<${node.name}>${node.children.length ? node.children.map(serialize).join('') : escapeXml(node.text)}</${node.name}>` }

async function containerAcl(client: AzureClient, container: string, signal?: AbortSignal): Promise<{ access?: string; policies: string }> {
  const response = await client.open({ container, query: { restype: 'container', comp: 'acl' }, ...(signal && { signal }) })
  const access = response.header('x-ms-blob-public-access')
  return { ...(access && { access }), policies: serialize(await response.xml()) }
}

/** Public access of containers, and POSIX access control lists of files and folders in a hierarchical namespace. */
export function aclFeature(client: AzureClient, hierarchical: boolean): AclFeature {
  return {
    async get(item, o): Promise<Acl> {
      const name = blobName(item)
      if (!name.root && hierarchical) return getPosixAcl(client, name, o?.signal)
      const { access } = await containerAcl(client, name.container, o?.signal)
      // The setting applies to all files, so it is only changed where that is obvious.
      return { entries: access ? [{ ...EVERYONE, displayName: 'Everyone', role: access === 'container' ? LIST : READ, ...(!name.root && { editable: false }) }] : [] }
    },
    async set(item, acl, o) {
      const name = blobName(item)
      if (!name.root && hierarchical) return setPosixAcl(client, name, acl, o?.signal)
      if (!name.root) throw new BackendError('unsupported', 'Public access can only be changed for the whole container', { path: item.path })
      const unknown = acl.entries.find(e => e.identifier !== EVERYONE.identifier || (e.role !== READ && e.role !== LIST))
      if (unknown) throw new BackendError('invalid-argument', `Containers cannot grant ${unknown.role} to ${unknown.displayName ?? unknown.identifier}`, { path: item.path })
      const access = acl.entries.some(e => e.role === LIST) ? 'container' : acl.entries.length ? 'blob' : undefined
      // The request also replaces the stored access policies, and with them would revoke every signature that uses one.
      const { policies } = await containerAcl(client, name.container, o?.signal)
      await client.send({
        method: 'PUT', container: name.container, query: { restype: 'container', comp: 'acl' }, ...(o?.signal && { signal: o.signal }),
        headers: { 'x-ms-blob-public-access': access, 'content-type': 'application/xml' }, body: `<?xml version="1.0" encoding="utf-8"?>${policies}`,
      })
    },
    roles: item => item.type === 'volume' ? [READ, LIST] : hierarchical ? POSIX_ROLES : [],
    grantees: item => item.type === 'volume' ? [{ ...EVERYONE, label: 'Everyone' }] : hierarchical ? [
      { kind: 'user', label: 'User (object ID)', placeholder: '00000000-0000-0000-0000-000000000000' },
      { kind: 'group', label: 'Group (object ID)', placeholder: '00000000-0000-0000-0000-000000000000' },
      { kind: 'other', label: 'Mask', identifier: 'mask' },
    ] : [],
  }
}

/** Standard headers and custom metadata of a file, as shown in the editor. */
export function editableMetadata(response: HttpResponse): Record<string, string> {
  const headers = CONTENT_HEADERS.flatMap(name => { const value = response.header(name); return value ? [[name, value] as const] : [] })
  const custom = Object.entries(responseMetadata(response)).filter(([k]) => k.toLowerCase() !== FOLDER_MARKER)
  return Object.fromEntries([...headers, ...custom])
}

interface MetadataTarget { request: AzureRequest; response: HttpResponse; folder: boolean; volume: boolean }

/** Reads the blob or container that holds the metadata of `item`. */
async function metadataTarget(client: AzureClient, item: PathRef, hierarchical: boolean, signal?: AbortSignal): Promise<MetadataTarget> {
  let name: BlobName = blobName(item)
  const volume = name.root ?? false, options = signal && { signal }
  if (volume) {
    const query = { restype: 'container' }
    return { request: { container: name.container, query, ...options }, response: await client.send({ method: 'HEAD', container: name.container, query, ...options }), folder: false, volume }
  }
  const folder = isFolder(item)
  if (folder) {
    const marker = await findFolder(client, name, hierarchical, signal)
    if (!marker) throw new BackendError('unsupported', 'This folder only exists through the names of its files and cannot have properties', { path: item.path })
    name = { container: name.container, key: marker.key }
  }
  return { request: { container: name.container, key: name.key, ...options }, response: await client.head(name, signal), folder, volume }
}

/** Like `metadataTarget` for a change, which only the current version permits. Uploads return a reference to that version. */
async function changeTarget(client: AzureClient, item: PathRef, hierarchical: boolean, signal?: AbortSignal): Promise<MetadataTarget> {
  const target = await metadataTarget(client, item, hierarchical, signal)
  if (item.versionId !== undefined && target.response.header('x-ms-is-current-version') !== 'true') {
    throw new BackendError('unsupported', 'Previous versions cannot be changed', { path: item.path })
  }
  return target
}

/** Changes a blob, unless it was replaced since `etag` was read. `applied` recognises the change after a lost answer. */
function change(client: AzureClient, { request }: MetadataTarget, comp: string, headers: Record<string, string | undefined>, etag: string | undefined, applied: (response: HttpResponse) => boolean): Promise<HttpResponse> {
  const change = { ...request, method: 'PUT', query: { ...request.query, comp }, headers: { ...headers, 'if-match': etag } }
  return client.once(change, async started => {
    const found = await client.send({ ...request, method: 'HEAD' })
    return createdSince(started, found, 'last-modified') && applied(found) ? found : undefined
  })
}

async function replaceMetadata(client: AzureClient, target: MetadataTarget, custom: Record<string, string>, etag = target.response.header('etag')): Promise<void> {
  const metadata = { ...custom, ...(target.folder && { [FOLDER_MARKER]: 'true' }) }, headers = metadataHeaders(metadata)
  // Containers do not support the condition.
  if (target.volume) return void await client.send({ ...target.request, method: 'PUT', query: { ...target.request.query, comp: 'metadata' }, headers })
  const fold = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]))
  await change(client, target, 'metadata', headers, etag, found => isDeepStrictEqual(fold(responseMetadata(found)), fold(metadata)))
}

export function metadataFeature(client: AzureClient, hierarchical: boolean): MetadataFeature {
  return {
    async get(item, o) {
      const { response, volume, folder } = await metadataTarget(client, item, hierarchical, o?.signal)
      const all = editableMetadata(response)
      return volume || folder ? Object.fromEntries(Object.entries(all).filter(([k]) => !CONTENT_HEADERS.includes(k))) : all
    },
    async set(item, metadata, o) {
      const { content, custom } = splitMetadata(metadata)
      const target = await changeTarget(client, item, hierarchical, o?.signal)
      const current = splitMetadata(editableMetadata(target.response))
      const wanted = (actual: Record<string, string>) => CONTENT_HEADERS.every(name => (content[name] ?? '') === (actual[name] ?? ''))
      if (wanted(current.content) || target.volume || target.folder) return replaceMetadata(client, target, custom)
      // Replaces all properties, including the checksum.
      const headers = { ...contentHeaders(content), 'x-ms-blob-content-md5': target.response.header('content-md5') }
      const response = await change(client, target, 'properties', headers, target.response.header('etag'), found => wanted(splitMetadata(editableMetadata(found)).content))
      await replaceMetadata(client, target, custom, response.header('etag'))
    },
    suggestions: CONTENT_HEADERS,
  }
}

/** Modification dates are kept as metadata. */
export function timestampFeature(client: AzureClient, hierarchical: boolean): TimestampFeature {
  return {
    async set(item, times, o) {
      if (times.modified === undefined) return
      const target = await changeTarget(client, item, hierarchical, o?.signal)
      if (target.volume) throw new BackendError('unsupported', 'Containers have no modification date that can be changed', { path: item.path })
      await replaceMetadata(client, target, withModified(splitMetadata(editableMetadata(target.response)).custom, times.modified))
    },
  }
}

export const TIERS: Choice[] = ['Hot', 'Cool', 'Cold', 'Archive'].map(id => ({ id, label: id }))

async function setTier(client: AzureClient, item: PathRef, tier: string, signal?: AbortSignal): Promise<void> {
  const name = blobName(item)
  if (name.root || isFolder(item)) throw new BackendError('unsupported', 'Only files have an access tier', { path: item.path })
  await client.send({
    method: 'PUT', container: name.container, key: name.key, query: { ...revisionQuery(name), comp: 'tier' }, headers: { 'x-ms-access-tier': tier }, ...(signal && { signal }),
  })
}

export function storageClassFeature(client: AzureClient): StorageClassFeature {
  return {
    options: () => TIERS,
    async get(item, o) {
      if (isFolder(item)) return undefined
      return (await client.head(blobName(item), o?.signal)).header('x-ms-access-tier')
    },
    set: (item, tier, o) => setTier(client, item, tier, o?.signal),
  }
}

/** Rehydration moves the file back to the hot tier for good; the service knows no temporary copies, so `days` does not apply. */
export function restoreFeature(client: AzureClient): RestoreFeature {
  return {
    supported: item => item.type === 'file' && item.versionId === undefined && item.attributes.storageClass === 'Archive' && !item.attributes.custom?.['azure.archive'],
    restore: (item, _days, o) => setTier(client, item, 'Hot', o?.signal),
  }
}

/** Storage Analytics logs of the whole account, which always go to the container `$logs`. */
export function loggingFeature(client: AzureClient): LoggingFeature {
  const request = { query: { restype: 'service', comp: 'properties' } }
  const read = async (signal?: AbortSignal) => child(await client.xml({ ...request, ...(signal && { signal }) }), 'Logging')
  return {
    account: true,
    async get(_volume, o) {
      const logging = await read(o?.signal)
      return { enabled: ['Read', 'Write', 'Delete'].some(kind => textOf(logging, kind) === 'true'), target: '$logs' }
    },
    async set(_volume, config, o) {
      const retention = child(await read(o?.signal), 'RetentionPolicy')
      const flags = ['Delete', 'Read', 'Write'].map(kind => `<${kind}>${config.enabled}</${kind}>`).join('')
      // Settings that are not part of the document stay as they are.
      await client.send({
        ...request, method: 'PUT', headers: { 'content-type': 'application/xml' }, ...(o?.signal && { signal: o.signal }),
        body: `<?xml version="1.0" encoding="utf-8"?><StorageServiceProperties><Logging><Version>1.0</Version>${flags}${retention ? serialize(retention) : '<RetentionPolicy><Enabled>false</Enabled></RetentionPolicy>'}</Logging></StorageServiceProperties>`,
      })
    },
    targets: async () => ['$logs'],
  }
}
