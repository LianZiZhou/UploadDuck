import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Tags of the shipped catalogues. English is the source language and needs none. */
export function availableLocales(dist: string): string[] {
  let tags: string[] = []
  try { tags = JSON.parse(readFileSync(join(dist, 'locales.json'), 'utf8')) as string[] } catch { /* built without catalogues */ }
  return [...new Set([...tags, 'en'])].sort()
}

/** First wanted language that is available: same region, else same language and script (`zh-HK` finds `zh-Hant`). */
export function chooseLocale(wanted: string[], available: string[]): string {
  for (const tag of wanted) {
    const locale = parse(tag)
    if (!locale) continue
    const candidates = available.filter(a => { const l = parse(a); return l?.language === locale.language && l.script === locale.script })
    const best = candidates.find(a => parse(a)!.region === locale.region) ?? candidates[0]
    if (best) return best
  }
  return 'en'
}

function parse(tag: string): Intl.Locale | undefined {
  try { return new Intl.Locale(tag.replaceAll('_', '-')).maximize() } catch { return undefined }
}

export function loadCatalogue(dist: string, tag: string): Record<string, string> | undefined {
  try { return JSON.parse(readFileSync(join(dist, 'locales', `${tag}.json`), 'utf8')) as Record<string, string> } catch { return undefined }
}
