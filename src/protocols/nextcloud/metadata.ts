import { CUSTOM_NS } from '../webdav/properties.ts'
import type { PropertyAccess } from '../webdav/properties.ts'
import { propertyText } from '../webdav/multistatus.ts'
import type { PropertyName } from '../webdav/multistatus.ts'

const INDEX = { ns: CUSTOM_NS, name: 'uploadduck-properties' }
const toKey = ({ ns, name }: PropertyName) => `{${ns}}${name}`

/**
 * Nextcloud and ownCloud store custom properties but only return the ones a request names. An additional property lists
 * the names, so that a request for all properties finds what this client has stored.
 */
export function indexedProperties(access: PropertyAccess): PropertyAccess {
  const index = async (ref: Parameters<PropertyAccess['lookup']>[0], signal?: AbortSignal): Promise<Map<string, PropertyName>> => {
    const text = propertyText(await access.lookup(ref, [INDEX], signal), INDEX) ?? ''
    return new Map([...text.matchAll(/\{([^}]*)\}(\S+)/g)].map(m => [m[0], { ns: m[1]!, name: m[2]! }]))
  }
  return {
    async lookup(ref, names, signal) { return access.lookup(ref, names ?? [...(await index(ref, signal)).values(), INDEX], signal).then(r => ({ ...r, properties: r.properties.filter(p => p.name !== INDEX.name) })) },
    async patch(ref, set, remove, signal) {
      const names = await index(ref, signal)
      for (const p of remove) names.delete(toKey(p))
      for (const p of set) names.set(toKey(p), p)
      return names.size ? access.patch(ref, [...set, { ...INDEX, value: [...names.keys()].join(' ') }], remove, signal) : access.patch(ref, set, [...remove, INDEX], signal)
    },
  }
}
