import { describe, expect, it } from 'vitest'
import { descriptors } from '../../../src/protocols/googledrive/descriptor.ts'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { FOLDER } from './server.ts'
import { find, fixture, list, names, text } from './support.ts'

const f = fixture()
const dir = (path: string) => ({ path, type: 'directory' as const })
const file = (path: string) => ({ path, type: 'file' as const })

it('describes the protocol', () => {
  expect(descriptors).toHaveLength(1)
  expect(descriptors[0]).toMatchObject({
    id: 'googledrive', schemes: ['googledrive'], defaultHostname: 'www.googleapis.com', defaultPort: 443, secure: true,
    hostnameConfigurable: false, portConfigurable: false, passwordConfigurable: false,
    oauth: { scopes: ['https://www.googleapis.com/auth/drive'], pkce: true },
  })
})

describe('top-level folders', () => {
  it('shows the trash only together with hidden files', async () => {
    expect((await list(f.s, '/')).map(i => [i.path, i.type])).toEqual([['/My Drive', 'volume'], ['/Shared with me', 'volume'], ['/Shared Drives', 'volume']])
    expect((await list(f.s, '/', { versions: true })).map(i => i.name)).toContain('Trash')
    for (const path of ['/', '/My Drive', '/Shared with me', '/Shared Drives', '/Trash']) expect((await f.s.features.stat(dir(path))).path).toBe(path)
  })
  it('refuses unknown folders and changes', async () => {
    const { features } = f.s
    await expect(features.stat(dir('/Elsewhere'))).rejects.toMatchObject({ code: 'not-found', path: '/Elsewhere' })
    await expect(list(f.s, '/Elsewhere')).rejects.toMatchObject({ code: 'not-found' })
    await expect(features.mkdir!(dir('/New'))).rejects.toMatchObject({ code: 'access-denied' })
    for (const path of ['/a.txt', '/Shared with me/a.txt', '/Shared Drives/a.txt', '/Trash/a.txt']) {
      await expect(features.write!(file(path), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'access-denied', path })
    }
    await expect(features.delete!.run([dir('/My Drive')])).rejects.toMatchObject({ code: 'access-denied' })
    expect(features.move!.supported(dir('/My Drive'), dir('/Other'))).toBe(false)
    expect(features.copy!.supported(dir('/My Drive'), dir('/My Drive/x'))).toBe(false)
  })
})

it('lists attributes with a field mask and all pages', async () => {
  const { server, s } = f
  server.maxPage = 2
  for (let i = 0; i < 5; i++) server.file(`${i}.txt`, 'x'.repeat(i))
  server.folder('sub')
  f.since()
  const items = await list(s, '/My Drive')
  expect(names(items)).toEqual(['0.txt', '1.txt', '2.txt', '3.txt', '4.txt', 'sub'])
  const requests = f.since()
  expect(requests).toHaveLength(3)
  expect(requests[0]!.query.fields).toMatch(/^nextPageToken,files\(id,name,/)
  expect(items.find(i => i.name === '3.txt')).toMatchObject({
    type: 'file', path: '/My Drive/3.txt', fileId: server.child('3.txt')!.id,
    attributes: { size: 3, contentType: 'text/plain', owner: 'me@example.com', writable: true, readable: true, checksum: { algorithm: 'md5', hash: 'f561aaf6ef0bf14d4208bb46a4ccb3ad' } },
  })
  expect(items.find(i => i.name === '3.txt')!.attributes.modified).toBe(Date.parse(server.child('3.txt')!.modifiedTime))
  expect(items.find(i => i.name === 'sub')!.attributes.size).toBeUndefined()
})

describe('paths', () => {
  it('finds nested items and remembers folders', async () => {
    const { server, s } = f
    const a = server.folder('a'), b = server.folder('b', a.id)
    server.file('x.txt', 'deep', b.id)
    expect(await text(s, file('/My Drive/a/b/x.txt'))).toBe('deep')
    f.since()
    await s.features.write!(file('/My Drive/a/b/y.txt'), bufferStream('new'), { size: 3 })
    // One request to look for an existing file and one for the upload. Ids are reserved in advance.
    expect(f.since().map(r => r.name)).toEqual(['files.list', 'files.generateIds', 'files.create'])
    await s.features.write!(file('/My Drive/a/b/z.txt'), bufferStream('new'), { size: 3 })
    expect(f.since().map(r => r.name)).toEqual(['files.list', 'files.create'])
  })
  it('distinguishes equal names by id', async () => {
    const { server, s } = f
    const first = server.file('same.txt', 'first'), second = server.file('same.txt', 'second')
    const items = await find(s, '/My Drive/same.txt')
    expect(items.map(i => i.fileId).sort()).toEqual([first.id, second.id].sort())
    for (const [i, content] of [[first, 'first'], [second, 'second']] as const) expect(await text(s, items.find(x => x.fileId === i.id)!)).toBe(content)
    // Without an id the newest file counts.
    expect((await s.features.stat(file('/My Drive/same.txt'))).fileId).toBe(second.id)
    await s.features.write!(items.find(x => x.fileId === first.id)!, bufferStream('changed'), { size: 7, exists: true })
    expect([server.text(first), server.text(second)]).toEqual(['changed', 'second'])
  })
  it('uploads to the folder opened last when several have the same name', async () => {
    const { server, s } = f
    const folders = [server.folder('dup'), server.folder('dup')]
    const other = await f.open()
    const items = await find(s, '/My Drive/dup')
    for (const [i, folder] of folders.entries()) {
      await list(s, items.find(x => x.fileId === folder.id)!)
      await other.features.write!(file(`/My Drive/dup/${i}.txt`), bufferStream('x'), { size: 1 })
      expect(server.child(`${i}.txt`, folder.id)).toBeDefined()
    }
  })
  it('keeps names with slashes, dots, quotes and backslashes', async () => {
    const { server, s } = f
    const stored = ['a/b.txt', '..', "it's", 'back\\slash', 'e\u0301.txt']
    for (const name of stored) server.file(name, name)
    const items = await list(s, '/My Drive')
    for (const item of items) {
      expect(item.path.split('/')).toHaveLength(3)
      const found = await s.features.stat(file(item.path))
      expect(found.fileId).toBe(item.fileId)
      expect(stored).toContain(found.attributes.displayName ?? found.name)
    }
    expect(items.find(i => i.attributes.displayName === 'a/b.txt')!.name).toBe('a\u2215b.txt')
    // A name that is composed differently is the same name.
    expect(await text(s, file('/My Drive/\u00e9.txt'))).toBe('e\u0301.txt')
    const slash = items.find(i => i.attributes.displayName === 'a/b.txt')!
    const moved = await s.features.move!.run(slash, file('/My Drive/c\u2215d.txt'))
    expect(server.files.get(moved.fileId!)!.name).toBe('c/d.txt')
  })
  it('finds files that lists do not contain yet', async () => {
    const { server, s } = f
    const folder = await s.features.mkdir!(dir('/My Drive/d'))
    const { ref } = await s.features.write!(file('/My Drive/d/a.txt'), bufferStream('one'), { size: 3 })
    server.unlisted.add(ref.fileId!).add(folder.fileId!)
    expect((await s.features.stat(file('/My Drive/d/a.txt'))).fileId).toBe(ref.fileId)
    expect((await s.features.write!(file('/My Drive/d/a.txt'), bufferStream('two'), { size: 3 })).ref.fileId).toBe(ref.fileId)
    await s.features.move!.run(file('/My Drive/d/a.txt'), file('/My Drive/d/b.txt'))
    await expect(s.features.stat(file('/My Drive/d/a.txt'))).rejects.toMatchObject({ code: 'not-found' })
    expect((await s.features.stat(file('/My Drive/d/b.txt'))).fileId).toBe(ref.fileId)
    server.files.get(ref.fileId!)!.parent = server.rootId
    await expect(s.features.stat(file('/My Drive/d/b.txt'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('tells a file from a folder with the same name', async () => {
    const { server, s } = f
    const node = server.file('x', 'one'), folder = server.folder('x')
    await s.features.write!({ ...file('/My Drive/x'), fileId: node.id }, bufferStream('two'), { size: 3 })
    await s.features.write!(file('/My Drive/x/a.txt'), bufferStream('in'), { size: 2 })
    expect(server.child('a.txt', folder.id)).toBeDefined()
    expect(await text(s, file('/My Drive/x'))).toBe('two')
  })
  it('distinguishes upper and lower case', async () => {
    const { server, s } = f
    server.file('README', 'upper')
    await expect(s.features.stat(file('/My Drive/readme'))).rejects.toMatchObject({ code: 'not-found' })
    await s.features.write!(file('/My Drive/readme'), bufferStream('lower'), { size: 5 })
    expect(server.text(server.child('README'))).toBe('upper')
    await s.features.move!.run(file('/My Drive/README'), file('/My Drive/ReadMe'))
    expect(server.child('ReadMe')).toBeDefined()
  })
  it('notices folders replaced by others', async () => {
    const { server, s } = f
    const old = server.folder('dir')
    server.file('old.txt', '', old.id)
    const [item] = await find(s, '/My Drive/dir')
    expect(names(await list(s, '/My Drive/dir'))).toEqual(['old.txt'])
    server.files.delete(old.id)
    const fresh = server.folder('dir')
    server.file('new.txt', '', fresh.id)
    expect(names(await list(s, '/My Drive/dir'))).toEqual(['new.txt'])
    await expect(list(s, item!)).rejects.toMatchObject({ code: 'not-found' })
    fresh.trashed = true
    await expect(list(s, '/My Drive/dir')).rejects.toMatchObject({ code: 'not-found', path: '/My Drive/dir' })
  })
  it('does not mistake a moved reference for the original file', async () => {
    const { server, s } = f
    const original = server.file('a.txt', 'original')
    await s.features.write!({ ...file('/My Drive/b.txt'), fileId: original.id }, bufferStream('other'), { size: 5 })
    expect(server.text(original)).toBe('original')
    expect(server.text(server.child('b.txt'))).toBe('other')
  })
  it('does not write to a file that was trashed meanwhile', async () => {
    const { server, s } = f
    const old = server.file('a.txt', 'old')
    const [item] = await find(s, '/My Drive/a.txt')
    old.trashed = true
    await expect(s.features.stat(item!)).rejects.toMatchObject({ code: 'not-found' })
    await s.features.write!(item!, bufferStream('new'), { size: 3, exists: true })
    expect(server.text(old)).toBe('old')
    expect(server.text(server.child('a.txt'))).toBe('new')
  })
})

describe('shared drives', () => {
  it('lists, creates, renames and deletes them', async () => {
    const { server, s } = f
    server.maxPage = 1
    server.drive('Alpha'); server.drive('Hidden', true)
    const items = await list(s, '/Shared Drives')
    expect(items.map(i => [i.name, i.type, i.attributes.hidden])).toEqual([['Alpha', 'volume', undefined], ['Hidden', 'volume', true]])
    const made = await s.features.mkdir!({ path: '/Shared Drives/R/D', type: 'volume' }).catch(e => e)
    expect(made).toMatchObject({ code: 'not-found' })
    const created = await s.features.mkdir!({ path: '/Shared Drives/New', type: 'volume' })
    expect(created).toMatchObject({ path: '/Shared Drives/New', type: 'volume' })
    await expect(s.features.mkdir!({ path: '/Shared Drives/New', type: 'volume' })).rejects.toMatchObject({ code: 'conflict' })
    await s.features.write!(file('/Shared Drives/New/a.txt'), bufferStream('x'), { size: 1 })
    const renamed = await s.features.move!.run(created, { path: '/Shared Drives/Renamed', type: 'volume' })
    expect(renamed).toMatchObject({ path: '/Shared Drives/Renamed', fileId: created.fileId })
    expect(names(await list(s, '/Shared Drives/Renamed'))).toEqual(['a.txt'])
    await expect(list(s, '/Shared Drives/New')).rejects.toMatchObject({ code: 'not-found' })
    await expect(s.features.delete!.run([renamed])).rejects.toMatchObject({ code: 'access-denied', path: '/Shared Drives/Renamed' })
    await s.features.delete!.run([file('/Shared Drives/Renamed/a.txt')])
    await s.features.delete!.run([renamed])
    expect(names(await list(s, '/Shared Drives'))).toEqual(['Alpha', 'Hidden'])
  })
  it('names the drive when listing folders reached through a shortcut', async () => {
    const { server, s } = f
    const drive = server.drive('Team')
    const folder = server.folder('docs', drive)
    server.file('a.txt', 'shared', folder.id)
    server.shortcut('link', folder.id)
    expect(names(await list(s, '/My Drive/link'))).toEqual(['a.txt'])
    expect(await text(s, file('/My Drive/link/a.txt'))).toBe('shared')
  })
})

describe('shared with me', () => {
  it('lists items of others and works in their folders', async () => {
    const { server, s } = f
    const folder = server.foreign(server.folder('Theirs'), true)
    const locked = server.foreign(server.file('read-only.txt', 'locked'))
    server.file('inside.txt', 'inside', folder.id)
    server.file('mine.txt', '')
    const items = await list(s, '/Shared with me')
    expect(names(items)).toEqual(['Theirs', 'read-only.txt'])
    expect(items.find(i => i.fileId === locked.id)!.attributes).toMatchObject({ owner: 'somebody@example.com', writable: false })
    expect(await text(s, file('/Shared with me/Theirs/inside.txt'))).toBe('inside')
    await s.features.write!(file('/Shared with me/Theirs/added.txt'), bufferStream('x'), { size: 1 })
    expect(server.child('added.txt', folder.id)).toBeDefined()
    await expect(s.features.write!(file('/Shared with me/read-only.txt'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'access-denied', path: '/Shared with me/read-only.txt' })
    await expect(s.features.delete!.trash!([file('/Shared with me/read-only.txt')])).rejects.toMatchObject({ code: 'access-denied' })
  })
  it('sends resource keys', async () => {
    const { server, s } = f
    const folder = server.foreign(server.folder('Key', undefined, { resourceKey: '0-folder' }))
    server.file('a.txt', 'secret', folder.id, { resourceKey: '0-file' })
    const [item] = await list(s, '/Shared with me')
    const [child] = await list(s, item!)
    expect(await text(s, child!)).toBe('secret')
    server.file('target.txt', 'linked', server.rootId, { resourceKey: '0-target' })
    server.shortcut('key.txt', server.child('target.txt')!.id)
    expect(await text(s, file('/My Drive/key.txt'))).toBe('linked')
    expect(JSON.stringify(f.context.lines)).not.toMatch(/0-(folder|file)"/)
  })
})

describe('shortcuts', () => {
  it('shows the attributes of the target and follows it', async () => {
    const { server, s } = f
    const target = server.file('target.txt', 'content'), folder = server.folder('folder')
    server.file('in.txt', '', folder.id)
    server.shortcut('to-file', target.id); server.shortcut('to-folder', folder.id); server.shortcut('broken', 'gone')
    f.since()
    const items = await list(s, '/My Drive')
    // All targets are fetched together.
    expect(f.since().filter(r => !r.batched).map(r => r.path)).toEqual(['/drive/v3/files', '/batch/drive/v3'])
    const by = (name: string) => items.find(i => i.name === name)!
    expect(by('to-file')).toMatchObject({ type: 'symlink', linkTargetType: 'file', attributes: { size: 7 } })
    expect(by('to-folder')).toMatchObject({ type: 'symlink', linkTargetType: 'directory' })
    expect(by('broken').type).toBe('symlink')
    expect(by('broken').linkTargetType).toBeUndefined()
    expect(await text(s, by('to-file'))).toBe('content')
    expect(names(await list(s, by('to-folder')))).toEqual(['in.txt'])
    await expect(text(s, by('broken'))).rejects.toMatchObject({ code: 'not-found' })
    await s.features.write!(by('to-file'), bufferStream('updated'), { size: 7 })
    expect(server.text(target)).toBe('updated')
    await s.features.delete!.run([by('to-file'), by('to-folder')])
    expect(server.files.has(target.id) && server.files.has(folder.id)).toBe(true)
    expect(names(await list(s, '/My Drive'))).toEqual(['broken', 'folder', 'target.txt'])
  })
})

it('looks up many shortcuts in several batches', async () => {
  const { server, s } = f
  const target = server.folder('targets')
  for (let i = 0; i < 120; i++) server.shortcut(`${i}`, server.file(`${i}.txt`, 'x'.repeat(i), target.id).id)
  f.since()
  const links = (await list(s, '/My Drive')).filter(i => i.type === 'symlink')
  expect(links.every(i => i.attributes.size === Number(i.name))).toBe(true)
  expect(f.since().filter(r => r.path === '/batch/drive/v3')).toHaveLength(2)
})

describe('trash', () => {
  it('lists, restores and deletes for good', async () => {
    const { server, s } = f
    const folder = server.folder('old'), inner = server.file('inner.txt', 'inner', folder.id), single = server.file('single.txt', 'single')
    server.folder('target')
    const deleted: string[] = []
    await s.features.delete!.trash!([dir('/My Drive/old'), file('/My Drive/single.txt')], { onDeleted: i => deleted.push(i.path) })
    expect(deleted.sort()).toEqual(['/My Drive/old', '/My Drive/single.txt'])
    expect(names(await list(s, '/My Drive'))).toEqual(['target'])
    const trash = await list(s, '/Trash')
    expect(trash.map(i => [i.path, i.attributes.trashed]).sort()).toEqual([['/Trash/old', true], ['/Trash/single.txt', true]])
    expect(names(await list(s, trash.find(i => i.name === 'old')!))).toEqual(['inner.txt'])
    expect(await text(s, file('/Trash/old/inner.txt'))).toBe('inner')
    const restored = await s.features.move!.run(trash.find(i => i.name === 'old')!, dir('/My Drive/target/back'))
    expect(restored).toMatchObject({ path: '/My Drive/target/back', fileId: folder.id })
    expect(await text(s, file('/My Drive/target/back/inner.txt'))).toBe('inner')
    // Items in the trash are deleted, not trashed again.
    await s.features.delete!.trash!([file('/Trash/single.txt')])
    expect(server.files.has(single.id)).toBe(false)
    expect(server.files.has(inner.id)).toBe(true)
    expect(await list(s, '/Trash')).toEqual([])
  })
})

it('reports a folder used as a file and a file used as a folder', async () => {
  const { server, s } = f
  server.file('a.txt', ''); server.folder('d')
  await expect(list(s, '/My Drive/a.txt')).rejects.toMatchObject({ code: 'not-found' })
  await expect(s.features.read(dir('/My Drive/d'))).rejects.toMatchObject({ code: 'unsupported' })
  await expect(s.features.write!(file('/My Drive/d'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'conflict' })
  expect(server.child('d')!.mimeType).toBe(FOLDER)
})
