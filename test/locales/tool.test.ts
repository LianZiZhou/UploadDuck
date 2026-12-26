import { describe, expect, it } from 'vitest'
import { assignMnemonics, checkCatalogue, extract, merge, mnemonic, pluralForms } from '../../scripts/i18n.mjs'
import type { Text } from '../../scripts/i18n.mjs'

const FIXTURE = 'test/locales/fixtures/sample.tsx'
const text = (text: string, more: Partial<Text> = {}): Text => ({ text, places: ['x:1'], uses: ['ui'], ...more })

describe('extraction', () => {
  const { texts, problems } = extract([FIXTURE, 'src/shared/i18n.ts'])
  const own = texts.filter(x => x.places.some(p => p.startsWith(FIXTURE)))
  const find = (wanted: string) => own.find(x => x.text === wanted)

  it('follows constants, functions and helpers', () => {
    expect(own.map(x => x.text)).toEqual(['&Name:', '1 apple', 'First tab', 'N&umber:', 'Named', 'Nameless', 'Nothing entered.', 'Second tab', 'Switched off', 'Switched on', '{0} apples'])
    expect(find('Switched off')?.places).toEqual([`${FIXTURE}:4`])
  })
  it('knows counted texts, widths and dialogs', () => {
    expect(find('{0} apples')?.plural).toBe(true)
    expect(find('1 apple')?.plural).toBeUndefined()
    expect(find('&Name:')?.limit).toBe(90)
    expect([...find('&Name:')!.scopes!]).toEqual([...find('N&umber:')!.scopes!])
  })
  it('reports what cannot be translated', () => {
    const reported = problems.filter(p => p.at.startsWith(FIXTURE)).map(p => `${p.kind}: ${p.text}`).sort()
    expect(reported).toEqual(['built: `Hello ${name}`', 'unknown: server.greeting', 'unwrapped: Loose text', 'unwrapped: Not wrapped'])
  })
})

describe('mnemonics', () => {
  const scopes = new Map([['menu', ['&Open', '&Save', 'E&xit']]])
  it('are unique within a menu and keep the choice of the translator', () => {
    const result = assignMnemonics('de', { '&Open': 'Öffnen', '&Save': 'Speichern', 'E&xit': '&Schließen' }, scopes)
    expect(new Set(Object.values(result).map(mnemonic)).size).toBe(3)
    expect(mnemonic(result['E&xit']!)).toBe('s')
    // Ö is not on every keyboard.
    expect(mnemonic(result['&Open']!)).toBe('f')
  })
  it('move others when a label has only one letter to offer', () => {
    const result = assignMnemonics('de', { '&Open': 'ab', '&Save': 'a', 'E&xit': 'ac' }, scopes)
    expect(Object.values(result).map(mnemonic).sort()).toEqual(['a', 'b', 'c'])
  })
  it('fit every menu that a label belongs to', () => {
    const both = new Map([['first', ['&Open', '&Save', '&Print']], ['second', ['&Open', 'E&xit']]])
    const result = assignMnemonics('de', { '&Open': 'abc', '&Save': 'b', '&Print': 'c', 'E&xit': 'ad' }, both)
    expect([result['&Open'], result['&Save'], result['&Print'], result['E&xit']].map(x => mnemonic(x!))).toEqual(['a', 'b', 'c', 'd'])
  })
  it('use the classic form in East Asian languages', () => {
    expect(assignMnemonics('zh-CN', { '&Open...': '打开...', '&Name:': '名称:', 'E&xit': '退出(&Q)' }, scopes)).toEqual({ '&Open...': '打开(&O)...', '&Name:': '名称(&N):', 'E&xit': '退出(&X)' })
  })
  it('are consonants in Thai', () => {
    expect(mnemonic(assignMnemonics('th', { '&Open': 'เปิด' }, scopes)['&Open']!)).toBe('ป')
  })
})

describe('checks', () => {
  const check = (tag: string, source: Text[], catalogue: Record<string, string>, scopes = new Map<string, string[]>()) => checkCatalogue(tag, catalogue, source, scopes)

  it('compare placeholders, blanks, dots and mnemonics', () => {
    const bad: [string, string, string][] = [
      ['{0} of {1}', '{0} von', 'placeholders'], ['Not imported: ', 'Nicht importiert:', 'blanks'], ['Open...', 'Öffnen', 'dots'], ['Name:', 'Name', 'colon'],
      ['&Open', 'Öffnen', 'no mnemonic'], ['Open', 'Öff&nen', 'without one'],
    ]
    for (const [source, translation, message] of bad) expect(check('de', [text(source)], { [source]: translation }).errors.join()).toContain(message)
    expect(check('de', [text('Save && exit')], { 'Save && exit': 'Speichern && beenden' }).errors).toEqual([])
  })
  it('keep names that have to be found or typed', () => {
    const source = 'Set KRB5CCNAME, or switch off sharepoint.groups.enable in ~/.ssh/config.'
    expect(check('de', [text(source)], { [source]: 'KRB5CCNAME setzen oder sharepoint.groups.enable in ~/.ssh/config ausschalten.' }).errors).toEqual([])
    expect(check('de', [text(source)], { [source]: 'KRB5CCNAME setzen oder sharepoint.gruppen.enable in ~/.ssh/config ausschalten.' }).errors.join()).toContain('sharepoint.groups.enable has to stay')
    expect(check('fr', [text('A&bout UploadDuck')], { 'A&bout UploadDuck': 'À propos d\'UploadDuc&k' }).errors).toEqual([])
  })
  it('reject characters that the interface shows as U+FFFD', () => {
    for (const mark of ['\u200e', '\u2068', '\u202e', '\ufeff']) expect(check('he', [text('Size')], { Size: `${mark}גודל` }).errors.join()).toContain('invisible')
    const hint = 'The expression has to match the whole name. Examples: \\d a digit'
    expect(check('he', [text(hint)], { [hint]: 'דוגמאות: \u200e\\d ספרה' }).errors).toEqual([])
  })
  it('find letters used twice', () => {
    const labels = ['&Open', '&Save'], scopes = new Map([['menu', labels]])
    expect(check('de', labels.map(x => text(x)), { '&Open': '&Sehen', '&Save': '&Sichern' }, scopes).errors[0]).toContain('same mnemonic in menu')
    // Nothing better is possible here.
    expect(check('de', labels.map(x => text(x)), { '&Open': '&a', '&Save': '&a' }, scopes)).toMatchObject({ errors: [], warnings: [expect.stringContaining('same mnemonic')] })
  })
  it('ask for the plural forms of the language', () => {
    expect(pluralForms('de')).toEqual([])
    expect(pluralForms('pl')).toEqual(['few'])
    expect(pluralForms('ru').sort()).toEqual(['few', 'one'])
    const files = [text('{0} files', { plural: true })]
    expect(check('ru', files, { '{0} files': '{0} файлов' }).missing.sort()).toEqual(['{0} files|few', '{0} files|one'])
    expect(check('de', files, { '{0} files': '{0} Dateien', '{0} files|few': 'x' }).obsolete).toEqual(['{0} files|few'])
  })
  it('warn about texts that are too wide', () => {
    expect(check('de', [text('Size', { limit: 40 })], { Size: 'Ungefähre Größe' }).warnings[0]).toContain('wider than 40')
  })
  it('merging drops obsolete texts and keeps the others', () => {
    expect(merge('de', { New: 'Neu', Empty: '' }, [text('New'), text('Old'), text('Empty')], new Map(), { Old: 'Alt', Gone: 'Weg' })).toEqual({ New: 'Neu', Old: 'Alt' })
  })
})
