import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import type { MockFile } from './server.ts'
import { fixture, list, names, text } from './support.ts'

/** Two folders with the same path, and a window in each of them. */
const f = fixture()
let first: MockFile, second: MockFile
let one: Session, two: Session
const A = '/My Drive/A'
const folder = (id: string, path = A): PathRef => ({ path, type: 'directory', fileId: id })
const at = (parent: string, name: string, type: PathRef['type'] = 'file'): PathRef => ({ path: `${A}/${name}`, type, parentId: parent })
const put = (s: Session, ref: PathRef, data: string) => s.features.write!(ref, bufferStream(data), { size: data.length })
const inside = (parent: MockFile) => [...f.server.files.values()].filter(x => x.parent === parent.id && !x.trashed).map(x => x.revisions.length ? `${x.name}: ${f.server.text(x)}` : x.name).sort()

beforeEach(async () => {
  first = f.server.folder('A'); second = f.server.folder('A')
  one = f.s; two = await f.open()
  await list(one, folder(first.id))
  await list(two, folder(second.id))
})

describe('folders with the same name', () => {
  it('receive the uploads and new folders of their own window', async () => {
    const results = await Promise.all([put(one, at(first.id, 'x.txt'), 'one'), put(two, at(second.id, 'x.txt'), 'two')])
    expect(results.map(r => r.ref.parentId)).toEqual([first.id, second.id])
    const made = [await one.features.mkdir!(at(first.id, 'new', 'directory')), await two.features.mkdir!(at(second.id, 'new', 'directory'))]
    expect(made.map(m => m.parentId)).toEqual([first.id, second.id])
    expect([inside(first), inside(second)]).toEqual([['new', 'x.txt: one'], ['new', 'x.txt: two']])
    await expect(one.features.mkdir!(at(first.id, 'new', 'directory'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('keep their file when the one in the other folder is overwritten', async () => {
    f.server.file('x.txt', 'one', first.id)
    const other = f.server.file('x.txt', 'two', second.id)
    await put(one, at(first.id, 'x.txt'), 'changed')
    expect([inside(first), inside(second)]).toEqual([['x.txt: changed'], ['x.txt: two']])
    expect(other.revisions).toHaveLength(1)
    // Only the other folder has this one, so it is new here.
    f.server.file('y.txt', 'two', second.id)
    await put(one, at(first.id, 'y.txt'), 'new')
    expect([inside(first), inside(second)]).toEqual([['x.txt: changed', 'y.txt: new'], ['x.txt: two', 'y.txt: two']])
    const data = randomBytes(300_000)
    const mp = one.features.multipart!
    const upload = JSON.parse(JSON.stringify(await mp.create(at(first.id, 'large.bin'), { size: data.length })))
    await mp.uploadPart(upload, 1, bufferStream(data), { offset: 0, size: data.length })
    expect((await two.features.multipart!.complete(upload, [])).ref.parentId).toBe(first.id)
    expect(f.server.child('large.bin', first.id)).toBeDefined()
  })
  it('are told apart when items are read, deleted, moved and copied by name', async () => {
    for (const [parent, content] of [[first, 'one'], [second, 'two']] as const) for (const name of ['x.txt', 'y.txt']) f.server.file(name, content, parent.id)
    expect([await text(two, at(first.id, 'x.txt')), await text(one, at(second.id, 'x.txt'))]).toEqual(['one', 'two'])
    await two.features.delete!.run([at(first.id, 'x.txt')])
    expect([inside(first), inside(second)]).toEqual([['y.txt: one'], ['x.txt: two', 'y.txt: two']])
    // Both have the same path before and after.
    await one.features.move!.run(at(second.id, 'x.txt'), at(first.id, 'x.txt'))
    expect([inside(first), inside(second)]).toEqual([['x.txt: two', 'y.txt: one'], ['y.txt: two']])
    await expect(one.features.move!.run(at(second.id, 'y.txt'), at(first.id, 'y.txt'))).rejects.toMatchObject({ code: 'conflict' })
    await one.features.copy!.run(at(second.id, 'y.txt'), at(first.id, 'y.txt'), { overwrite: true })
    expect([inside(first), inside(second)]).toEqual([['x.txt: two', 'y.txt: two'], ['y.txt: two']])
    await two.features.copy!.run(at(first.id, 'x.txt'), at(second.id, 'z.txt'))
    expect(inside(second)).toEqual(['y.txt: two', 'z.txt: two'])
  })
  it('can contain folders with the same path again', async () => {
    const subs = [f.server.folder('sub', first.id), f.server.folder('sub', second.id)]
    f.server.file('1.txt', '', subs[0]!.id); f.server.file('2.txt', '', subs[1]!.id)
    await list(two, folder(subs[1]!.id, A + '/sub'))
    expect(names(await list(one, at(first.id, 'sub', 'directory')))).toEqual(['1.txt'])
    expect((await one.features.stat(at(second.id, 'sub', 'directory'))).fileId).toBe(subs[1]!.id)
  })
  it('do not get a file twice while lists do not contain it yet', async () => {
    for (const parent of [first, second]) f.server.unlisted.add((await put(one, at(parent.id, 'x.txt'), 'old')).ref.fileId!)
    for (const parent of [first, second]) await put(two, at(parent.id, 'x.txt'), 'new')
    expect([inside(first), inside(second)]).toEqual([['x.txt: new'], ['x.txt: new']])
  })
  it('do not take over from each other when one is gone', async () => {
    f.server.files.delete(first.id)
    await expect(put(one, at(first.id, 'x.txt'), 'x')).rejects.toMatchObject({ code: 'not-found', path: A + '/x.txt' })
    await expect(one.features.mkdir!(at(first.id, 'new', 'directory'))).rejects.toMatchObject({ code: 'not-found' })
    expect(inside(second)).toEqual([])
  })
  it('do not collect files in the trash', async () => {
    first.trashed = true
    for (const name of ['1.txt', '2.txt', '3.txt']) await expect(put(one, at(first.id, name), 'x')).rejects.toMatchObject({ code: 'not-found', message: 'The folder is in the trash' })
    // Only the first upload could not know it.
    expect([...f.server.files.values()].filter(x => x.parent === first.id).length).toBeLessThanOrEqual(1)
    first.trashed = false
    await put(one, at(first.id, '4.txt'), 'x')
    expect(f.server.child('4.txt', first.id)).toBeDefined()
  })
  it('are looked up again after the one with the id was replaced', async () => {
    const old = f.server.folder('sub', first.id)
    f.server.folder('sub', second.id)
    const sub = at(first.id, 'sub', 'directory')
    expect(await list(one, sub)).toEqual([])
    f.server.files.delete(old.id)
    f.server.file('new.txt', '', f.server.folder('sub', first.id).id)
    expect(names(await list(one, sub))).toEqual(['new.txt'])
  })
  it('may also be shared drives', async () => {
    const drives = [f.server.drive('Team'), f.server.drive('Team')]
    for (const id of drives) await put(one, { path: '/Shared Drives/Team/x.txt', type: 'file', parentId: id }, id)
    expect(drives.map(id => f.server.text(f.server.child('x.txt', id)))).toEqual(drives)
  })
})

it('goes to the folder opened last without the id', async () => {
  await put(one, { path: A + '/x.txt', type: 'file' }, 'x')
  expect([inside(first), inside(second)]).toEqual([[], ['x.txt: x']])
  // Work in the other folder does not change that.
  await put(one, at(first.id, 'y.txt'), 'y')
  await put(one, { path: A + '/z.txt', type: 'file' }, 'z')
  expect([inside(first), inside(second)]).toEqual([['y.txt: y'], ['x.txt: x', 'z.txt: z']])
})

it('ignores the folder in a reference that was derived from the source', async () => {
  const other = f.server.folder('B')
  f.server.file('x.txt', 'one', first.id)
  const [item] = await list(one, folder(first.id))
  await one.features.copy!.run(item!, { ...item!, path: '/My Drive/B/x.txt' })
  const { fileId: _, ...derived } = item!
  await one.features.move!.run(item!, { ...derived, path: '/My Drive/B/y.txt' })
  expect([inside(first), inside(other)]).toEqual([[], ['x.txt: one', 'y.txt: one']])
})

it('tells the folder of every item', async () => {
  for (const content of ['old', 'new']) await put(one, at(first.id, 'x.txt'), content)
  const sub = f.server.folder('sub', first.id)
  f.server.file('in.txt', '', sub.id)
  const link = f.server.shortcut('link', sub.id, first.id)
  const items = await list(one, folder(first.id), { versions: true })
  expect(items.map(i => [i.name, i.parentId])).toEqual(expect.arrayContaining([['x.txt', first.id], ['sub', first.id], ['link', first.id]]))
  expect(items.every(i => i.parentId === first.id)).toBe(true)
  expect(items.some(i => i.attributes.previousVersion)).toBe(true)
  expect((await one.features.stat({ path: A + '/x.txt', type: 'file', fileId: items.find(i => i.name === 'x.txt')!.fileId! })).parentId).toBe(first.id)
  // Behind a shortcut the items are in the folder it leads to. The id of the shortcut stands for the same folder.
  expect((await list(one, { path: A + '/link', type: 'directory', fileId: link.id })).map(i => i.parentId)).toEqual([sub.id])
  await put(one, { path: A + '/link/new.txt', type: 'file', parentId: link.id }, 'x')
  expect(f.server.child('new.txt', sub.id)).toBeDefined()
  const found: RemoteItem[] = []
  for await (const page of one.features.search!({ path: '/My Drive', type: 'directory' }, 'in.txt')) found.push(...page)
  expect(found.map(i => i.parentId)).toEqual([sub.id])
})

it('reaches items in the trash that need a resource key', async () => {
  const file = f.server.file('x.txt', 'old')
  file.trashed = true
  file.resourceKey = 'key'
  const [item] = await list(one, '/Trash')
  expect(item!.parentId).toBeUndefined()
  expect(await text(one, item!)).toBe('old')
  // Restoring to the folder of the same name that is meant.
  await one.features.move!.run(item!, at(first.id, 'x.txt'))
  expect([inside(first), inside(second)]).toEqual([['x.txt: old'], []])
})
