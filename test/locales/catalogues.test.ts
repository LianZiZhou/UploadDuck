import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { checkCatalogue, extract, locales, mnemonicScopes, readCatalogue, sourceCollisions } from '../../scripts/i18n.mjs'
import { chooseLocale } from '../../src/main/locale.ts'
import { setCatalogue, t, tn } from '../../src/shared/i18n.ts'

const TAGS = locales()
const glossary = JSON.parse(readFileSync('test/locales/glossary.json', 'utf8')) as Record<string, Record<string, string>>
const { texts, problems } = extract(), scopes = mnemonicScopes(texts)
afterAll(() => setCatalogue('en', {}))

it('every text of the application can be translated', () => {
  expect([...problems, ...sourceCollisions(scopes)].map(p => `${p.at} ${p.kind}: ${p.text}`)).toEqual([])
})
it('finds texts of the engine that are no sentences or begin with a number', () => {
  const engine = new Set(texts.filter(x => x.uses.includes('engine')).map(x => x.text))
  for (const text of ['1 item could not be read', '30 days', 'Deployed', 'Inactive', 'Preparing {0}', 'Uppercase letters']) expect(engine, text).toContain(text)
  for (const code of ['STATUS_{0}', 'InProgress']) expect(engine).not.toContain(code)
})
it('every language has a glossary', () => {
  const terms = Object.keys(glossary.de!)
  for (const tag of TAGS) expect(Object.keys(glossary[tag]!), tag).toEqual(terms)
})
it('system languages find their catalogue', () => {
  const wanted = { 'zh-Hans-CN': 'zh-CN', 'zh-HK': 'zh-TW', 'pt-AO': 'pt-BR', 'pt-PT': 'pt-PT', 'de-AT': 'de', 'he-IL': 'he', 'sr-Cyrl-RS': 'sr', 'nb-NO': 'nb' }
  for (const [system, tag] of Object.entries(wanted)) if (TAGS.includes(tag)) expect(chooseLocale([system], [...TAGS, 'en']), system).toBe(tag)
})

describe.each(TAGS)('%s', tag => {
  const catalogue = readCatalogue(tag)

  it('is consistent and complete', () => {
    const { errors, missing } = checkCatalogue(tag, catalogue, texts, scopes)
    expect(errors).toEqual([])
    // New texts are shown in English until they are translated; `node scripts/i18n.mjs` lists them.
    expect(missing.length, `not translated: ${missing.slice(0, 5).join(' | ')}`).toBeLessThan(texts.length * 0.02)
  })
  it('translates engine messages with their values filled in', () => {
    setCatalogue(tag, catalogue)
    const wrong: string[] = []
    for (const { text, uses } of texts) {
      // Messages with a single fixed word are not recognised, see isPattern() in i18n.ts.
      const words = text.replace(/\{\d\}/g, '').match(/\p{L}{2,}/gu)?.length ?? 0
      if (!uses.includes('engine') || !catalogue[text] || !/\{\d\}/.test(text) || words < 2) continue
      const values = ['report.txt', 'ftp.example.net', '42', 'x']
      const fill = (s: string) => s.replace(/\{(\d)\}/g, (_, i: string) => values[Number(i)]!)
      if (t(fill(text)) !== fill(catalogue[text])) wrong.push(`${text}: ${t(fill(text))}`)
    }
    expect(wrong).toEqual([])
  })
  it('keeps apart what the user has to choose between', () => {
    const groups = [
      ['&Download', '&Transfers', 'U&pload...', '&Synchronize...'], ['Downloads', 'Transfers', 'Uploads', 'Synchronizations'], ['Downloading {0}', 'Transferring {0}', 'Uploading {0}', 'Copying {0}'],
      ['Overwrite', 'Skip', 'Resume', 'Rename', 'Compare', 'Prompt'], ['Allow', 'Deny'], ['Keep Encrypted', 'Store Decrypted'], ['Host Keys', 'Private Key'], ['Download', 'Upload', 'Mirror'],
    ]
    const plain = (text: string) => text.replace(/\s*\(&.\)|&|\.\.\./g, '').toLowerCase()
    for (const group of groups) {
      const shown = group.filter(x => catalogue[x]).map(x => plain(catalogue[x]!))
      expect(new Set(shown).size, shown.join(' | ')).toBe(shown.length)
    }
  })
  it('translates lists and values inside messages', () => {
    setCatalogue(tag, catalogue)
    const rule = t('The password must contain 3 of these kinds of characters:\nUppercase letters\nDigits').split('\n')
    expect(rule).toEqual([catalogue['The password must contain {0} of these kinds of characters:']!.replace('{0}', '3'), catalogue['Uppercase letters'], catalogue.Digits])
    expect(t('Pre-Signed URL (expires in 1 year)')).toContain(catalogue['1 year'])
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
