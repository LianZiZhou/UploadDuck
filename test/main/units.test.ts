import type { MenuItemConstructorOptions } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { placeWindow } from '../../src/main/bounds.ts'
import type { Rect } from '../../src/main/bounds.ts'
import { availableLocales, chooseLocale, loadCatalogue } from '../../src/main/locale.ts'
import { macMenu, plain } from '../../src/main/menu.ts'
import { pageFile } from '../../src/main/page-file.ts'
import { argumentTargets, isCleanLink, targetArguments, urlTarget } from '../../src/main/targets.ts'
import { createWindowStateStore } from '../../src/main/window-state.ts'
import { COMMANDS, MENUS } from '../../src/shared/commands.ts'
import { setCatalogue } from '../../src/shared/i18n.ts'

let dir: string
beforeAll(() => { mkdirSync('.tmp/electron-main', { recursive: true }); dir = mkdtempSync(resolve('.tmp/electron-main/units-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('window placement', () => {
  const rules = { width: 800, height: 600, minWidth: 400, minHeight: 300 }
  const main: Rect = { x: 0, y: 0, width: 1920, height: 1040 }
  const right: Rect = { x: 1920, y: -200, width: 1280, height: 984 }
  test('a new window is centred on the preferred display', () => {
    expect(placeWindow(rules, undefined, [right, main])).toEqual({ x: 2160, y: -8, width: 800, height: 600 })
  })
  test('a saved position is kept on any display', () => {
    const saved = { x: 2000, y: -100, width: 900, height: 700 }
    expect(placeWindow(rules, saved, [main, right])).toEqual(saved)
    expect(placeWindow(rules, { ...saved, x: 1800, y: 10 }, [main, right])).toMatchObject({ x: 1800, y: 10 })
  })
  test('a window of a removed display comes back with its size', () => {
    expect(placeWindow(rules, { x: 2000, y: -100, width: 900, height: 700 }, [main])).toEqual({ x: 510, y: 170, width: 900, height: 700 })
  })
  test.each([[{ x: 1880, y: 10 }], [{ x: 10, y: -30 }], [{ x: 10, y: 1030 }], [{ x: -790, y: 10 }]])('an unreachable caption bar is brought back: %o', at => {
    expect(placeWindow(rules, { ...at, width: 800, height: 600 }, [main])).toEqual({ x: 560, y: 220, width: 800, height: 600 })
  })
  test('the size fits the display, but never below the minimum', () => {
    expect(placeWindow(rules, { x: 0, y: 0, width: 5000, height: 100 }, [main])).toEqual({ x: 0, y: 0, width: 1920, height: 300 })
    expect(placeWindow(rules, undefined, [{ x: 0, y: 0, width: 300, height: 200 }])).toMatchObject({ width: 400, height: 300 })
  })
  test('further windows are cascaded and stay visible', () => {
    const windows: Rect[] = []
    for (let i = 0; i < 60; i++) windows.push(placeWindow(rules, { x: 100, y: 100, width: 800, height: 600 }, [main], windows))
    expect(windows[1]).toMatchObject({ x: 124, y: 124 })
    expect(new Set(windows.map(w => `${w.x},${w.y}`)).size).toBe(60)
    for (const w of windows) expect(w.x >= 0 && w.y >= 0 && w.x + 100 <= 1920 && w.y + 600 <= 1040).toBe(true)
  })
})

describe('language', () => {
  const shipped = ['de', 'en', 'fr', 'pt-BR', 'pt-PT', 'sr-Latn', 'zh-CN', 'zh-TW']
  test.each([
    [['de-AT'], 'de'], [['pt-PT'], 'pt-PT'], [['pt'], 'pt-BR'], [['zh-Hans-SG'], 'zh-CN'], [['zh-HK'], 'zh-TW'], [['zh'], 'zh-CN'], [['sr'], 'en'], [['sr-Latn-RS'], 'sr-Latn'],
    [['eu', 'fr-CA', 'de'], 'fr'], [['en-GB', 'de'], 'en'], [['not a tag', 'fr'], 'fr'], [['zh_CN'], 'zh-CN'], [[], 'en'],
  ])('%o gets %s', (wanted, expected) => { expect(chooseLocale(wanted, shipped)).toBe(expected) })
  test('catalogues of the build', () => {
    expect(availableLocales(dir)).toEqual(['en'])
    mkdirSync(join(dir, 'locales'))
    writeFileSync(join(dir, 'locales.json'), '["zh-CN","en","de"]')
    writeFileSync(join(dir, 'locales', 'de.json'), '{"Open":"Öffnen"}')
    expect(availableLocales(dir)).toEqual(['de', 'en', 'zh-CN'])
    expect(loadCatalogue(dir, 'de')).toEqual({ Open: 'Öffnen' })
    expect(loadCatalogue(dir, 'zh-CN')).toBeUndefined()
  })
})

test('what the system asks to open', () => {
  const files = ['My Server.duck', 'Provider.CyberduckProfile', 'photo.jpg'].map(n => join(dir, n))
  for (const f of files) writeFileSync(f, '')
  const none = new Set<string>()
  expect(argumentTargets(['photo.jpg', '--flag', 'missing.txt', '', files[0]!, files[1]!, 'sftp://u@h/p', 'x-uploadduck-action:oauth?code=1'], dir, none)).toEqual([
    { kind: 'upload', path: files[2] }, { kind: 'bookmark', path: files[0] }, { kind: 'profile', path: files[1] },
    { kind: 'url', url: 'sftp://u@h/p' }, { kind: 'oauth', url: 'x-uploadduck-action:oauth?code=1' },
  ])
  expect(urlTarget('com.example.app:/cb', none).kind).toBe('url')
  expect(urlTarget('com.example.app:/cb', new Set(['com.example.app'])).kind).toBe('oauth')
})

test('arguments that cannot be read do not keep the application from starting', () => {
  const none = new Set<string>()
  for (const bad of ['file:', 'file://%zz/x', ...(process.platform === 'win32' ? ['file:///x'] : ['file://host/x'])]) expect(argumentTargets([bad], dir, none), bad).toEqual([])
  expect(argumentTargets(['x'.repeat(40_000)], dir, none)).toEqual([])
  // Exists, but the system keeps it for itself.
  if (process.platform === 'win32' && existsSync('C:\\pagefile.sys')) expect(argumentTargets(['C:\\pagefile.sys'], dir, none)).toEqual([{ kind: 'upload', path: 'C:\\pagefile.sys' }])
})

test('targets for another start: files, then one address', () => {
  expect(targetArguments([{ kind: 'url', url: 'ftp://a/' }, { kind: 'upload', path: '/x' }, { kind: 'oauth', url: 'x-uploadduck-action:?code=1' }, { kind: 'url', url: 'ftp://b/' }, { kind: 'bookmark', path: '/y.duck' }])).toEqual(['/x', '/y.duck', 'ftp://b/'])
})
test.each(['sftp://u@h/a%20b', 'ftp://h/%E9%B8%AD', 'ftp://h/100%'])('%s is a clean link', url => { expect(isCleanLink(url)).toBe(true) })
test.each(['ftp://u%0d%0aDELE%20x@h/', 'ftp://h/%00', 'ftp://h/%7F', 'ftp://h/a\nb', `ftp://h/${'a'.repeat(5000)}`])('%j is not', url => { expect(isCleanLink(url)).toBe(false) })

test('pages are only served from their folder', () => {
  const pages = join(dir, 'ui')
  expect(pageFile(pages, '/index.html')).toBe(join(pages, 'index.html'))
  expect(pageFile(pages, '/a%20b/c.png')).toBe(join(pages, 'a b', 'c.png'))
  for (const bad of ['/../main.cjs', '/%2e%2e/main.cjs', '/..%5cmain.cjs', '/a/../../x', '/%', '/a%00.html', '/../ui-other/x']) {
    if (bad === '/..%5cmain.cjs' && process.platform !== 'win32') continue
    expect(pageFile(pages, bad), bad).toBeUndefined()
  }
})

test('window positions survive a restart and damaged entries are ignored', async () => {
  const file = join(dir, 'state', 'windows.json')
  const store = createWindowStateStore(file)
  store.set('browser', { x: 1, y: 2, width: 3, height: 4, maximized: true })
  await store.flush()
  expect(createWindowStateStore(file).get('browser')).toEqual({ x: 1, y: 2, width: 3, height: 4, maximized: true })
  writeFileSync(file, '{"browser":{"x":"1"},"info":null,"about":{"x":1,"y":2,"width":3,"height":4}}')
  const damaged = createWindowStateStore(file)
  expect([damaged.get('browser'), damaged.get('info'), damaged.get('about')?.width]).toEqual([undefined, undefined, 3])
  writeFileSync(file, 'nonsense')
  expect(createWindowStateStore(file).get('about')).toBeUndefined()
})

describe('macOS menu', () => {
  const host = { uuid: 'u', protocol: 'ftp', hostname: 'h', port: 21 }
  const ran: unknown[][] = []
  const build = () => macMenu({ hosts: { bookmarks: [{ ...host, nickname: 'Mirror' }, { ...host, uuid: 'w', nickname: 'Shop', labels: ['Work', 'Clients'] }], history: [host], bonjour: [] }, windows: [{ title: 'W', focused: true, focus() {} }] }, { run: (...a) => { ran.push(a) }, connect: h => { ran.push(['connect', h.uuid]) } })
  const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] => items.flatMap(i => [i, ...flat((i.submenu ?? []) as MenuItemConstructorOptions[])])
  test('contains every command except links that do not exist', () => {
    const ids = new Set(flat(build()).map(i => i.id))
    const listed = MENUS.flatMap(m => m.items).filter(id => id !== '-')
    expect(listed.filter(id => !ids.has(id)).sort()).toEqual(['bookmark.list', 'help.help', 'help.report', 'window.list'])
    for (const id of ids) if (id && id.includes('.')) expect(COMMANDS.some(c => c.id === id)).toBe(true)
  })
  test('has no doubled or dangling separators and no mnemonics', () => {
    for (const menu of build()) {
      const items = menu.submenu as MenuItemConstructorOptions[]
      expect(items[0]!.type).not.toBe('separator')
      expect(items.at(-1)!.type).not.toBe('separator')
      items.forEach((x, i) => { if (x.type === 'separator') expect(items[i + 1]!.type).not.toBe('separator') })
    }
    for (const i of flat(build())) expect(i.label ?? '').not.toContain('&')
    setCatalogue('zh-CN', { '&File': '文件(&F)' })
    expect(plain('&File')).toBe('文件')
    setCatalogue('en', {})
  })
  test('entries run commands with their value', () => {
    const items = flat(build())
    const click = (label: string) => (items.find(i => i.label === label)!.click as () => void)()
    click('Mirror')
    click('zip')
    click('Refresh')
    const work = items.find(i => i.label === 'Work')!.submenu as MenuItemConstructorOptions[]
    expect(work.map(i => i.label)).toEqual(['Shop'])
    expect(items.filter(i => i.label === 'Shop')).toHaveLength(2)
    expect(ran).toEqual([['connect', 'u'], ['file.createArchive', 'zip'], ['go.refresh']])
    expect(items.find(i => i.id === 'file.info')!.accelerator).toBe('Cmd+I')
  })
})
