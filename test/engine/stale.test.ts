import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { refOf } from '../../src/core/util/paths.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

/**
 * A path in a vault means one file while the vault is open and another one while it is locked: the folder `d` of the user has the
 * path of the folder that holds all encrypted files. Clipboard, search results, info windows and drags outlive that change.
 */
let h: Harness, s: TestServer, w: Window
const passphrase = () => ({ value: 'correct', save: false })
beforeEach(async () => {
  h = await startEngine(); s = h.server(); w = await h.connect()
  await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct' })
  await w.call('files.mkdir', w.id, folder('/v'), 'd')
  await w.call('files.touch', w.id, folder('/v/d'), 'mine.txt')
  await w.call('files.touch', w.id, folder('/v'), 'precious.txt')
  s.dir('/out')
})
afterEach(() => h.dispose())
const item = async (window: Window, directory: string, name: string): Promise<RemoteItem> => (await window.call('browser.list', window.id, folder(directory))).find(i => i.name === name)!
const encrypted = () => s.paths('/v/d/').length
/** Everything is still there when the vault is opened by somebody else. */
async function intact(): Promise<void> {
  const other = await h.connect()
  other.answer(passphrase)
  expect((await other.call('browser.list', other.id, folder('/v'))).map(i => i.name).sort()).toEqual(['d', 'precious.txt'])
  expect((await other.call('browser.list', other.id, folder('/v/d'))).map(i => i.name)).toEqual(['mine.txt'])
}
const outdated = { code: 'vault-failure' }

/** Everything a window can ask for with an item in its hands. */
const actions: Record<string, (i: PathRef, item: RemoteItem) => Promise<unknown>> = {
  delete: i => w.call('files.delete', w.id, [i], { trash: false }), 'delete to the trash': i => w.call('files.delete', w.id, [i], { trash: true }),
  move: i => w.call('files.move', w.id, [i], folder('/out')), copy: i => w.call('files.copy', w.id, [i], folder('/out')),
  duplicate: i => w.call('files.duplicate', w.id, i, 'e'), rename: i => w.call('files.rename', w.id, i, 'e'),
  'new folder in it': i => w.call('files.mkdir', w.id, i, 'new'), 'new file in it': i => w.call('files.touch', w.id, i, 'new'), 'move into it': i => w.call('files.move', w.id, [folder('/plain')], i), 'copy into it': i => w.call('files.copy', w.id, [folder('/plain')], i),
  link: i => w.call('files.symlink', w.id, i, 'link'), archive: i => w.call('files.archive', w.id, [i], 'zip'), expand: i => w.call('files.expand', w.id, [i]), restore: i => w.call('files.restore', w.id, [i], 1), revert: i => w.call('files.revert', w.id, i),
  size: i => w.call('files.size', w.id, [i]), addresses: (_i, item) => w.call('files.urls', w.id, item), share: (_i, item) => w.call('files.share', w.id, item, { direction: 'download' }), recipients: (_i, item) => w.call('files.shareRecipients', w.id, item),
  'preview, quick look and drag out': i => w.call('files.preview', w.id, i), edit: (_i, item) => w.call('editor.open', w.id, item), search: i => w.call('browser.search', w.id, i, 'x'),
  'info window': i => w.call('info.read', w.id, [i], 'general'), permissions: i => w.call('info.setPermissions', w.id, [i], 0o700, { recursive: true }), owner: i => w.call('info.setOwner', w.id, [i], 'x', undefined, true), timestamp: i => w.call('info.setTimestamp', w.id, [i], 1),
  acl: i => w.call('info.setAcl', w.id, [i], { entries: [] }, true), metadata: i => w.call('info.setMetadata', w.id, [i], { a: 'b' }, true), 'storage class': i => w.call('info.setStorageClass', w.id, [i], 'X'), encryption: i => w.call('info.setEncryption', w.id, [i], { algorithm: 'none' }),
  download: i => w.call('transfers.add', { kind: 'download', host: testHost(), roots: [{ remote: i }] }, w.id), synchronize: i => w.call('transfers.add', { kind: 'sync', sync: 'mirror', host: testHost(), roots: [{ remote: i, local: h.support }] }, w.id),
  upload: i => w.call('transfers.add', { kind: 'upload', host: testHost(), roots: [{ remote: i, local: h.support }] }, w.id), 'copy to another server': i => w.call('transfers.add', { kind: 'copy', host: testHost(), targetHost: testHost({ hostname: 'two' }), roots: [{ remote: i, target: folder('/x') }] }, w.id),
}
/** All that the server has stored. */
const everything = () => JSON.stringify([...s.nodes].map(([p, n]) => [p, n.type, n.data.toString('base64'), n.attributes]).sort((a, b) => String(a[0]) < String(b[0]) ? -1 : 1))

describe('items of an open vault that is locked meanwhile are refused', () => {
  it.each(Object.entries(actions))('%s', async (_name, act) => {
    s.put('/plain/x.txt', 'clear text')
    const d = await item(w, '/v', 'd')
    await w.call('files.lockVault', w.id, folder('/v'))
    const before = everything()
    await expect(act(refOf(d), d)).rejects.toMatchObject({ code: 'vault-failure', message: 'The vault v is not open anymore' })
    expect(everything()).toBe(before)
    expect(await w.call('transfers.list')).toEqual([])
    await intact()
  })
})
describe('stored files of a locked vault that is opened meanwhile are refused', () => {
  // These read the stored files all the same, as they were listed.
  const { download: _, 'copy to another server': _c, ...others } = actions
  it.each(Object.entries(others))('%s', async (_name, act) => {
    s.put('/plain/x.txt', 'clear text')
    await w.call('files.lockVault', w.id, folder('/v'))
    const d = await item(w, '/v', 'd')
    w.answer(passphrase)
    await w.call('files.unlockVault', w.id, folder('/v'))
    const before = everything()
    await expect(act(refOf(d), d)).rejects.toMatchObject({ code: 'vault-failure' })
    expect(everything()).toBe(before)
    await intact()
  })
})

describe('transfers that are repeated', () => {
  const finished = (window: Window, id: string, times = 1) => until(() => {
    const ends = window.of('transfer.changed').filter((t, i, all) => t.id === id && ['complete', 'failed', 'stopped'].includes(t.state) && all.slice(0, i).findLast(x => x.id === id)?.state !== t.state)
    expect(ends.length).toBeGreaterThanOrEqual(times)
    return ends.at(-1)!
  })
  const local = async (name: string) => { const path = join(h.support, 'Local', name); await mkdir(dirname(path), { recursive: true }); return path }
  const clear = () => [...s.nodes.values()].some(n => n.data.includes('clear text'))

  it('download the stored files again, although the vault is open now', async () => {
    await w.call('files.lockVault', w.id, folder('/v'))
    const d = await item(w, '/v', 'd'), path = await local('d')
    const { id } = await w.call('transfers.add', { kind: 'download', host: testHost(), exists: 'overwrite', roots: [{ remote: refOf(d), local: path }] }, w.id)
    expect((await finished(w, id)).state).toBe('complete')
    const before = (await readdir(path, { recursive: true })).sort()
    expect(before.length).toBeGreaterThan(5)
    w.answer(passphrase)
    await w.call('files.unlockVault', w.id, folder('/v'))
    await rm(path, { recursive: true })
    await w.call('transfers.restart', id, 'reload')
    expect((await finished(w, id, 2)).state).toBe('complete')
    expect((await readdir(path, { recursive: true })).sort()).toEqual(before)
  })

  it('ask for the passphrase after the program was started again, and store nothing without it', async () => {
    const path = await local('new.txt')
    await writeFile(path, 'clear text')
    const { id } = await w.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: file('/v/d/new.txt'), local: path }] }, w.id)
    expect((await finished(w, id)).state).toBe('complete')
    await h.stop()
    const { nodes } = s, before = everything(), { support } = h
    h = await startEngine({ support }); s = h.server(); s.nodes = nodes
    const t = h.window('t', 'transfers')
    t.answer(() => null)
    await t.call('transfers.restart', id, 'reload')
    await until(() => expect(t.prompts.map(p => p.kind)).toEqual(['text']))
    expect((await finished(t, id)).state).not.toBe('complete')
    expect(everything()).toBe(before)
    t.answer(passphrase)
    await writeFile(path, 'clear text, changed')
    await t.call('transfers.restart', id, 'reload')
    await until(() => expect(t.of('transfer.changed').findLast(x => x.id === id)?.state).toBe('complete'))
    expect(clear()).toBe(false)
  })

  it('do not go on in an open vault with files that were meant for the locked one', async () => {
    await w.call('files.lockVault', w.id, folder('/v'))
    const path = await local('stored.c9r'), target = s.paths('/v/d/').find(p => s.nodes.get(p)!.type === 'directory' && p.split('/').length === 5)!
    await writeFile(path, 'encrypted elsewhere')
    const { id } = await w.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: file(target + '/c3RvcmVk.c9r'), local: path }] }, w.id)
    expect((await finished(w, id)).state).toBe('complete')
    w.answer(passphrase)
    await w.call('files.unlockVault', w.id, folder('/v'))
    const before = everything()
    await w.call('transfers.restart', id, 'reload')
    expect(await finished(w, id, 2)).toMatchObject({ state: 'failed', error: { message: 'This upload was started without encryption and cannot be continued in a vault.' } })
    expect(everything()).toBe(before)
  })

  it('are stopped by locking the vault, without a question and without anything readable, and go on later', async () => {
    const path = await local('many')
    await mkdir(path)
    for (let i = 0; i < 25; i++) await writeFile(join(path, `${i}.txt`), 'clear text')
    s.before = async op => { if (op === 'write') await new Promise(r => setTimeout(r, 150)) }
    const { id } = await w.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: folder('/v/many'), local: path }] }, w.id)
    await until(() => expect(w.of('transfer.changed').findLast(t => t.id === id)?.files.done).toBeGreaterThan(1))
    await w.call('files.lockVault', w.id, folder('/v'))
    const before = everything()
    expect((await finished(w, id)).state).toBe('stopped')
    await new Promise(r => setTimeout(r, 200))
    expect([everything() === before, clear(), w.prompts]).toEqual([true, false, []])
    s.before = undefined
    w.answer(passphrase)
    await w.call('transfers.restart', id, 'resume')
    await until(() => expect(w.of('transfer.changed').findLast(t => t.id === id)?.state).toBe('complete'))
    expect(await w.call('browser.list', w.id, folder('/v/many'))).toHaveLength(25)
    expect(clear()).toBe(false)
  })
})

it('a local copy of a vault is uploaded as it is, also over the one that is there, and not encrypted once more', async () => {
  const local = join(h.support, 'Local', 'v'), stored = (root: string) => Object.fromEntries(s.paths(root + '/').filter(p => s.nodes.get(p)!.type === 'file').map(p => [p.slice(root.length), s.nodes.get(p)!.data.toString('base64')]))
  await w.call('files.lockVault', w.id, folder('/v'))
  for (const [name, data] of Object.entries(stored('/v'))) { const path = join(local, name); await mkdir(dirname(path), { recursive: true }); await writeFile(path, Buffer.from(data, 'base64')) }
  await w.call('browser.disconnect', w.id)
  const t = h.window('t', 'transfers')
  t.answer(passphrase, passphrase)
  for (let i = 0; i < 2; i++) {
    const { id } = await t.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: folder('/backup'), local }] }, t.id)
    await until(() => expect(t.of('transfer.changed').findLast(x => x.id === id)?.state).toBe('complete'))
    expect(stored('/backup')).toEqual(stored('/v'))
  }
  expect(t.prompts).toEqual([])
})

it('a copy does not go into a folder that has got another meaning', async () => {
  const d = await item(w, '/v', 'd'), two = await h.connect({ hostname: 'two' })
  h.server('two').put('/x.txt', 'clear text')
  await w.call('files.lockVault', w.id, folder('/v'))
  const before = everything()
  const request = { kind: 'copy' as const, host: testHost({ hostname: 'two' }), targetHost: testHost(), roots: [{ remote: file('/x.txt'), target: { ...file('/v/d/x.txt'), vault: d.vault! } }] }
  await expect(two.call('transfers.add', request, w.id)).rejects.toMatchObject({ message: 'The vault v is not open anymore' })
  expect(everything()).toBe(before)
})

it('a stored file that is open in an editor does not replace a file of the open vault', async () => {
  await w.call('files.lockVault', w.id, folder('/v'))
  await w.call('editor.open', w.id, await item(w, '/v', 'vault.cryptomator'))
  w.answer(passphrase)
  await w.call('files.unlockVault', w.id, folder('/v'))
  const before = everything()
  await writeFile(h.opened[0]!.file, 'changed')
  await until(() => expect(w.of('browser.error').map(e => e.error.message)).toEqual(['The file vault.cryptomator does not exist any more.']))
  expect(everything()).toBe(before)
})
it('items of an open vault are not moved by a window where it is locked', async () => {
  const d = await item(w, '/v', 'd'), other = await h.connect(), before = encrypted()
  other.answer(() => null)
  await other.call('browser.list', other.id, folder('/v'))
  await expect(other.call('files.move', other.id, [refOf(d)], folder('/out'))).rejects.toMatchObject(outdated)
  expect(encrypted()).toBe(before)
  await intact()
})

it('stored names from a locked vault do not reach the files of the user after it was opened', async () => {
  await w.call('files.lockVault', w.id, folder('/v'))
  const listed = await item(w, '/v', 'd'), found = (await w.call('browser.search', w.id, folder('/'), 'd')).find(i => i.path === '/v/d')!
  w.answer(passphrase)
  await w.call('files.unlockVault', w.id, folder('/v'))
  for (const stale of [listed, found]) await expect(w.call('files.delete', w.id, [refOf(stale)], { trash: false })).rejects.toMatchObject(outdated)
  await intact()
})

it('nothing encrypted is deleted when the vault is locked while a folder in it is being deleted', async () => {
  for (const n of ['a', 'b', 'c']) await w.call('files.touch', w.id, folder('/v/d'), n)
  const d = await item(w, '/v', 'd')
  s.adapt = f => ({ ...f, delete: { ...f.delete!, recursive: false } })
  let locking: Promise<void> | undefined
  s.before = op => { if (op === 'list' && !locking) locking = w.call('files.lockVault', w.id, folder('/v')) }
  await expect(w.call('files.delete', w.id, [refOf(d)], { trash: false })).rejects.toMatchObject({ message: 'The vault v is not open anymore' })
  await until(() => expect(locking).toBeDefined())
  await locking
  s.before = undefined; s.adapt = f => f
  const other = await h.connect()
  other.answer(passphrase)
  expect((await other.call('browser.list', other.id, folder('/v'))).map(i => i.name)).toContain('precious.txt')
})

describe('stored files that were seen before anybody knew about the vault', () => {
  /** A new connection, on which the vault was never listed. */
  let fresh: Window, answers: (() => unknown)[]
  beforeEach(async () => { fresh = await h.connect(); answers = [passphrase]; fresh.answer(() => answers.shift()!(), () => answers.shift()!()) })
  /** Shows the encrypted files; the passphrase is given later. */
  const declineFirst = () => { answers = [() => null, passphrase] }
  const refused = async (stale: RemoteItem) => {
    await fresh.call('files.unlockVault', fresh.id, folder('/v'))
    const before = everything()
    await expect(fresh.call('files.delete', fresh.id, [refOf(stale)], { trash: false })).rejects.toMatchObject({ code: 'vault-failure' })
    expect(everything()).toBe(before)
    await intact()
  }

  it.each(['/v/d', '/v/d/mine.txt', '/v/precious.txt'])('are not shown when the vault is opened for a typed path: %s', async path => {
    expect(await fresh.call('browser.resolve', fresh.id, path)).toMatchObject({ path, vault: { path: '/v', unlocked: true } })
    expect((await fresh.call('browser.list', fresh.id, folder('/v/d'))).map(i => i.name)).toEqual(['mine.txt'])
    expect(fresh.prompts).toHaveLength(1)
  })
  it('are not shown when a bookmark leads into the vault', async () => {
    const b = h.window()
    b.answer(passphrase)
    expect(await b.call('browser.connect', b.id, testHost({ defaultPath: '/v/d' }))).toMatchObject({ workdir: { path: '/v/d' }, vault: '/v' })
    expect((await b.call('browser.list', b.id, folder('/v/d'))).map(i => i.name)).toEqual(['mine.txt'])
  })
  it('are refused when the index of the server has found them', async () => {
    s.adapt = f => ({ ...f, async *search(_directory, query, o) { yield await Promise.all(s.paths().filter(p => p.endsWith('/' + query)).map(path => f.stat({ path, type: 'directory' }, o))) } })
    const [hit] = await fresh.call('browser.search', fresh.id, folder('/'), 'd')
    expect(hit).toMatchObject({ path: '/v/d', vault: { path: '/v', unlocked: false } })
    await refused(hit!)
  })
  it('are refused when their path was typed and the vault was not opened then', async () => {
    declineFirst()
    await refused(await fresh.call('browser.resolve', fresh.id, '/v/d'))
  })
  it('are refused when their folder was opened directly and the vault was not', async () => {
    declineFirst()
    const [stored] = await fresh.call('browser.list', fresh.id, folder('/v/d'))
    expect(stored).toMatchObject({ vault: { path: '/v', unlocked: false } })
    await refused(stored!)
  })
})

it('an outage while a vault is being opened does not show its encrypted files', async () => {
  const fresh = await h.connect()
  fresh.answer(passphrase, passphrase)
  s.before = (op, path) => { if (op === 'read' && path.startsWith('/v/')) throw new BackendError('connection-lost') }
  await expect(fresh.call('browser.list', fresh.id, folder('/v'))).rejects.toMatchObject({ code: 'connection-lost' })
  s.before = undefined
  expect((await fresh.call('browser.list', fresh.id, folder('/v'))).map(i => i.name).sort()).toEqual(['d', 'precious.txt'])
})
it('an encrypted folder that is opened stays one', async () => {
  const fresh = await h.connect()
  fresh.answer(() => null)
  const d = (await fresh.call('browser.list', fresh.id, folder('/v'))).find(i => i.name === 'd')!
  expect((await fresh.call('browser.list', fresh.id, refOf(d))).map(i => i.name)).not.toContain('mine.txt')
})

it('a listing of stored files is not taken for the open vault while its passphrase is being saved', async () => {
  await w.call('files.lockVault', w.id, folder('/v'))
  await w.call('browser.list', w.id, folder('/v'))
  let saving = false, saved = () => {}
  const { setSecret } = h.credentials
  h.credentials.setSecret = async (...a) => { saving = true; await new Promise<void>(r => { saved = r }); return setSecret.apply(h.credentials, a) }
  w.answer(() => ({ value: 'correct', save: true }))
  const unlocking = w.call('files.unlockVault', w.id, folder('/v'))
  await until(() => expect(saving).toBe(true))
  const listed = await w.call('browser.list', w.id, folder('/v'))
  saved()
  await unlocking
  expect(listed.map(i => i.name).sort()).toEqual(['d', 'precious.txt'])
})

it('what is still valid goes on working', async () => {
  const d = await item(w, '/v', 'd')
  await w.call('files.lockVault', w.id, folder('/v'))
  w.answer(passphrase)
  await w.call('files.unlockVault', w.id, folder('/v'))
  // Open again: the path means the same as before.
  await w.call('files.rename', w.id, refOf(d), 'e')
  expect((await w.call('browser.list', w.id, folder('/v'))).map(i => i.name).sort()).toEqual(['e', 'precious.txt'])
})
