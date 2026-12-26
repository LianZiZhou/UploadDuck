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
it('translates counted values inside of engine messages', () => {
  setCatalogue('ru', { 'Signed URL (expires in {0})': 'Ссылка (срок: {0})', '{0} minutes': '{0} минут', '{0} minutes|few': '{0} минуты', '{0} days': '{0} дней' })
  expect(['90 minutes', '3 minutes', '7 days'].map(v => t(`Signed URL (expires in ${v})`))).toEqual(['Ссылка (срок: 90 минут)', 'Ссылка (срок: 3 минуты)', 'Ссылка (срок: 7 дней)'])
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
it('formats numbers in Galician, which Electron does not know, like in Spanish', () => {
  setCatalogue('gl', { '{0} files': '{0} ficheiros' })
  expect(formatLocale()).toBe('es')
  expect(tn(12500, '1 file', '{0} files')).toBe('12.500 ficheiros')
})
