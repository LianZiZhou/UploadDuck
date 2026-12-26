import { useEffect, useState } from 'react'
import type { Host } from '../../../core/contracts/index.ts'
import type { DuckBridge } from '../../../shared/api.ts'

/** Icons of web sites by bookmark and address. A failed one is only asked for again when the address changes. */
const known = new Map<string, Promise<string | undefined>>()
const keyOf = (h: Host) => `${h.uuid}\n${h.webUrl}`
const PARALLEL = 4

/** Data URLs by bookmark. The list is shown at once; the icons follow one by one, those of the first bookmarks first. */
export function useFavicons(engine: DuckBridge['engine'], hosts: Host[], enabled: boolean): ReadonlyMap<string, string> {
  const [icons, setIcons] = useState<ReadonlyMap<string, string>>(new Map())
  const wanted = enabled ? hosts.filter(h => h.webUrl) : []
  useEffect(() => {
    let current = true
    const waiting = [...wanted]
    setIcons(new Map())
    const next = async (): Promise<void> => {
      const host = waiting.shift()
      if (!host || !current) return
      const key = keyOf(host)
      if (!known.has(key)) known.set(key, engine.call('bookmarks.favicon', host.uuid).catch(() => undefined))
      const icon = await known.get(key)
      // The engine only returns images; anything else would be a mistake there.
      if (current && icon?.startsWith('data:image/')) setIcons(old => new Map(old).set(host.uuid, icon))
      return next()
    }
    for (let i = 0; i < PARALLEL; i++) void next()
    return () => { current = false }
  }, [wanted.map(keyOf).join('\n\n')])
  return icons
}
