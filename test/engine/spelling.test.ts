import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, SessionFeatures } from '../../src/core/contracts/index.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

/**
 * Paths that nobody has seen in a listing: typed ones, those of bookmarks, files dropped on a bookmark. The server is Windows behind
 * a protocol that claims to tell capitals apart, so that `/V/D.` is the folder with everything encrypted of the vault `/v`.
 */
let h: Harness, s: TestServer, w: Window
const fold = (path: string) => path.split('/').map(name => name.toLowerCase().replace(/[. ]+$/, '')).join('/')
function real<T extends PathRef>(ref: T): T {
  let at = ''
  for (const name of ref.path.split('/').filter(Boolean)) { const wanted = `${at}/${name}`; at = [...s.nodes.keys()].find(k => fold(k) === fold(wanted)) ?? wanted }
  return { ...ref, path: at || '/' }
}
const windows = (f: SessionFeatures): SessionFeatures => ({
  ...f, stat: async (r, o) => ({ ...await f.stat(real(r), o), path: r.path, name: r.path.split('/').at(-1)! }), read: (r, o) => f.read(real(r), o), write: (r, c, o) => f.write!(real(r), c, o), mkdir: (r, o) => f.mkdir!(real(r), o),
  async *list(d, o) { for await (const chunk of f.list(real(d), o)) yield chunk.map(i => ({ ...i, path: (d.path === '/' ? '' : d.path) + '/' + i.name })) },
  move: { ...f.move!, run: (a, b, o) => f.move!.run(real(a), real(b), o) }, delete: { ...f.delete!, run: (items, o) => f.delete!.run(items.map(real), o) },
})
const passphrase = () => ({ value: 'correct', save: false }), decline = () => null
beforeEach(async () => {
  h = await startEngine(); s = h.server(); s.adapt = windows; w = await h.connect()
  await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct' })
  for (const name of ['docs', 'd']) await w.call('files.mkdir', w.id, folder('/v'), name)
})
afterEach(() => h.dispose())
/** The window that asks, for each thing that can be known about the vault. */
const states: Record<string, () => Promise<Window>> = {
  open: async () => w, locked: async () => { await w.call('files.lockVault', w.id, folder('/v')); return w }, 'never seen': async () => { await w.call('browser.disconnect', w.id); return h.window('t', 'transfers') },
}
const paths = ['/v/x.txt', '/v/docs/x.txt', '/v/d/x.txt', '/V/x.txt', '/V/docs/x.txt', '/V/D/x.txt', '/v./d./x.txt']
const cases = Object.keys(states).flatMap(state => paths.map(path => [state, path] as const))

describe('uploads into a vault', () => {
  const upload = async (from: Window, path: string) => {
    const local = join(h.support, 'x.txt')
    await writeFile(local, 'clear text')
    const { id } = await from.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: file(path), local }] }, from.id)
    return until(() => { const t = from.of('transfer.changed').findLast(x => x.id === id)!; expect(['complete', 'failed', 'stopped']).toContain(t.state); return t.state })
  }
  const readable = () => [...s.nodes.values()].some(n => n.data.includes('clear text'))

  it.each(cases)('are encrypted or refused, never stored as they are: %s, %s', async (state, path) => {
    const from = await states[state]!()
    from.answer(passphrase, passphrase)
    const result = await upload(from, path)
    expect(readable()).toBe(false)
    // Only the vault that was locked on purpose stays closed.
    if (state !== 'locked') expect(result).toBe('complete')
  })
  it.each(cases)('store nothing without the passphrase: %s, %s', async (state, path) => {
    const from = await states[state]!(), before = s.paths().length
    from.answer(decline, decline)
    const result = await upload(from, path)
    expect(readable()).toBe(false)
    if (result !== 'complete') expect(s.paths()).toHaveLength(before)
  })
})

describe('the folder with everything encrypted', () => {
  const spellings = ['/v/D', '/V/d', '/V/D', '/v/d.', '/v./d', '/v/d ']
  it.each(Object.keys(states).filter(x => x !== 'never seen').flatMap(state => spellings.map(path => [state, path] as const)))('is not deleted, moved or renamed: %s, %s', async (state, path) => {
    const from = await states[state]!(), before = s.paths('/v/')
    s.dir('/out')
    from.answer(...Array.from({ length: 6 }, () => decline))
    for (const ref of [folder(path), await from.call('browser.resolve', from.id, path).catch(() => folder(path))]) {
      await expect(from.call('files.delete', from.id, [ref], { trash: false })).rejects.toBeDefined()
      await expect(from.call('files.move', from.id, [ref], folder('/out'))).rejects.toBeDefined()
      await expect(from.call('files.rename', from.id, ref, 'e')).rejects.toBeDefined()
    }
    expect(s.paths('/v/')).toEqual(before)
  })
})
