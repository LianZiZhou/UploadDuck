import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PromptRequest } from '../../src/shared/api.ts'
import { file, folder, startEngine, testHost, until } from './support.ts'
import type { Harness, TestServer, Window } from './support.ts'

let h: Harness, s: TestServer, w: Window
beforeEach(async () => { h = await startEngine(); s = h.server(); w = await h.connect() })
afterEach(() => h.dispose())
const passphrase = (value: string, save = false) => (p: PromptRequest) => { expect(p).toMatchObject({ kind: 'text', title: 'Unlock Vault', secret: true }); return { value, save } }
const names = async (window: Window, path: string) => (await window.call('browser.list', window.id, folder(path))).map(i => i.name).sort()
const marks = async (window: Window, path = '/') => Object.fromEntries((await window.call('browser.list', window.id, folder(path))).map(i => [i.name, i.attributes.custom?.vault]))
const secrets = () => [...h.credentials.secrets.values()]
/** A vault with one file, created and filled in `w`. */
async function vault(save = false): Promise<void> {
  await w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'correct', save })
  await w.call('files.mkdir', w.id, folder('/v'), 'inner')
  await w.call('files.touch', w.id, folder('/v/inner'), 'secret.txt')
}

it('creates a vault that is open at once', async () => {
  await vault()
  expect(await names(w, '/v')).toEqual(['inner'])
  expect(await marks(w)).toEqual({ v: 'unlocked' })
  expect(s.paths().some(p => p.includes('secret'))).toBe(false)
  expect(s.nodes.has('/v/vault.cryptomator')).toBe(true)
  expect(secrets()).toEqual([])
  await expect(w.call('files.mkvault', w.id, folder('/'), 'v', { passphrase: 'x' })).rejects.toMatchObject({ code: 'conflict' })
})

describe('opening a folder that is a vault', () => {
  beforeEach(async () => { await vault(); w = await h.connect() })

  it('asks for the passphrase until it is right', async () => {
    w.answer(passphrase('wrong'), passphrase('correct', true))
    expect(await names(w, '/v')).toEqual(['inner'])
    expect(await names(w, '/v/inner')).toEqual(['secret.txt'])
    expect(w.prompts).toHaveLength(2)
    expect(secrets()).toEqual(['correct'])
    expect(w.of('list.chunk').flatMap(c => c.items.map(i => i.name))).not.toContain('vault.cryptomator')
  })

  it('shows the encrypted files when the user declines, and does not ask again', async () => {
    w.answer(() => null)
    expect(await names(w, '/v')).toContain('vault.cryptomator')
    await w.call('browser.list', w.id, folder('/v'), { refresh: true })
    expect(w.prompts).toHaveLength(1)
    expect(await marks(w)).toEqual({ v: 'locked' })
    w.answer(passphrase('correct'))
    await w.call('files.unlockVault', w.id, folder('/v'))
    expect(await names(w, '/v')).toEqual(['inner'])
    expect(w.of('browser.reload').at(-1)!.directories).toEqual(['/', '/v'])
  })

  it('uses a saved passphrase, and asks when it is wrong', async () => {
    w.answer(passphrase('correct', true))
    await names(w, '/v')
    const second = await h.connect()
    expect(await names(second, '/v')).toEqual(['inner'])
    expect(second.prompts).toEqual([])
    for (const key of h.credentials.secrets.keys()) h.credentials.secrets.set(key, 'outdated')
    const third = await h.connect()
    third.answer(passphrase('correct'))
    expect(await names(third, '/v')).toEqual(['inner'])
  })

  it.each(['cryptomator.vault.autodetect', 'cryptomator.enable'])('does not ask with %s off', async key => {
    await h.preferences.set(key, 'false')
    expect(await names(w, '/v')).toContain('vault.cryptomator')
    expect(w.prompts).toEqual([])
  })

  it('reports a damaged vault and shows its files', async () => {
    s.put('/v/vault.cryptomator', 'garbage')
    w.answer(passphrase('correct'))
    expect(await names(w, '/v')).toContain('vault.cryptomator')
    expect(w.of('browser.error').length).toBe(1)
  })
})

it('locks a vault and leaves its folders', async () => {
  await vault()
  await w.call('browser.setWorkdir', w.id, folder('/v/inner'))
  await w.call('files.lockVault', w.id, folder('/v'))
  expect(w.of('browser.state').at(-1)!.workdir).toEqual(folder('/v'))
  expect(await names(w, '/v')).toContain('vault.cryptomator')
  expect(await marks(w)).toEqual({ v: 'locked' })
  expect(w.prompts).toEqual([])
})

it('encrypts what is moved into a vault and decrypts what leaves it', async () => {
  s.put('/plain/a.txt', 'clear text'); s.put('/plain/deep/b.txt', 'more')
  await vault()
  await w.call('files.move', w.id, [folder('/plain')], folder('/v'))
  expect(await names(w, '/v/plain')).toEqual(['a.txt', 'deep'])
  expect(s.nodes.has('/plain')).toBe(false)
  expect([...s.nodes.values()].some(n => n.data.includes('clear text'))).toBe(false)
  await w.call('files.copy', w.id, [file('/v/plain/a.txt')], folder('/'))
  expect(s.text('/a.txt')).toBe('clear text')
  expect((await w.call('browser.search', w.id, folder('/v'), 'b.txt')).map(i => i.path)).toEqual(['/v/plain/deep/b.txt'])
})

describe('moving or copying an unlocked vault', () => {
  const clear = (server = s) => [...server.nodes.values()].some(n => n.data.includes('clear text'))
  /** Object stores cannot move or copy folders in one call. */
  const stepwise = () => { s.adapt = f => ({ ...f, move: { ...f.move!, recursive: false }, copy: { ...f.copy!, recursive: false } }) }
  const decline = () => ({ ok: false }), agree = () => ({ ok: true })
  beforeEach(async () => {
    s.put('/a.txt', 'clear text')
    await vault()
    await w.call('files.move', w.id, [file('/a.txt')], folder('/v'))
    s.dir('/box')
    expect(clear()).toBe(false)
  })

  it.each([
    ['rename', () => w.call('files.rename', w.id, folder('/v'), 'v2')],
    ['move', () => w.call('files.move', w.id, [folder('/v')], folder('/box'))],
    ['copy', () => w.call('files.copy', w.id, [folder('/v')], folder('/box'))],
    ['duplicate', () => w.call('files.duplicate', w.id, folder('/v'), 'v2')],
  ])('never decrypts it without asking: %s', async (_name, run) => {
    stepwise()
    w.answer(decline)
    await expect(run()).rejects.toMatchObject({ code: 'canceled' })
    expect(w.prompts).toMatchObject([{ kind: 'confirm', browserId: w.id, message: expect.stringContaining('decrypted') }])
    expect(clear()).toBe(false)
    expect(await names(w, '/v')).toEqual(['a.txt', 'inner'])
  })

  it('asks for a folder that contains it, too', async () => {
    s.dir('/p')
    await w.call('files.mkvault', w.id, folder('/p'), 'v', { passphrase: 'correct' })
    await w.call('files.copy', w.id, [file('/v/a.txt')], folder('/p/v'))
    stepwise()
    w.answer(decline)
    await expect(w.call('files.move', w.id, [folder('/p')], folder('/box'))).rejects.toMatchObject({ code: 'canceled' })
    expect(clear()).toBe(false)
  })

  it('keeps a locked vault locked while it is copied', async () => {
    stepwise()
    await w.call('files.lockVault', w.id, folder('/v'))
    s.before = async op => { if (op === 'copy') await new Promise(r => setTimeout(r, 40)) }
    const copying = w.call('files.copy', w.id, [folder('/v')], folder('/box'))
    await until(() => expect(s.nodes.has('/box/v')).toBe(true))
    await expect(w.call('files.unlockVault', w.id, folder('/v'))).rejects.toMatchObject({ code: 'locked' })
    await copying
    s.before = undefined
    expect([w.prompts, clear()]).toEqual([[], false])
    w.answer(passphrase('correct'))
    await w.call('files.unlockVault', w.id, folder('/v'))
    expect(await names(w, '/v')).toEqual(['a.txt', 'inner'])
  })

  it('keeps a locked vault locked while a transfer reads it', async () => {
    await w.call('files.lockVault', w.id, folder('/v'))
    const other = await h.connect()
    h.server('two').dir('/box')
    s.before = async op => { if (op === 'read') await new Promise(r => setTimeout(r, 150)) }
    await w.call('transfers.add', { kind: 'copy', host: testHost(), targetHost: testHost({ hostname: 'two' }), exists: 'overwrite', roots: [{ remote: folder('/v'), target: folder('/box/v') }] }, w.id)
    await expect(w.call('files.unlockVault', w.id, folder('/v'))).rejects.toMatchObject({ code: 'locked' })
    // Another window has a connection and keys of its own.
    other.answer(passphrase('correct'))
    expect(await names(other, '/v')).toEqual(['a.txt', 'inner'])
    await until(() => expect(w.of('transfer.changed').at(-1)!.state).toBe('complete'))
    expect(clear(h.server('two'))).toBe(false)
    expect(h.server('two').nodes.has('/box/v/vault.cryptomator')).toBe(true)
    w.answer(passphrase('correct'))
    await w.call('files.unlockVault', w.id, folder('/v'))
  })

  it('decrypts it when the user agrees', async () => {
    stepwise()
    w.answer(agree)
    await w.call('files.rename', w.id, folder('/v'), 'v2')
    expect(s.text('/v2/a.txt')).toBe('clear text')
    expect(s.nodes.has('/v')).toBe(false)
  })

  it('moves a locked vault as it is, without a question', async () => {
    stepwise()
    await w.call('files.lockVault', w.id, folder('/v'))
    await w.call('files.rename', w.id, folder('/v'), 'v2')
    expect(w.prompts).toEqual([])
    expect(clear()).toBe(false)
    w.answer(passphrase('correct'))
    expect(await names(w, '/v2')).toEqual(['a.txt', 'inner'])
  })

  it('needs no question when the server moves it in one call', async () => {
    await w.call('files.rename', w.id, folder('/v'), 'v2')
    expect(w.prompts).toEqual([])
    expect(clear()).toBe(false)
    w.answer(passphrase('correct'))
    expect(await names(w, '/v2')).toEqual(['a.txt', 'inner'])
  })

  it('asks before it is copied to another server', async () => {
    h.server('two').dir('/box')
    const request = { kind: 'copy' as const, host: testHost(), targetHost: testHost({ hostname: 'two' }), exists: 'overwrite' as const, roots: [{ remote: folder('/v'), target: folder('/box/v') }] }
    w.answer(decline)
    await expect(w.call('transfers.add', request, w.id)).rejects.toMatchObject({ code: 'canceled' })
    expect(await w.call('transfers.list')).toEqual([])
    expect(clear(h.server('two'))).toBe(false)
    w.answer(agree)
    await w.call('transfers.add', request, w.id)
    await until(() => expect(h.server('two').text('/box/v/a.txt')).toBe('clear text'))
  })
})

it('forgets a vault that was deleted', async () => {
  await vault()
  await w.call('files.delete', w.id, [folder('/v')])
  expect(s.paths()).toEqual([])
  await w.call('files.mkdir', w.id, folder('/'), 'v')
  expect(await marks(w)).toEqual({ v: undefined })
})
