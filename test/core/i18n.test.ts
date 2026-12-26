import { afterEach, expect, it } from 'vitest'
import { formatLocale, setCatalogue, t, tn } from '../../src/shared/i18n.ts'

afterEach(() => setCatalogue('en', {}))

it('translates texts, arguments and filled-in engine messages', () => {
  expect(t('Copy {0} to {1}', 'a', 'b')).toBe('Copy a to b')
  setCatalogue('de', { Cancel: 'Abbrechen', 'Copy {0} to {1}': '{0} nach {1} kopieren', 'The folder {0} does not exist': 'Der Ordner {0} ist nicht vorhanden', 'Deleting {0}': '{0} wird gelöscht', '{0} items': '{0} Objekte' })
  expect(t('Cancel')).toBe('Abbrechen')
  expect(t('Copy {0} to {1}', '$1', '{0}')).toBe('$1 nach {0} kopieren')
  expect(t('Deleting a.txt')).toBe('a.txt wird gelöscht')
  expect(t('Deleting 5 items')).toBe('5 Objekte wird gelöscht')
  expect(t('The folder /x (1) does not exist')).toBe('Der Ordner /x (1) ist nicht vorhanden')
  expect(t('Something new')).toBe('Something new')
  expect(t('The folder /x does not exist\n\nCancel')).toBe('Der Ordner /x ist nicht vorhanden\n\nAbbrechen')
})
it('is safe with texts from servers', () => {
  setCatalogue('de', { 'Copy {0} to {1} and {2}': '{0} {1} {2}' })
  expect(t('constructor')).toBe('constructor')
  const start = performance.now()
  const text = 'Copy ' + 'x to y '.repeat(100_000)
  expect(t(text)).toBe(text)
  expect(performance.now() - start).toBeLessThan(100)
})
it('uses the plural forms of the language', () => {
  expect([tn(1, '1 file', '{0} files'), tn(2500, '1 file', '{0} files')]).toEqual(['1 file', '2,500 files'])
  setCatalogue('ru', { '1 file': '1 файл', '{0} files': '{0} файлов', '{0} files|one': '{0} файл', '{0} files|few': '{0} файла' })
  expect([1, 3, 5, 21].map(n => tn(n, '1 file', '{0} files'))).toEqual(['1 файл', '3 файла', '5 файлов', '21 файл'])
})
it('keeps the direction of values to themselves in Hebrew only, and never in texts without values', () => {
  setCatalogue('he', { '{0}, {1} of {2}': '{0}, {1} מתוך {2}', '{0} link': 'קישור אל {0}', 'Deleting {0}': 'מוחק את {0}' })
  expect(t('{0}, {1} of {2}', 'a.txt', 6, 24)).toBe('\u2068a.txt\u2069, \u20686\u2069 מתוך \u206824\u2069')
  expect(t('Deleting a.txt')).toBe('מוחק את \u2068a.txt\u2069')
  // This one becomes a file name.
  expect(t('{0} link').replace('{0}', () => 'a.txt')).toBe('קישור אל a.txt')
  setCatalogue('de', { 'Deleting {0}': '{0} wird gelöscht' })
  expect(t('Deleting a.txt')).toBe('a.txt wird gelöscht')
})
it('formats numbers in Galician, which Electron does not know, like in Spanish', () => {
  setCatalogue('gl', { '{0} files': '{0} ficheiros' })
  expect(formatLocale()).toBe('es')
  expect(tn(12500, '1 file', '{0} files')).toBe('12.500 ficheiros')
})
