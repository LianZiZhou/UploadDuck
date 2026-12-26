/** Looks at all commands and texts at once: nothing that is enabled may do nothing, and every key has one meaning. */
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { COMMANDS, MENUS } from '../../../src/shared/commands.ts'
import { sampleHosts } from '../../../src/ui/dev/mock.ts'
import { parseLabel } from '../../../src/ui/kit/dom.ts'
import { tidy } from '../../../src/ui/kit/menu-model.ts'
import { isEnabled } from '../../../src/ui/windows/browser/command-state.ts'
import { fileMenu } from '../../../src/ui/windows/browser/menus.ts'
import { dir, HOME, settle, testController } from './support.ts'

type T = Awaited<ReturnType<typeof testController>>
/** Everything a command can leave behind. */
function traces(t: T) {
  const s = t.session.store.get()
  return JSON.stringify([t.calls.length, t.ui.asked.length, t.ui.errors.length, t.edits.length, t.controller.store.get(), s.view, s.showHidden, s.status, s.workdir, s.editing, [...s.selection], t.controller.bookmarks.store.get().selection.size, t.prefs.store.get()])
}
async function silent(prepare: (t: T) => Promise<void> | void): Promise<string[]> {
  const out: string[] = []
  for (const { id, dynamic } of COMMANDS) {
    // Lists of windows and bookmarks have entries of their own.
    if (dynamic === 'bookmarks' || dynamic === 'windows' || dynamic === 'columns' || dynamic === 'encodings') continue
    const t = await testController()
    await t.controller.bookmarks.start()
    await prepare(t)
    if (!isEnabled(id, t.controller.context())) continue
    // The view that is on already.
    if (id === `view.${t.session.store.get().view}`) continue
    const before = traces(t)
    await t.controller.run(id)
    await settle(5)
    if (traces(t) === before) out.push(id)
  }
  return out
}

describe('commands that are enabled', () => {
  it('do something without a connection', async () => { expect(await silent(() => {})).toEqual([]) }, 60_000)
  it('do something with a selected bookmark', async () => {
    expect(await silent(t => { t.controller.setPane('bookmarks'); t.controller.bookmarks.select(new Set([sampleHosts[0]!.uuid])) })).toEqual([])
  }, 60_000)
  it('do something with a selected file', async () => {
    expect(await silent(async t => { await t.controller.connect(sampleHosts[0]!); await t.session.navigate(dir(`${HOME}/css`)); await t.session.navigate(dir(HOME)); t.select('robots.txt') })).toEqual([])
  }, 120_000)
  it('do something with a selected folder', async () => {
    expect(await silent(async t => { await t.controller.connect(sampleHosts[0]!); t.select('css') })).toEqual([])
  }, 120_000)
})

describe('mnemonics', () => {
  const label = (id: string) => COMMANDS.find(c => c.id === id)!.label
  const clashes = (labels: string[]) => { const seen = new Map<string, string>(); return labels.flatMap(l => { const { key } = parseLabel(l); if (!key) return []; const other = seen.get(key); seen.set(key, l); return other ? [`${other} / ${l}`] : [] }) }
  // The File menu has more entries than the alphabet has letters. There a repeated letter moves on to the next entry, see the kit.
  const SMALL = MENUS.filter(m => m.id !== 'file')
  it('are unique in every menu', () => {
    for (const m of SMALL) expect(clashes(m.items.filter(i => i !== '-').map(label)), m.id).toEqual([])
    expect(clashes(MENUS.map(m => m.label))).toEqual([])
  })
  it('exist for every entry of the menus', () => {
    const without = MENUS.flatMap(m => m.items).filter(i => i !== '-' && !['bookmark.list', 'window.list'].includes(i) && !parseLabel(label(i)).key)
    expect(without).toEqual([])
  })
  for (const name of readdirSync('src/locales').filter(f => f.endsWith('.json'))) {
    it(`are unique in the menus of ${name}`, () => {
      const texts = JSON.parse(readFileSync(`src/locales/${name}`, 'utf8')) as Record<string, string>
      const all = SMALL.flatMap(m => clashes(m.items.filter(i => i !== '-').map(i => texts[label(i)] ?? label(i))))
      expect([...all, ...clashes(MENUS.map(m => texts[m.label] ?? m.label))]).toEqual([])
    })
  }
})

describe('context menu', () => {
  it('has no entry that the menu bar lacks, and starts and ends without a line', async () => {
    const t = await testController()
    await t.controller.connect(sampleHosts[0]!)
    const bar = new Set(MENUS.flatMap(m => m.items))
    for (const pick of [[], ['robots.txt'], ['css'], ['css', 'robots.txt']]) {
      t.select(...pick)
      const items = tidy(fileMenu({ controller: t.controller, windows: () => [] }))
      expect(items.filter(i => !i.separator && !bar.has(i.id!)).map(i => i.id)).toEqual([])
      expect([items[0]!.separator, items.at(-1)!.separator]).toEqual([undefined, undefined])
      expect(items.some((x, i) => x.separator && items[i + 1]?.separator)).toBe(false)
    }
  })
})
