import type { IconProps } from '../kit/types.ts'
import { root } from '../kit/dom.ts'
import { pixelRatio } from '../kit/runtime.ts'
import { BADGES } from './badges.ts'
import { DRAWINGS } from './set.ts'
import { embossed, PALETTE, Pen, toDataUri } from './raster.ts'
import type { Raster } from './raster.ts'

export const iconNames: string[] = Object.keys(DRAWINGS).sort()
export const badgeNames: string[] = Object.keys(BADGES).sort()

/** Unknown protocols and unknown names get a generic drawing. */
function known(name: string): string {
  if (Object.hasOwn(DRAWINGS, name)) return name
  return name.startsWith('protocol/') ? 'protocol/generic' : 'file'
}

/** The icon drawn for `size` device pixels. */
export function rasterIcon(name: string, size: number, badge?: string): Raster {
  const pen = new Pen(size)
  DRAWINGS[known(name)]!(pen)
  if (badge) BADGES[Object.hasOwn(BADGES, badge) ? badge : 'alias']!(pen)
  return pen
}

const cache = new Map<string, string>()
export function iconUri(name: string, size: number, badge?: string, disabled?: boolean): string {
  const key = `${name}|${size}|${badge ?? ''}|${disabled ? 1 : 0}`
  let uri = cache.get(key)
  if (!uri) {
    const raster = rasterIcon(name, size, badge)
    uri = toDataUri(disabled ? embossed(raster) : { size: raster.size, px: raster.px.map(c => c === '.' ? undefined : PALETTE[c]) })
    cache.set(key, uri)
  }
  return uri
}

/** Decorative unless `title` is given. */
export function Icon(p: IconProps) {
  const size = p.size ?? 16
  const device = Math.round(size * pixelRatio.use())
  return <img {...root('k-icon', p)} src={iconUri(p.name, device, p.badge, p.disabled)} width={size} height={size} alt={p.title ?? ''} draggable={false} />
}
