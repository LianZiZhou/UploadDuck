import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TransferRequest, TransferSnapshot } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

let h: Harness, s: TestServer, w: Window
beforeEach(async () => { h = await startEngine(); s = h.server(); w = await h.connect() })
afterEach(() => h.dispose())

const finished = (window: Window, id: string) => until(() => {
  const t = window.of('transfer.changed').findLast(x => x.id === id)
  expect(['complete', 'failed', 'stopped']).toContain(t?.state)
  return t!
})
async function run(window: Window, request: Partial<TransferRequest> & Pick<TransferRequest, 'kind' | 'roots'>, browser?: string): Promise<TransferSnapshot> {
  const t = await window.call('transfers.add', { host: testHost(), exists: 'overwrite', ...request }, browser)
  return finished(window, t.id)
}
async function local(name: string, content = 'local'): Promise<string> {
  const path = join(h.support, 'Local', name)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
  return path
}

it('downloads into the configured folder', async () => {
  s.put('/d/a.txt', 'one'); s.put('/d/sub/b.txt', 'two')
  expect((await run(w, { kind: 'download', roots: [{ remote: folder('/d') }] })).state).toBe('complete')
  expect(await readFile(join(h.paths.downloads, 'd', 'sub', 'b.txt'), 'utf8')).toBe('two')
  await run(w, { kind: 'download', host: testHost({ downloadFolder: join(h.support, 'Mine') }), roots: [{ remote: file('/d/a.txt') }] })
  expect(await readFile(join(h.support, 'Mine', 'a.txt'), 'utf8')).toBe('one')
  expect(h.notifications.filter(n => n.title === 'Transfer complete').map(n => n.body)).toEqual(['d', 'a.txt'])
  expect(w.of('log').some(l => l.browser === undefined)).toBe(true)
  await until(() => expect(h.progress.at(-1)).toEqual([undefined, 0]))
  await expect(w.call('transfers.add', { kind: 'download', host: testHost(), roots: [] })).rejects.toMatchObject({ code: 'invalid-argument' })
})

it('opens finished downloads on request', async () => {
  await h.preferences.set('queue.download.complete.open', 'true')
  s.put('/a.txt', 'one')
  await run(w, { kind: 'download', roots: [{ remote: file('/a.txt') }] })
  await until(() => expect(h.external).toEqual([pathToFileURL(join(h.paths.downloads, 'a.txt')).href]))
})

describe('the rest of an upload on the server, when its transfer is removed', () => {
  /** Stops an upload in parts half-way and closes its window. */
  async function interrupted(remote: string): Promise<string> {
    s.multipart = { minPartSize: 1, threshold: 1024 }
    let parts = 0
    s.before = async op => { if (op === 'multipart-part' && ++parts > 1) await new Promise(r => setTimeout(r, 5000).unref()) }
    const { id } = await w.call('transfers.add', { kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: file(remote), local: await local('big.bin', 'x'.repeat(3 * 1024 * 1024)) }] }, w.id)
    await until(() => expect(s.uploads.size).toBe(1))
    await until(() => expect(parts).toBeGreaterThan(1))
    await w.call('transfers.stop', [id])
    await finished(w, id)
    s.before = undefined
    expect(s.uploads.size).toBe(1)
    await w.call('browser.disconnect', w.id)
    await until(() => expect(s.sessions).toBe(0))
    return id
  }
  const settled = () => new Promise(r => setTimeout(r, 500))

  it('is cleaned up with the saved password', async () => {
    const id = await interrupted('/big.bin'), t = h.window('t', 'transfers')
    s.password = 'secret'
    h.credentials.passwords.set('one alice', { password: 'secret' })
    await t.call('transfers.remove', [id])
    await until(() => expect(s.uploads.size).toBe(0))
    expect([w.prompts, t.prompts]).toEqual([[], []])
  })
  it('is no reason to ask for a password', async () => {
    const id = await interrupted('/big.bin'), t = h.window('t', 'transfers')
    s.password = 'secret'
    await t.call('transfers.remove', [id])
    await settled()
    expect([w.prompts, t.prompts]).toEqual([[], []])
    // Whoever comes next is asked as usual.
    t.answer(() => ({ username: 'alice', password: 'secret' }))
    s.put('/a.txt', 'one')
    expect((await run(t, { kind: 'download', roots: [{ remote: file('/a.txt') }] })).state).toBe('complete')
    expect(t.prompts.map(p => p.kind)).toEqual(['login'])
  })
  it('is no reason to ask for the passphrase of a vault', async () => {
    await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct' })
    const id = await interrupted('/v/big.bin'), t = h.window('t', 'transfers')
    await t.call('transfers.remove', [id])
    await settled()
    expect([w.prompts, t.prompts]).toEqual([[], []])
  })
  it('does not silence the questions of a transfer that starts meanwhile', async () => {
    const id = await interrupted('/big.bin'), t = h.window('t', 'transfers')
    s.password = 'secret'
    // Both need a connection at the same time, and it takes a while.
    const { load } = h.credentials
    let logins = 0
    h.credentials.load = async host => { logins++; await new Promise(r => setTimeout(r, 200)); return load.call(h.credentials, host) }
    s.put('/a.txt', 'one')
    t.answer(() => ({ username: 'alice', password: 'secret' }))
    await t.call('transfers.remove', [id])
    await until(() => expect(logins).toBe(1))
    const transfer = await run(t, { kind: 'download', roots: [{ remote: file('/a.txt') }] })
    expect(transfer.state).toBe('complete')
    expect(t.prompts.map(p => p.kind)).toEqual(['login'])
  })
})

it('refreshes the windows after an upload', async () => {
  s.dir('/d')
  const other = await h.connect()
  expect(await other.call('browser.list', other.id, folder('/d'))).toEqual([])
  await run(w, { kind: 'upload', roots: [{ remote: file('/d/a.txt'), local: await local('a.txt') }] })
  await until(() => expect(other.of('browser.reload')).toEqual([{ browser: other.id, directories: ['/d'], select: ['/d/a.txt'] }]))
  expect((await other.call('browser.list', other.id, folder('/d'))).map(i => i.name)).toEqual(['a.txt'])
})

it('copies to another server', async () => {
  const target = await h.connect({ hostname: 'two' })
  s.put('/a.txt', 'one')
  await run(w, { kind: 'copy', targetHost: testHost({ hostname: 'two' }), roots: [{ remote: file('/a.txt'), target: file('/b.txt') }] })
  expect(h.server('two').text('/b.txt')).toBe('one')
  await until(() => expect(target.of('browser.reload')).toEqual([{ browser: target.id, directories: ['/'], select: ['/b.txt'] }]))
  expect(w.of('browser.reload')).toEqual([])
})

it('reports failures', async () => {
  s.put('/a.txt', 'one')
  s.before = op => { if (op === 'read') throw new BackendError('access-denied', 'No access') }
  w.answer(() => 'cancel')
  h.window('t', 'transfers').answer(() => 'cancel')
  const t = await run(w, { kind: 'download', roots: [{ remote: file('/a.txt') }] })
  expect(t.state).toBe('failed')
  expect(h.notifications.at(-1)!.title).toMatch(/failed|incomplete/)
})

describe('questions', () => {
  const upload = async (host = {}): Promise<TransferRequest> => ({ kind: 'upload', host: testHost(host), exists: 'ask', roots: [{ remote: file('/a.txt'), local: await local('a.txt', 'new') }] })
  beforeEach(() => { s.put('/a.txt', 'old') })

  it('go to the transfers window', async () => {
    const main = h.window('main', 'main'), transfers = h.window('t', 'transfers')
    transfers.answer(() => ({ action: 'skip', excluded: [] }))
    const t = await w.call('transfers.add', await upload(), w.id)
    await finished(w, t.id)
    expect(transfers.prompts).toMatchObject([{ kind: 'exists', transfer: { id: t.id }, items: [{ name: 'a.txt' }] }])
    expect([w.prompts, main.prompts, s.text('/a.txt')]).toEqual([[], [], 'old'])
  })

  it('make the main process open that window when there is none', async () => {
    const main = h.window('main', 'main')
    const t = await w.call('transfers.add', await upload())
    await until(() => expect(main.prompts).toHaveLength(1))
    const transfers = h.window('t', 'transfers')
    const [prompt] = await transfers.call('prompt.pending')
    await transfers.call('prompt.respond', prompt!.id, { action: 'overwrite', excluded: [] })
    expect((await finished(w, t.id)).state).toBe('complete')
    expect(s.text('/a.txt')).toBe('new')
  })

  it('go to the browser window that lends its connection', async () => {
    const b = await h.connect({ transferMode: 'browser' })
    b.answer(() => ({ action: 'overwrite', excluded: [] }))
    const sessions = s.created.length
    const t = await b.call('transfers.add', await upload({ transferMode: 'browser' }), b.id)
    await finished(b, t.id)
    expect(b.prompts).toMatchObject([{ kind: 'exists', browserId: b.id }])
    expect(s.created).toHaveLength(sessions)
    expect(await b.call('browser.list', b.id, folder('/'))).toHaveLength(1)
  })

  it('are withdrawn when the transfer is stopped', async () => {
    const transfers = h.window('t', 'transfers')
    const t = await w.call('transfers.add', await upload())
    await until(() => expect(transfers.prompts).toHaveLength(1))
    await w.call('transfers.stop', [t.id])
    expect((await finished(w, t.id)).state).toBe('stopped')
    await until(() => expect(transfers.of('prompt.closed')).toHaveLength(1))
    await w.call('transfers.remove', [t.id])
    expect(await w.call('transfers.list')).toEqual([])
    expect(w.of('transfer.removed')).toEqual([{ id: t.id }])
  })
})

it('goes on when the browser window closes', async () => {
  s.put('/big.bin', Buffer.alloc(640 * 1024, 1)); s.latency = 20
  const other = h.window()
  const t = await w.call('transfers.add', { kind: 'download', host: testHost(), exists: 'overwrite', roots: [{ remote: file('/big.bin') }] })
  await w.call('browser.disconnect', w.id)
  expect((await finished(other, t.id)).state).toBe('complete')
  await until(() => expect(s.sessions).toBe(0))
})

it('stops running transfers at the end and keeps them in the list', async () => {
  s.put('/big.bin', Buffer.alloc(6400 * 1024, 1)); s.latency = 20
  await w.call('transfers.add', { kind: 'download', host: testHost(), exists: 'overwrite', roots: [{ remote: file('/big.bin') }] })
  await until(() => expect(w.of('transfer.changed').at(-1)!.transferred).toBeGreaterThan(0))
  await h.stop()
  expect(s.sessions).toBe(0)
  h = await startEngine({ support: h.support })
  expect(await h.window().call('transfers.list')).toMatchObject([{ state: 'stopped', name: 'big.bin' }])
})

it('changes the number of transfers', async () => {
  await w.call('transfers.setMaxTransfers', 2)
  expect(h.preferences.get('queue.maxtransfers')).toBe('2')
  await expect(w.call('transfers.setMaxTransfers', 0)).rejects.toMatchObject({ code: 'invalid-argument' })
})

describe('vaults', () => {
  beforeEach(async () => { await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct' }) })
  const upload = async (): Promise<TransferRequest> => ({ kind: 'upload', host: testHost(), exists: 'overwrite', roots: [{ remote: file('/v/a.txt'), local: await local('a.txt', 'clear text') }] })

  it('are open for transfers of the window', async () => {
    expect((await run(w, await upload())).state).toBe('complete')
    expect((await w.call('browser.list', w.id, folder('/v'))).map(i => i.name)).toEqual(['a.txt'])
    expect([...s.nodes.values()].some(n => n.data.includes('clear text'))).toBe(false)
  })

  it('are opened again for a transfer that is restarted later', async () => {
    const { id } = await run(w, await upload())
    await w.call('browser.disconnect', w.id)
    await until(() => expect(s.sessions).toBe(0))
    const transfers = h.window('t', 'transfers')
    transfers.answer(() => ({ value: 'correct', save: false }))
    const before = s.paths('/v/d/').length
    await writeFile(join(h.support, 'Local', 'a.txt'), 'changed text')
    await w.call('transfers.restart', id, 'reload')
    await until(() => expect(transfers.prompts.map(p => p.kind)).toEqual(['text']))
    await until(() => expect(w.of('transfer.changed').filter(t => t.state === 'complete')).toHaveLength(2))
    expect(s.paths('/v/d/')).toHaveLength(before)
    expect([...s.nodes.values()].some(n => n.data.includes('changed text'))).toBe(false)
  })
})
