import type { MkdirOptions, PathRef, RemoteItem } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { throwIfAborted } from '../../core/util/async.ts'
import { isRoot, keyOf, makeItem, volumeOf } from '../../core/util/paths.ts'
import type { HeaderMap } from '../../core/net/http.ts'
import type { Region, SwiftStore } from './store.ts'

export const DIRECTORY = 'application/directory'

export async function mkdir(store: SwiftStore, directory: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
  throwIfAborted(options.signal)
  if (isRoot(directory)) throw new BackendError('conflict', undefined, { path: '/' })
  return keyOf(directory.path) ? createPlaceholder(store, directory, {}, options.signal) : createContainer(store, directory, options)
}

async function createContainer(store: SwiftStore, directory: PathRef, { region: wanted = directory.region, storageClass, signal }: MkdirOptions): Promise<RemoteItem> {
  const container = volumeOf(directory.path)!
  const region: Region | undefined = wanted === undefined ? store.regions[0] : store.regions.find(r => r.region === wanted)
  if (!region) throw new BackendError('invalid-argument', `Unknown region ${wanted}`, { path: directory.path })
  const response = await store.send({ region, container }, { method: 'PUT', headers: { 'x-storage-policy': storageClass }, ...(signal && { signal }) })
  // Creating is idempotent on the server: 202 means that the container was there before.
  if (response.status === 202) throw new BackendError('conflict', `The container ${container} already exists`, { path: directory.path, status: 202 })
  store.forget({ region, container })
  const place = region.region === undefined ? {} : { region: region.region }
  return makeItem(directory.path, 'volume', { ...place, ...(storageClass && { storageClass }) }, place)
}

/** An empty object with a directory content type stands for the folder. */
export async function createPlaceholder(store: SwiftStore, directory: PathRef, headers: HeaderMap = {}, signal?: AbortSignal): Promise<RemoteItem> {
  const place = await store.locate(directory, signal, true)
  const response = await store.send(place, { method: 'PUT', headers: { ...headers, 'content-type': DIRECTORY, 'if-none-match': '*' }, allow: [412], ...(signal && { signal }) })
  if (response.status === 412) throw new BackendError('conflict', undefined, { path: directory.path, status: 412 })
  const region = place.region.region === undefined ? {} : { region: place.region.region }
  return makeItem(directory.path, 'directory', { modified: Date.now(), contentType: DIRECTORY, ...region }, region)
}
