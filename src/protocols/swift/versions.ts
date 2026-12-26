import type { OpOptions, PathRef, RemoteItem, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { mapLimit, throwIfAborted } from '../../core/util/async.ts'
import { encodeRfc3986 } from '../../core/util/paths.ts'
import { objectItem } from './browse.ts'
import { archiveContainer, cleansSegments, discardSegments, inspectObject, isSegmentsContainer, PARALLEL, readManifest, serverCopy, versioningOf } from './segments.ts'
import type { Leftovers } from './segments.ts'
import type { ObjectPlace, SwiftStore } from './store.ts'

/** Name prefix in an archive container: length of the name in bytes as three hexadecimal digits, then the name. */
export function archivePrefix(key: string): string { return Buffer.byteLength(key).toString(16).padStart(3, '0') + key + '/' }

/** Previous versions of a file, newest first. Those in an archive container get their location there as version id. */
async function versions(store: SwiftStore, file: PathRef, { signal }: OpOptions = {}): Promise<RemoteItem[]> {
  throwIfAborted(signal)
  const place = await store.locate({ path: file.path, type: 'file', ...(file.region !== undefined && { region: file.region }) }, signal)
  const mode = await versioningOf(store, place, signal)
  const items: RemoteItem[] = []
  if (mode?.kind === 'objects') {
    search: for await (const rows of store.rows(place, { versions: '', prefix: place.key }, signal)) {
      for (const row of rows) {
        // Longer names with the same beginning follow.
        if (row.name !== place.key) break search
        const item = await objectItem(store, place, file.path, row, signal)
        if (item.attributes.previousVersion) items.push(item)
      }
    }
  } else if (mode) {
    const archive = { region: place.region, container: mode.container, key: '' }
    for await (const rows of store.rows(archive, { prefix: archivePrefix(place.key) }, signal)) {
      for (const row of rows) {
        const item = await objectItem(store, archive, file.path, { ...row, is_latest: false }, signal)
        // The name ends with the time at which this version was uploaded, the listing has the time of its replacement.
        const uploaded = Number(row.name!.slice(row.name!.lastIndexOf('/') + 1)) * 1000
        items.push({ ...item, versionId: `${mode.container}/${row.name}`, attributes: { ...item.attributes, ...(uploaded > 0 && { modified: Math.floor(uploaded) }) } })
      }
    }
  }
  return items.sort((a, b) => (b.attributes.modified ?? 0) - (a.attributes.modified ?? 0))
}

export async function deleteVersion(store: SwiftStore, version: PathRef, signal?: AbortSignal): Promise<void> {
  const place = await store.locate(version, signal, true)
  const info = await inspectObject(store, place, signal)
  const leftovers = info?.large && cleansSegments(store) ? [await exclusiveSegments(store, version, place, signal)] : []
  await store.send(place, { method: 'DELETE', allow: [404], ...(signal && { signal }) })
  await discardSegments(store, leftovers, signal)
}

/** Segments of one version that no other version refers to; restoring a version leaves two manifests for the same data. */
async function exclusiveSegments(store: SwiftStore, version: PathRef, place: ObjectPlace, signal?: AbortSignal): Promise<Leftovers> {
  const collect = async (ref: PathRef) => {
    const target = await store.locate(ref, signal)
    const info = await inspectObject(store, target, signal)
    return info?.large ? readManifest(store, target, info, signal) : { segments: [], signatures: [] }
  }
  const current: PathRef = { path: version.path, type: 'file', ...(version.region !== undefined && { region: version.region }) }
  const others = (await versions(store, current, signal && { signal })).filter(v => v.versionId !== version.versionId && !v.attributes.deleteMarker)
  const used = new Set((await mapLimit([current, ...others], PARALLEL, collect)).flatMap(m => m.segments).map(s => `${s.container}/${s.key}`))
  const { segments, signatures } = await collect(version)
  return { owner: { ...place }, signatures, segments: segments.filter(s => s.container !== place.container && isSegmentsContainer(s.container) && !used.has(`${s.container}/${s.key}`)) }
}

export function createVersioning(store: SwiftStore): VersioningFeature | undefined {
  // Without announcement the provider may still have versions; the header of the container decides.
  if (!store.regions.some(({ capabilities: c }) => !c.known || c.objectVersioning || c.versionsLocation)) return undefined
  return {
    deletable: true,
    versions: (file, options) => versions(store, file, options),
    async revert(version, { signal } = {}) {
      if (version.versionId === undefined) throw new BackendError('invalid-argument', 'Not a previous version', { path: version.path })
      const from = await store.locate(version, signal, true)
      const to = await store.locate({ path: version.path, type: 'file', ...(version.region !== undefined && { region: version.region }) }, signal)
      const info = await inspectObject(store, from, signal)
      if (!info) throw new BackendError('not-found', undefined, { path: version.path, status: 404 })
      await serverCopy(store, from, to, { manifest: info.large !== undefined, ...(signal && { signal }) })
    },
    config: {
      async get(volume, { signal } = {}) {
        const place = await store.locate(volume, signal)
        store.touch(place)
        const mode = await versioningOf(store, place, signal)
        return { enabled: mode?.kind === 'objects' ? mode.enabled : mode !== undefined }
      },
      async set(volume, { enabled }, { signal } = {}) {
        const place = await store.locate(volume, signal, true)
        const { region, container } = place
        store.touch(place)
        const mode = await versioningOf(store, place, signal)
        if (enabled === (mode?.kind === 'objects' ? mode.enabled : mode !== undefined)) return
        const post = (headers: Record<string, string>) => store.send({ region, container }, { method: 'POST', headers, ...(signal && { signal }) })
        if (!enabled) await post(mode?.kind === 'objects' ? { 'X-Versions-Enabled': 'false' } : { 'X-Remove-Versions-Location': 'x' })
        else if (region.capabilities.objectVersioning) await post({ 'X-Versions-Enabled': 'true' })
        else {
          const archive = archiveContainer(container)
          await store.send({ region, container: archive }, { method: 'PUT', ...(signal && { signal }) })
          await post({ 'X-Versions-Location': encodeRfc3986(archive) })
        }
        store.touch(place)
        // Servers without the feature ignore the header.
        if (enabled && !await versioningOf(store, place, signal)) throw new BackendError('unsupported', 'The server does not support versioning', { path: volume.path })
      },
    },
  }
}
