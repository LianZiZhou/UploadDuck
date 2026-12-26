import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BackendError } from '../../src/core/errors.ts'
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

it('leaves no half vault behind when its creation fails', async () => {
  let failed = false
  s.before = (op, path) => { if (op === 'write' && path === '/v/vault.cryptomator' && !failed) { failed = true; throw new BackendError('connection-lost') } }
  await expect(vault()).rejects.toMatchObject({ code: 'connection-lost' })
  expect(s.paths()).toEqual([])
  await vault()
  expect(await names(w, '/v')).toEqual(['inner'])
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

  it('offers to save the passphrase, selected as the preferences say, unless nothing is saved', async () => {
    const offers: unknown[] = []
    const decline = (p: PromptRequest) => { offers.push(p.kind === 'text' && [p.save, p.saveDefault]); return null }
    for (const [keychain, vaults] of [['true', 'false'], ['true', 'true'], ['false', 'true']] as const) {
      await w.call('prefs.set', 'connection.login.keychain', keychain)
      await w.call('prefs.set', 'cryptomator.vault.keychain', vaults)
      const window = await h.connect()
      window.answer(decline)
      await names(window, '/v')
    }
    expect(offers).toEqual([[true, false], [true, true], [undefined, undefined]])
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

it('encrypts what is moved into a vault and decrypts what leaves it, with the consent of the user', async () => {
  s.put('/plain/a.txt', 'clear text'); s.put('/plain/deep/b.txt', 'more'); s.dir('/out')
  await vault()
  await w.call('files.move', w.id, [folder('/plain')], folder('/v'))
  expect(await names(w, '/v/plain')).toEqual(['a.txt', 'deep'])
  expect(s.nodes.has('/plain')).toBe(false)
  expect([...s.nodes.values()].some(n => n.data.includes('clear text'))).toBe(false)
  expect(w.prompts).toEqual([])
  w.answer(() => ({ ok: false }))
  await expect(w.call('files.copy', w.id, [file('/v/plain/a.txt')], folder('/out'))).rejects.toMatchObject({ code: 'canceled' })
  // Once for the action, however many files there are.
  expect(w.prompts).toEqual([expect.objectContaining({ kind: 'confirm', ok: 'Store Decrypted', cautious: true, message: expect.stringContaining('a.txt') })])
  expect(w.prompts[0]).not.toHaveProperty('other')
  expect(s.paths('/out/')).toEqual([])
  w.answer(() => ({ ok: true }))
  await w.call('files.move', w.id, [file('/v/plain/a.txt'), folder('/v/plain/deep')], folder('/out'))
  expect([w.prompts.length, s.text('/out/a.txt'), s.text('/out/deep/b.txt')]).toEqual([2, 'clear text', 'more'])
  expect(await names(w, '/v/plain')).toEqual([])
})

it('finds files in a vault', async () => {
  await vault()
  expect((await w.call('browser.search', w.id, folder('/v'), 'secret')).map(i => i.path)).toEqual(['/v/inner/secret.txt'])
})

it('shows what can be read of a damaged vault and tells how much is missing', async () => {
  await vault()
  const stored = s.paths('/v/d/').find(p => p.endsWith('.c9r') && s.nodes.get(p)!.type === 'directory')!
  s.put(`${stored.slice(0, stored.lastIndexOf('/'))}/bm90IGEgbmFtZSBvZiB0aGlzIHZhdWx0.c9r`, 'garbage')
  expect(await w.call('browser.list', w.id, folder('/v'), { refresh: true })).toHaveLength(1)
  await until(() => expect(w.of('browser.message').at(-1)).toEqual({ browser: w.id, message: '1 item could not be read', busy: false }))
})

describe('moving or copying an unlocked vault', () => {
  const clear = (server = s) => [...server.nodes.values()].some(n => n.data.includes('clear text'))
  const tree = (root: string, server = s) => Object.fromEntries(server.paths(root + '/').filter(p => server.nodes.get(p)!.type === 'file').map(p => [p.slice(root.length), server.nodes.get(p)!.data.toString('base64')]))
  /** Object stores cannot move or copy folders in one call, some servers not even files. */
  const servers: Record<string, () => void> = {
    'file by file': () => { s.adapt = f => ({ ...f, move: { ...f.move!, recursive: false }, copy: { ...f.copy!, recursive: false } }) },
    'by copying': () => { s.adapt = ({ move: _, ...f }) => ({ ...f, copy: { ...f.copy!, recursive: false } }) },
    'through this computer': () => { s.adapt = ({ move: _, copy: _c, ...f }) => f; s.concurrent = false },
  }
  const stepwise = servers['file by file']!
  const keep = () => ({ ok: true }), decrypt = () => ({ ok: false, other: true }), decline = () => ({ ok: false })
  beforeEach(async () => {
    s.put('/a.txt', 'clear text')
    await vault()
    await w.call('files.move', w.id, [file('/a.txt')], folder('/v'))
    s.dir('/box')
    expect(clear()).toBe(false)
  })
  const opensAt = async (path: string) => {
    const other = await h.connect()
    other.answer(passphrase('correct'))
    expect(await names(other, path)).toEqual(['a.txt', 'inner'])
    expect(await names(other, path + '/inner')).toEqual(['secret.txt'])
  }

  describe.each(Object.entries(servers))('%s', (_name, prepare) => {
    it.each([
      ['rename', '/v2', () => w.call('files.rename', w.id, folder('/v'), 'v2')],
      ['move', '/box/v', () => w.call('files.move', w.id, [folder('/v')], folder('/box'))],
    ] as const)('keeps it encrypted without a question: %s', async (_how, target, run) => {
      const before = tree('/v')
      prepare()
      await run()
      expect(w.prompts).toEqual([])
      expect(tree(target)).toEqual(before)
      expect(s.nodes.has('/v')).toBe(false)
      expect(await marks(w, target === '/v2' ? '/' : '/box')).toMatchObject({ [target.slice(target.lastIndexOf('/') + 1)]: 'locked' })
      await opensAt(target)
    })
    it.each([
      ['copy', '/box/v', () => w.call('files.copy', w.id, [folder('/v')], folder('/box'))],
      ['duplicate', '/v2', () => w.call('files.duplicate', w.id, folder('/v'), 'v2')],
    ] as const)('asks whether a copy shall stay encrypted: %s', async (_how, target, run) => {
      const before = tree('/v')
      prepare()
      w.answer(decline)
      await expect(run()).rejects.toMatchObject({ code: 'canceled' })
      expect(w.prompts).toMatchObject([{ kind: 'confirm', browserId: w.id, ok: 'Keep Encrypted', other: 'Store Decrypted', cancel: 'Cancel' }])
      expect(w.prompts[0]).not.toHaveProperty('cautious')
      expect(s.nodes.has(target)).toBe(false)
      w.answer(keep)
      await run()
      expect([tree(target), tree('/v')]).toEqual([before, before])
      expect(await names(w, '/v')).toEqual(['a.txt', 'inner'])
      await opensAt(target)
    })
    it('decrypts a copy only when the user wants that', async () => {
      prepare()
      w.answer(decrypt)
      await w.call('files.duplicate', w.id, folder('/v'), 'v2')
      expect(s.text('/v2/a.txt')).toBe('clear text')
      expect(await names(w, '/v')).toEqual(['a.txt', 'inner'])
    })
  })

  it.each(Object.keys(servers))('moves a locked vault as it is, without a question: %s', async name => {
    const before = tree('/v')
    await w.call('files.lockVault', w.id, folder('/v'))
    servers[name]!()
    await w.call('files.rename', w.id, folder('/v'), 'v2')
    await w.call('files.move', w.id, [folder('/v2')], folder('/box'))
    expect(w.prompts).toEqual([])
    expect(tree('/box/v2')).toEqual(before)
    await opensAt('/box/v2')
  })

  it('takes the saved passphrase along', async () => {
    w.answer(passphrase('correct', true))
    await w.call('files.lockVault', w.id, folder('/v'))
    await w.call('files.unlockVault', w.id, folder('/v'))
    stepwise()
    await w.call('files.rename', w.id, folder('/v'), 'v2')
    expect([...h.credentials.secrets.keys()]).toEqual([expect.stringMatching(/v2$/)])
    expect(await names(w, '/v2')).toEqual(['a.txt', 'inner'])
    expect(w.prompts).toHaveLength(1)
  })

  it('asks for a folder that contains it, too', async () => {
    s.dir('/p')
    await w.call('files.mkvault', w.id, folder('/p'), 'v', { passphrase: 'correct' })
    await w.call('files.copy', w.id, [file('/v/a.txt')], folder('/p/v'))
    s.put('/p/plain.txt', 'plain')
    const before = tree('/p')
    stepwise()
    w.answer(decline, keep)
    await expect(w.call('files.move', w.id, [folder('/p')], folder('/box'))).rejects.toMatchObject({ code: 'canceled' })
    expect(tree('/p')).toEqual(before)
    await w.call('files.move', w.id, [folder('/p')], folder('/box'))
    expect(tree('/box/p')).toEqual(before)
  })

  it.each(['lock', 'unlock'])('stays encrypted when somebody changes its state half-way: %s', async change => {
    const before = tree('/v')
    stepwise()
    if (change === 'unlock') await w.call('files.lockVault', w.id, folder('/v')); else w.answer(keep)
    s.before = async op => { if (op === 'copy') await new Promise(r => setTimeout(r, 30)) }
    const copying = w.call('files.copy', w.id, [folder('/v')], folder('/box'))
    await until(() => expect(s.paths('/box/v/').length).toBeGreaterThan(2))
    if (change === 'unlock') { w.answer(passphrase('correct')); await w.call('files.unlockVault', w.id, folder('/v')) } else await w.call('files.lockVault', w.id, folder('/v'))
    await copying
    expect(tree('/box/v')).toEqual(before)
  })

  it('leaves the vault alone when a move out of it cannot be verified', async () => {
    s.adapt = ({ move: _, copy: _c, ...f }) => ({ ...f, write: async (t, c, o) => { const r = await f.write!(t, c, o); if (t.path.startsWith('/box/')) s.nodes.get(t.path)!.data = Buffer.from('clear'); return r } })
    w.answer(keep)
    await expect(w.call('files.move', w.id, [file('/v/a.txt')], folder('/box'))).rejects.toMatchObject({ code: 'interoperability' })
    expect(await names(w, '/v')).toEqual(['a.txt', 'inner'])
  })

  it('never deletes files of a vault that cannot be read', async () => {
    const known = new Set(s.paths('/v/d/'))
    await w.call('files.touch', w.id, folder('/v/inner'), 'new.txt')
    const stored = s.paths('/v/d/').find(p => !known.has(p))!
    s.put(`${stored.slice(0, stored.lastIndexOf('/'))}/bm90IGEgbmFtZSBvZiB0aGlzIHZhdWx0.c9r`, 'garbage')
    const before = tree('/v')
    w.answer(keep)
    await expect(w.call('files.move', w.id, [folder('/v/inner')], folder('/box'))).rejects.toMatchObject({ code: 'vault-failure' })
    expect(tree('/v')).toEqual(before)
  })

  it('does not put readable files into a locked vault', async () => {
    s.put('/plain.txt', 'clear text')
    await w.call('files.lockVault', w.id, folder('/v'))
    await expect(w.call('files.move', w.id, [file('/plain.txt')], folder('/v'))).rejects.toMatchObject({ code: 'vault-failure' })
    expect(s.text('/plain.txt')).toBe('clear text')
    expect(s.nodes.has('/v/plain.txt')).toBe(false)
  })

  it('lets the user repair a locked vault', async () => {
    await w.call('files.lockVault', w.id, folder('/v'))
    const key = s.text('/v/masterkey.cryptomator')!
    s.nodes.delete('/v/masterkey.cryptomator'); s.put('/backup/masterkey.cryptomator', key)
    await w.call('files.copy', w.id, [file('/backup/masterkey.cryptomator')], folder('/v'))
    expect(s.text('/v/masterkey.cryptomator')).toBe(key)
    const spare = s.paths('/v/masterkey').find(p => p.endsWith('.bkup'))!
    await w.call('files.rename', w.id, file(spare), 'masterkey.cryptomator.old')
    expect(s.nodes.has('/v/masterkey.cryptomator.old')).toBe(true)
  })

  it('keeps the vault locked at its place when a move fails', async () => {
    stepwise()
    s.before = (op, path) => { if (op === 'move' && path.startsWith('/v/')) throw new BackendError('access-denied') }
    await expect(w.call('files.rename', w.id, folder('/v'), 'v2')).rejects.toMatchObject({ code: 'access-denied' })
    s.before = undefined
    // Otherwise this file would be stored as it is.
    await expect(w.call('files.touch', w.id, folder('/v'), 'plain.txt')).rejects.toMatchObject({ code: 'vault-failure' })
    w.answer(passphrase('correct'))
    await w.call('files.unlockVault', w.id, folder('/v'))
    expect(await names(w, '/v')).toEqual(['a.txt', 'inner'])
  })

  it('never replaces a vault by something else', async () => {
    s.put('/box/v/x.txt', 'x')
    w.answer(keep)
    await expect(w.call('files.move', w.id, [folder('/box/v')], folder('/'))).rejects.toMatchObject({ code: 'conflict' })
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

  it('is not decrypted by another window that has it open', async () => {
    const locked = await h.connect()
    locked.answer(() => null)
    await names(locked, '/v')
    h.server('two').dir('/box')
    await locked.call('transfers.add', { kind: 'copy', host: testHost(), targetHost: testHost({ hostname: 'two' }), exists: 'overwrite', roots: [{ remote: folder('/v'), target: folder('/box/v') }] }, locked.id)
    await until(() => expect(locked.of('transfer.changed').at(-1)!.state).toBe('complete'))
    expect(tree('/box/v', h.server('two'))).toEqual(tree('/v'))
  })

  it('asks before it is copied to another server', async () => {
    const two = h.server('two')
    two.dir('/box')
    const request = (name: string) => ({ kind: 'copy' as const, host: testHost(), targetHost: testHost({ hostname: 'two' }), exists: 'overwrite' as const, roots: [{ remote: folder('/v'), target: folder('/box/' + name) }] })
    const run = async (name: string) => { const { id } = await w.call('transfers.add', request(name), w.id); await until(() => expect(w.of('transfer.changed').findLast(t => t.id === id)?.state).toBe('complete')); return id }
    w.answer(decline)
    await expect(w.call('transfers.add', request('v'), w.id)).rejects.toMatchObject({ code: 'canceled' })
    expect(await w.call('transfers.list')).toEqual([])
    w.answer(keep, decrypt)
    const id = await run('kept')
    expect(tree('/box/kept', two)).toEqual(tree('/v'))
    // It stays that way without another question.
    await w.call('transfers.restart', id, 'reload')
    await until(() => expect(w.of('transfer.changed').filter(t => t.id === id && t.state === 'complete').length).toBeGreaterThan(1))
    expect(clear(two)).toBe(false)
    expect(w.prompts).toHaveLength(2)
    await run('readable')
    expect(two.text('/box/readable/a.txt')).toBe('clear text')
  })
})

it('forgets a vault that was deleted', async () => {
  await vault()
  await w.call('files.delete', w.id, [folder('/v')])
  expect(s.paths()).toEqual([])
  await w.call('files.mkdir', w.id, folder('/'), 'v')
  expect(await marks(w)).toEqual({ v: undefined })
})
