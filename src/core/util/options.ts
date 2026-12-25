import type { OptionReader } from '../contracts/context.ts'

/** Reads from the first layer that defines the key. */
export function layeredOptions(...layers: (Record<string, string> | ((key: string) => string | undefined) | undefined)[]): OptionReader {
  const get = (key: string): string | undefined => {
    for (const layer of layers) {
      const value = typeof layer === 'function' ? layer(key) : layer && Object.hasOwn(layer, key) ? layer[key] : undefined
      if (value !== undefined) return value
    }
    return undefined
  }
  return {
    get,
    getString: (key, fallback) => get(key) ?? fallback,
    getNumber: (key, fallback) => { const v = get(key); const n = v === undefined || v.trim() === '' ? NaN : Number(v); return Number.isFinite(n) ? n : fallback },
    getBoolean: (key, fallback) => { const v = get(key)?.trim().toLowerCase(); return v === undefined || v === '' ? fallback : v === 'true' || v === '1' || v === 'yes' },
    getList: (key, fallback) => { const v = get(key); return v === undefined ? fallback : v.split(/[\s,]+/).filter(Boolean) },
  }
}
