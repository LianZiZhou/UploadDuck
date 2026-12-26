import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { TransferPromptItem } from '../../../src/core/contracts/index.ts'
import type { PromptRequest } from '../../../src/shared/api.ts'
import { colonHex, shortName, validity } from '../../../src/ui/windows/shared/certificates.ts'
import { loginAnswer } from '../../../src/ui/windows/shared/loginAnswer.ts'
import { createPromptQueue, type PromptAnswer } from '../../../src/ui/windows/shared/promptQueue.ts'
import { buildTree, INCOMPLETE, partialFolders, setIncluded, visibleRows } from '../../../src/ui/windows/shared/promptTree.ts'

const confirm = (id: string): PromptRequest => ({ id, kind: 'confirm', title: id, message: '', ok: 'OK', cancel: 'Cancel' })
const oauth = (id: string): PromptRequest => ({ id, kind: 'oauth', provider: 'Dropbox', url: 'https://example.net' })
const settle = () => new Promise(r => setTimeout(r, 0))

describe('prompt queue', () => {
  function setup() {
    const shown = new Map<string, (answer: PromptAnswer) => void>()
    const answers = vi.fn()
    const queue = createPromptQueue((request, signal) => new Promise(resolve => {
      const close = (answer?: PromptAnswer) => { shown.delete(request.id); resolve(answer) }
      shown.set(request.id, close)
      signal.addEventListener('abort', () => close())
    }), answers)
    return { queue, shown, answers }
  }
  it('shows one prompt at a time and answers each once', async () => {
    const { queue, shown, answers } = setup()
    queue.add(confirm('a')); queue.add(confirm('b')); queue.add(confirm('a'))
    expect([...shown.keys()]).toEqual(['a'])
    shown.get('a')!({ ok: true })
    await settle()
    expect([...shown.keys()]).toEqual(['b'])
    shown.get('b')!({ ok: false })
    await settle()
    expect(answers.mock.calls).toEqual([['a', { ok: true }], ['b', { ok: false }]])
    expect(shown.size).toBe(0)
  })
  it('keeps the browser login from blocking the prompts it causes', async () => {
    const { queue, shown } = setup()
    queue.add(oauth('o')); queue.add(confirm('certificate'))
    expect([...shown.keys()]).toEqual(['o', 'certificate'])
  })
  it('removes withdrawn prompts without an answer', async () => {
    const { queue, shown, answers } = setup()
    queue.add(confirm('a')); queue.add(confirm('b')); queue.add(confirm('c'))
    queue.close('b'); queue.close('a')
    await settle()
    expect([...shown.keys()]).toEqual(['c'])
    queue.close('early'); queue.add(confirm('early'))
    queue.dispose()
    await settle()
    expect(shown.size).toBe(0)
    expect(answers).not.toHaveBeenCalled()
  })
})

describe('overwrite prompt', () => {
  it('knows the note of the engine about files that are not shown', () => {
    // The text is all that tells it apart from a warning about the file.
    expect(readFileSync('src/core/transfer/prompts.ts', 'utf8')).toContain(INCOMPLETE)
  })
})

describe('login answer', () => {
  const state = { username: ' alice ', password: 'secret', anonymous: false, identityFile: '', clientCertificate: '', save: true }
  it('contains only the fields that were asked for', () => {
    expect(loginAnswer({ username: { label: 'Username' }, password: { label: 'Password' }, save: true, identity: true }, state)).toEqual({ username: 'alice', password: 'secret', save: true })
    expect(loginAnswer({ username: { label: 'MFA', choices: [{ id: ' x', label: 'X' }] } }, { ...state, username: ' x' })).toEqual({ username: ' x' })
    expect(loginAnswer({ identity: true, certificate: true }, { ...state, identityFile: 'C:\\key', clientCertificate: 'C:\\c.p12' })).toEqual({ identityFile: 'C:\\key', clientCertificate: 'C:\\c.p12' })
  })
  it('drops a typed password for anonymous logins', () => {
    expect(loginAnswer({ username: { label: 'Username' }, password: { label: 'Password' }, anonymous: true, save: true }, { ...state, anonymous: true })).toEqual({ username: 'anonymous', anonymous: true })
  })
})

describe('transfer prompt tree', () => {
  const item = (id: string, parentId?: string, folder = false): TransferPromptItem => ({ id, name: id, folder, create: false, ...(parentId && { parentId }) })
  const tree = buildTree([item('root', undefined, true), item('a', 'root'), item('sub', 'root', true), item('b', 'sub'), item('c', 'sub'), item('orphan', 'gone')])
  it('flattens in display order and hides collapsed folders', () => {
    expect(visibleRows(tree, new Set()).map(r => `${r.level}${r.item.id}`)).toEqual(['0root', '1a', '1sub', '2b', '2c', '0orphan'])
    expect(visibleRows(tree, new Set(['sub'])).map(r => r.item.id)).toEqual(['root', 'a', 'sub', 'orphan'])
  })
  it('excludes folders with their contents', () => {
    const excluded = setIncluded(tree, new Set(), 'sub', false)
    expect([...excluded].sort()).toEqual(['b', 'c', 'sub'])
    expect([...partialFolders(tree, excluded)]).toEqual(['root'])
  })
  it('includes the parents of an included file, but not its siblings', () => {
    const excluded = setIncluded(tree, setIncluded(tree, new Set(), 'root', false), 'b', true)
    expect([...excluded].sort()).toEqual(['a', 'c'])
    expect([...partialFolders(tree, excluded)].sort()).toEqual(['root', 'sub'])
  })
})

describe('certificates', () => {
  it('finds a short name', () => {
    expect(shortName('CN=www.example.net, O=Example, C=CH')).toBe('www.example.net')
    expect(shortName('C=US\nO=Internet Security Research Group\nCN=ISRG Root X1')).toBe('ISRG Root X1')
    expect(shortName('O="Example, Inc.", C=US')).toBe('Example, Inc.')
    expect(shortName('something')).toBe('something')
  })
  it('reports the validity', () => {
    const c = { validFrom: 1000, validTo: 2000 }
    expect([500, 1500, 2500].map(now => validity(c, now).valid)).toEqual([false, true, false])
  })
  it('separates fingerprints', () => { expect(colonHex('ab01ff')).toBe('AB:01:FF'); expect(colonHex('AB:01')).toBe('AB:01'); expect(colonHex('123')).toBe('01:23') })
})
