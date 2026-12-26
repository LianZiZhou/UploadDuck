import { BackendError } from '../../core/errors.ts'
import type { BoxClient } from './client.ts'
import { isMissing } from './ids.ts'
import type { Known } from './ids.ts'
import { RESOURCE } from './items.ts'

/** `global.properties` is the one template that takes arbitrary keys. */
const url = (item: Known): string => {
  if (item.type === 'web_link') throw new BackendError('unsupported', 'Web links have no metadata')
  return `/${RESOURCE[item.type]}/${item.id}/metadata/global/properties`
}

/** Undefined when the item has no metadata at all. */
async function read(client: BoxClient, item: Known, signal?: AbortSignal): Promise<Record<string, string> | undefined> {
  try {
    const all = await client.http.json<Record<string, unknown>>({ url: url(item), ...(signal && { signal }) })
    // Names with a dollar sign describe the template instance.
    return Object.fromEntries(Object.entries(all).filter(([key]) => !key.startsWith('$')).map(([key, value]) => [key, String(value)]))
  } catch (e) {
    if (isMissing(e)) return undefined
    throw e
  }
}

export async function getMetadata(client: BoxClient, item: Known, signal?: AbortSignal): Promise<Record<string, string>> { return await read(client, item, signal) ?? {} }

const pointer = (key: string): string => '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')

/** Replaces all keys. Existing metadata is patched in one request, so nothing is lost when it fails. */
export async function setMetadata(client: BoxClient, item: Known, metadata: Record<string, string>, signal?: AbortSignal): Promise<void> {
  const current = await read(client, item, signal)
  const request = { url: url(item), ...(signal && { signal }) }
  if (!current) {
    if (Object.keys(metadata).length) await client.http.send({ ...request, method: 'POST', json: metadata })
    return
  }
  if (!Object.keys(metadata).length) return void await client.http.send({ ...request, method: 'DELETE' })
  const changes = [
    ...Object.keys(current).filter(key => !Object.hasOwn(metadata, key)).map(key => ({ op: 'remove', path: pointer(key) })),
    ...Object.entries(metadata).filter(([key, value]) => current[key] !== value).map(([key, value]) => ({ op: Object.hasOwn(current, key) ? 'replace' : 'add', path: pointer(key), value })),
  ]
  if (changes.length) await client.http.send({ ...request, method: 'PUT', headers: { 'content-type': 'application/json-patch+json' }, json: changes })
}
