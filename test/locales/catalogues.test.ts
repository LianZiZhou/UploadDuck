import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { checkCatalogue, extract, locales, mnemonicScopes, readCatalogue } from '../../scripts/i18n.mjs'
import { chooseLocale } from '../../src/main/locale.ts'
import { setCatalogue, t, tn } from '../../src/shared/i18n.ts'

const TAGS = ['ca', 'cs', 'da', 'de', 'el', 'es', 'et', 'fi', 'fr', 'gl', 'he', 'hr', 'hu', 'id', 'it', 'ja', 'ko', 'lv', 'nb', 'nl', 'pl', 'pt-BR', 'pt-PT', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv', 'th', 'tr', 'uk', 'zh-CN', 'zh-TW']
const glossary = JSON.parse(readFileSync('test/locales/glossary.json', 'utf8')) as Record<string, Record<string, string>>
const { texts, problems } = extract(), scopes = mnemonicScopes(texts)
afterAll(() => setCatalogue('en', {}))

it('every text of the application can be translated', () => {
  expect(problems.map(p => `${p.at} ${p.kind}: ${p.text}`)).toEqual([])
})
it('all languages are there, with a glossary', () => {
  expect(locales()).toEqual(TAGS)
  expect(Object.keys(glossary).sort()).toEqual(TAGS)
  const terms = Object.keys(glossary.de!)
  for (const tag of TAGS) expect(Object.keys(glossary[tag]!), tag).toEqual(terms)
})
it('system languages find their catalogue', () => {
  const wanted = { 'zh-Hans-CN': 'zh-CN', 'zh-HK': 'zh-TW', 'pt-AO': 'pt-BR', 'pt-PT': 'pt-PT', 'de-AT': 'de', 'he-IL': 'he', 'sr-Cyrl-RS': 'sr', 'nb-NO': 'nb' }
  for (const [system, tag] of Object.entries(wanted)) expect(chooseLocale([system], [...TAGS, 'en']), system).toBe(tag)
})

describe.each(TAGS)('%s', tag => {
  const catalogue = readCatalogue(tag)

  it('is complete and consistent', () => {
    const { errors, missing, obsolete } = checkCatalogue(tag, catalogue, texts, scopes)
    expect({ errors, missing, obsolete }).toEqual({ errors: [], missing: [], obsolete: [] })
  })
  it('translates engine messages with their values filled in', () => {
    setCatalogue(tag, catalogue)
    const wrong: string[] = []
    for (const { text, uses } of texts) {
      // Messages with a single fixed word are not recognised, see isPattern() in i18n.ts.
      const words = text.replace(/\{\d\}/g, '').match(/\p{L}{2,}/gu)?.length ?? 0
      if (!uses.includes('engine') || !/\{\d\}/.test(text) || words < 2) continue
      const values = ['report.txt', 'ftp.example.net', '42', 'x']
      const fill = (s: string) => s.replace(/\{(\d)\}/g, (_, i: string) => values[Number(i)]!)
      if (t(fill(text)) !== fill(catalogue[text] ?? text)) wrong.push(`${text}: ${t(fill(text))}`)
    }
    expect(wrong).toEqual([])
  })
  it('counts', () => {
    setCatalogue(tag, catalogue)
    for (const n of [2, 3, 5, 11, 21, 22, 100]) {
      const text = tn(n, '1 file', '{0} files')
      expect(text).not.toMatch(/\{0\}| files/)
      if (n !== 2) expect(text).toContain(n.toLocaleString(tag))
    }
  })
})
