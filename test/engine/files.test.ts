import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, SessionFeatures } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { file, folder, startEngine } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

let h: Harness, s: TestServer, w: Window
beforeEach(async () => { h = await startEngine(); s = h.server() })
afterEach(() => h.dispose())
const yes = () => ({ ok: true }), no = () => ({ ok: false })
const reloads = () => w.of('browser.reload').map(({ directories, select }) => ({ directories, ...(select && { select }) }))

/** How protocols differ in what they can do on the server. */
const variants: Record<string, (f: SessionFeatures) => SessionFeatures> = {
  'everything on the server': f => f,
  'folders not recursive': f => ({ ...f, move: { ...f.move!, recursive: false }, copy: { ...f.copy!, recursive: false }, delete: strict(f) }),
  'no move': f => { const { move: _, ...rest } = f; return { ...rest, delete: strict(f) } },
  'neither move nor copy': f => { const { move: _, copy: _c, ...rest } = f; return { ...rest, delete: strict(f) } },
}
/** Refuses folders that are not empty, like FTP and SFTP servers do. */
function strict(f: SessionFeatures): SessionFeatures['delete'] {
  return { recursive: false, run: async (items, o) => {
    for (const i of items) {
      if (i.type === 'directory' && s.paths(i.path + '/').length) throw new BackendError('conflict', `${i.path} is not empty`)
      await f.delete!.run([i], o)
    }
  } }
}

describe.each(Object.entries(variants))('%s', (_name, adapt) => {
  describe.each([['parallel', true], ['one at a time', false]])('%s', (_, concurrent) => {
    beforeEach(async () => {
      s.adapt = adapt
      s.concurrent = concurrent
      s.put('/a/one.txt', 'one', { mode: 0o600, metadata: { k: 'v' } }); s.put('/a/deep/er/two.txt', 'two'); s.dir('/a/empty'); s.dir('/b')
      w = await h.connect()
      if (!concurrent) {
        // One connection must never be asked for two things at once.
        let busy = false
        s.before = async op => { if (op === 'connect') return; if (busy) throw new Error('overlapping'); busy = true; await Promise.resolve(); busy = false }
      }
    })

    it('moves a folder', async () => {
      const [item] = await w.call('files.move', w.id, [folder('/a')], folder('/b'))
      expect(item).toMatchObject({ path: '/b/a', type: 'directory' })
      expect(s.paths()).toEqual(['/b', '/b/a', '/b/a/deep', '/b/a/deep/er', '/b/a/deep/er/two.txt', '/b/a/empty', '/b/a/one.txt'])
      expect(s.text('/b/a/deep/er/two.txt')).toBe('two')
      expect(s.nodes.get('/b/a/one.txt')!.attributes).toMatchObject({ mode: 0o600, modified: Date.UTC(2024, 0, 2, 3, 4, 5), metadata: { k: 'v' } })
      expect(reloads()).toEqual([{ directories: ['/', '/b'], select: ['/b/a'] }])
    })
    it('copies a folder', async () => {
      await w.call('files.copy', w.id, [folder('/a')], folder('/b'))
      expect(s.paths('/b/')).toEqual(['/b/a', '/b/a/deep', '/b/a/deep/er', '/b/a/deep/er/two.txt', '/b/a/empty', '/b/a/one.txt'])
      expect(s.paths('/a')).toHaveLength(6)
    })
    it('renames, duplicates and deletes', async () => {
      expect((await w.call('files.rename', w.id, file('/a/one.txt'), 'uno.txt')).path).toBe('/a/uno.txt')
      expect((await w.call('files.duplicate', w.id, file('/a/uno.txt'), 'due.txt')).attributes.size).toBe(3)
      expect([s.text('/a/uno.txt'), s.text('/a/due.txt'), s.text('/a/one.txt')]).toEqual(['one', 'one', undefined])
      await w.call('files.delete', w.id, [folder('/a'), file('/a/uno.txt')])
      expect(s.paths()).toEqual(['/b'])
    })
    it('reports the size of folders', async () => {
      expect(await w.call('files.size', w.id, [folder('/a')])).toEqual({ size: 6, files: 2 })
      expect(await w.call('files.size', w.id, [folder('/a/deep'), file('/a/one.txt')])).toEqual({ size: 6, files: 2 })
    })
  })
})

describe('existing targets', () => {
  beforeEach(async () => { s.put('/a/x.txt', 'new'); s.put('/a/y.txt', 'new'); s.put('/b/x.txt', 'old'); w = await h.connect() })
  it('are replaced after a question', async () => {
    w.answer(yes)
    await w.call('files.move', w.id, [file('/a/x.txt'), file('/a/y.txt')], folder('/b'))
    expect(w.prompts).toMatchObject([{ kind: 'confirm', browserId: w.id, message: expect.stringContaining('x.txt') }])
    expect([s.text('/b/x.txt'), s.text('/b/y.txt'), s.paths('/a/')]).toEqual(['new', 'new', []])
  })
  it('stay when the user declines', async () => {
    w.answer(no)
    await expect(w.call('files.copy', w.id, [file('/a/x.txt'), file('/a/y.txt')], folder('/b'))).rejects.toMatchObject({ code: 'canceled' })
    expect([s.text('/b/x.txt'), s.text('/b/y.txt')]).toEqual(['old', undefined])
  })
  it('are asked about when renaming', async () => {
    w.answer(no)
    await expect(w.call('files.rename', w.id, file('/a/x.txt'), 'y.txt')).rejects.toMatchObject({ code: 'canceled' })
    expect(await w.call('files.rename', w.id, file('/a/x.txt'), 'x.txt')).toMatchObject({ path: '/a/x.txt' })
  })
  it('do not matter when only the case changes on servers that ignore it', async () => {
    s.descriptor = { ...s.descriptor, caseSensitive: false }
    s.adapt = f => ({ ...f, stat: (p, o) => f.stat({ ...p, path: s.paths().find(x => x.toLowerCase() === p.path.toLowerCase()) ?? p.path }, o) })
    w = await h.connect()
    await w.call('files.rename', w.id, file('/a/x.txt'), 'X.txt')
    expect(w.prompts).toEqual([])
    expect(s.text('/a/X.txt')).toBe('new')
  })
})

it('gives copies in the same folder another name', async () => {
  s.put('/a/x.txt', 'x'); w = await h.connect()
  const [copy] = await w.call('files.copy', w.id, [file('/a/x.txt')], folder('/a'))
  expect(copy!.name).toMatch(/^x \(\d{4}-\d\d-\d\d \d\d-\d\d-\d\d\)\.txt$/)
  expect(s.text(copy!.path)).toBe('x')
})

it('sends large files in parts when it has to stream them', async () => {
  s.put('/a.bin', 'abcdefghij')
  const parts: string[] = []
  let aborted = 0
  s.adapt = ({ copy: _, move: _m, ...f }) => ({ ...f, multipart: {
    threshold: 10, minPartSize: 1, maxParts: 10, parallel: true, partSize: () => 4, create: async target => ({ id: 'u', file: target }),
    uploadPart: async (_u, number, source, o) => { const data = (await source.toArray()).join(''); parts.push(`${number} ${o.offset} ${data}`); return { number, size: o.size } },
    complete: async (u, p) => { if (p.length !== 3) throw new Error('parts'); s.put(u.file.path, parts.map(x => x.split(' ')[2]).join('')); return { ref: u.file, attributes: {} } }, abort: async () => { aborted++ },
  } })
  w = await h.connect()
  await w.call('files.duplicate', w.id, file('/a.bin'), 'b.bin')
  expect(parts).toEqual(['1 0 abcd', '2 4 efgh', '3 8 ij'])
  expect([s.text('/b.bin'), aborted]).toEqual(['abcdefghij', 0])
})

describe('creating', () => {
  beforeEach(async () => { s.put('/d/a.txt', 'x'); w = await h.connect() })
  it('makes folders, files and links', async () => {
    expect(await w.call('files.mkdir', w.id, folder('/d'), 'new folder')).toMatchObject({ path: '/d/new folder', type: 'directory' })
    expect(await w.call('files.touch', w.id, folder('/d'), 'empty.txt')).toMatchObject({ path: '/d/empty.txt', attributes: { size: 0 } })
    expect(await w.call('files.symlink', w.id, file('/d/a.txt'), 'link')).toMatchObject({ path: '/d/link', type: 'symlink', linkTarget: 'a.txt' })
    expect(reloads()).toEqual(['/d/new folder', '/d/empty.txt', '/d/link'].map(p => ({ directories: ['/d'], select: [p] })))
  })
  it('never empties an existing file', async () => {
    await expect(w.call('files.touch', w.id, folder('/d'), 'a.txt')).rejects.toMatchObject({ code: 'conflict' })
    expect(s.text('/d/a.txt')).toBe('x')
  })
  it.each(['', '.', '..', 'a/b'])('refuses the name "%s"', async name => {
    await expect(w.call('files.mkdir', w.id, folder('/d'), name)).rejects.toMatchObject({ code: 'invalid-filename' })
  })
  it('creates volumes at the root of object stores', async () => {
    const made: [PathRef, string | undefined][] = []
    s.descriptor = { ...s.descriptor, volumesAtRoot: true }
    s.adapt = f => ({ ...f, mkdir: async (d, o) => { made.push([d, o?.region]); return f.mkdir!(d, o) }, location: { options: () => [{ id: 'eu', label: 'Europe' }], defaultRegion: 'eu', get: async () => 'eu' } })
    w = await h.connect()
    expect((await w.call('browser.state', w.id))!.capabilities).toMatchObject({ location: true, regions: [{ id: 'eu', label: 'Europe' }], defaultRegion: 'eu' })
    await w.call('files.mkdir', w.id, folder('/'), 'bucket', { region: 'eu' })
    expect(made).toEqual([[{ path: '/bucket', type: 'volume' }, 'eu']])
  })
})

it('does not move a folder into itself', async () => {
  s.put('/a/b/c.txt'); w = await h.connect()
  await expect(w.call('files.move', w.id, [folder('/a')], folder('/a/b'))).rejects.toMatchObject({ code: 'invalid-argument' })
  expect(await w.call('files.move', w.id, [file('/a/b/c.txt')], folder('/a/b'))).toEqual([])
  expect(s.text('/a/b/c.txt')).toBe('')
})

it('reports progress without flooding the windows', async () => {
  for (let i = 0; i < 2000; i++) s.put(`/a/${i}.txt`)
  s.adapt = f => ({ ...f, delete: strict(f) })
  w = await h.connect()
  const before = w.of('activity.changed').length
  s.before = async (op, path) => { if (op === 'delete' && path.endsWith('00.txt')) await new Promise(r => setTimeout(r, 15)) }
  await w.call('files.delete', w.id, [folder('/a')])
  const updates = w.of('activity.changed').slice(before)
  expect(updates.some(a => a.status?.startsWith('Deleting '))).toBe(true)
  expect(updates.length).toBeLessThan(60)
})

it('stops deleting when the user cancels', async () => {
  for (let i = 0; i < 50; i++) s.put(`/a/${i}/x.txt`)
  s.adapt = f => ({ ...f, delete: strict(f) })
  w = await h.connect()
  s.before = async op => { if (op === 'list') await new Promise(r => setTimeout(r, 5)) }
  const deleting = expect(w.call('files.delete', w.id, [folder('/a')])).rejects.toMatchObject({ code: 'canceled' })
  await new Promise(r => setTimeout(r, 60))
  await w.call('browser.stop', w.id)
  await deleting
  expect(s.nodes.has('/a')).toBe(true)
})

describe('versions and trash', () => {
  const deleted: { items: PathRef[]; trash: boolean }[] = []
  beforeEach(async () => {
    deleted.length = 0
    s.put('/b/a.txt', 'x')
    s.adapt = f => ({
      ...f, delete: { recursive: true, run: async items => { deleted.push({ items, trash: false }) }, trash: async items => { deleted.push({ items, trash: true }) } },
      list: async function* (d, o) { for await (const c of f.list(d, o)) yield o?.versions ? c.flatMap(i => [{ ...i, versionId: 'v2' }, { ...i, versionId: 'v1', attributes: { ...i.attributes, previousVersion: true } }]) : c },
    })
    w = await h.connect()
    await w.call('browser.list', w.id, folder('/b'), { versions: true })
  })
  it('uses the trash unless told otherwise', async () => {
    await w.call('files.delete', w.id, [file('/b/a.txt')])
    await w.call('files.delete', w.id, [file('/b/a.txt')], { trash: false })
    await h.preferences.set('browser.delete.trash', 'false')
    await w.call('files.delete', w.id, [file('/b/a.txt')])
    expect(deleted.map(d => d.trash)).toEqual([true, false, false])
  })
  it('destroys old versions, but only hides the current one', async () => {
    await w.call('files.delete', w.id, [file('/b/a.txt', { versionId: 'v2' }), file('/b/a.txt', { versionId: 'v1' })], { trash: false })
    expect(deleted[0]!.items).toEqual([{ path: '/b/a.txt', type: 'file' }, { path: '/b/a.txt', type: 'file', versionId: 'v1' }])
  })
})

describe('links and copies', () => {
  it('completes the URLs of the protocol', async () => {
    s.put('/home/www/a b.txt'); s.put('/etc/x')
    s.descriptor = { ...s.descriptor, webUrlConfigurable: true }
    w = await h.connect({ defaultPath: '/home/www', webUrl: 'https://www.example.net/site/' })
    const item = await w.call('browser.resolve', w.id, 'a b.txt')
    expect(await w.call('files.urls', w.id, item)).toEqual([
      { kind: 'provider', url: 'memory://alice@one/home/www/a%20b.txt', label: 'MEMORY URL' },
      { kind: 'web', url: 'https://www.example.net/site/a%20b.txt', label: 'HTTPS URL' },
    ])
    expect((await w.call('files.urls', w.id, await w.call('browser.resolve', w.id, '/etc/x'))).map(u => u.kind)).toEqual(['provider'])
  })
  it('derives the web URL from the server name', async () => {
    s.put('/a.txt'); s.descriptor = { ...s.descriptor, webUrlConfigurable: true }
    w = await h.connect()
    expect((await w.call('files.urls', w.id, await w.call('browser.resolve', w.id, '/a.txt')))[1]!.url).toBe('http://one/a.txt')
  })
  it('keeps the entries of the protocol', async () => {
    s.put('/a.txt')
    const own = [{ kind: 'provider' as const, url: 'https://x/a', label: 'HTTPS URL' }, { kind: 'signed' as const, url: 'https://x/a?s', label: 'Signed' }]
    s.adapt = f => ({ ...f, urls: async () => own })
    w = await h.connect()
    expect(await w.call('files.urls', w.id, await w.call('browser.resolve', w.id, '/a.txt'))).toEqual(own)
  })
  it('shares files where the server can', async () => {
    s.put('/a.txt')
    s.adapt = f => ({ ...f, share: { password: true, recipients: async () => [{ id: 'bob', label: 'Bob' }], download: { supported: i => i.type === 'file', create: async (i, o) => ({ kind: 'share', url: `https://s${i.path}?${o?.password}&${o?.recipient}`, label: 'Link' }) } } })
    w = await h.connect()
    expect((await w.call('browser.state', w.id))!.capabilities).toMatchObject({ shareDownload: true, shareUpload: false, sharePassword: true })
    expect(await w.call('files.shareRecipients', w.id, file('/a.txt'))).toEqual([{ id: 'bob', label: 'Bob' }])
    expect((await w.call('files.share', w.id, file('/a.txt'), { direction: 'download', password: 'p', recipient: 'bob' })).url).toBe('https://s/a.txt?p&bob')
    await expect(w.call('files.share', w.id, file('/a.txt'), { direction: 'upload' })).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('downloads previews of files, versions and folders, and removes them at the end', async () => {
    s.put('/d/a.txt', 'content'); s.put('/d/sub/b.txt', 'b')
    w = await h.connect()
    const local = await w.call('files.preview', w.id, file('/d/a.txt'))
    expect([basename(local), await readFile(local, 'utf8')]).toEqual(['a.txt', 'content'])
    expect(await w.call('files.preview', w.id, file('/d/a.txt'))).toBe(local)
    s.put('/d/a.txt', 'changed content')
    expect(await readFile(await w.call('files.preview', w.id, file('/d/a.txt')), 'utf8')).toBe('changed content')
    expect(await readFile(`${await w.call('files.preview', w.id, folder('/d'))}/sub/b.txt`, 'utf8')).toBe('b')
    await h.stop()
    await expect(readFile(local)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('archives and restoring', () => {
  it('names archives without replacing one', async () => {
    s.put('/d/a.txt'); s.put('/d/b.txt'); s.put('/d/a.txt.tar.gz')
    const calls: unknown[] = []
    s.adapt = f => ({ ...f, archive: { formats: ['tar.gz'], canExpand: a => a.path.endsWith('.gz'), create: async (items, target) => { calls.push([items.length, target.path]) }, expand: async a => { calls.push(a.path) } } })
    w = await h.connect()
    await w.call('files.archive', w.id, [file('/d/a.txt')], 'tar.gz')
    await w.call('files.archive', w.id, [file('/d/a.txt'), file('/d/b.txt')], 'tar.gz')
    await w.call('files.expand', w.id, [file('/d/a.txt.tar.gz')])
    expect(calls).toEqual([[1, '/d/a.txt 2.tar.gz'], [2, '/d/Archive.tar.gz'], '/d/a.txt.tar.gz'])
    await expect(w.call('files.expand', w.id, [file('/d/a.txt')])).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('restores the archived files of a folder', async () => {
    s.put('/b/x', '', { storageClass: 'GLACIER' }); s.put('/b/y'); s.put('/b/d/z', '', { storageClass: 'GLACIER' })
    const restored: string[] = []
    s.adapt = f => ({ ...f, restore: { supported: i => i.attributes.storageClass === 'GLACIER', restore: async (i, days) => { restored.push(`${i.path} ${days}`) } } })
    w = await h.connect()
    await w.call('files.restore', w.id, [folder('/b')], 3)
    expect(restored.sort()).toEqual(['/b/d/z 3', '/b/x 3'])
  })
})

it('tells every window at the same server about changes', async () => {
  s.put('/d/a.txt')
  w = await h.connect()
  const same = await h.connect(), other = await h.connect({ username: 'bob' })
  expect(await same.call('browser.list', same.id, folder('/d'))).toHaveLength(1)
  await w.call('files.delete', w.id, [file('/d/a.txt')])
  expect(same.of('browser.reload')).toEqual([{ browser: same.id, directories: ['/d'] }])
  expect(await same.call('browser.list', same.id, folder('/d'))).toEqual([])
  expect(other.of('browser.reload')).toEqual([])
  expect(w.of('browser.reload')).toHaveLength(1)
})
