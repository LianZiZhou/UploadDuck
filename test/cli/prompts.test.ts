import { describe, expect, it } from 'vitest'
import { createPrompts, createTransferPrompter, createVaultPrompts } from '../../src/cli/prompts.ts'
import type { PromptOptions } from '../../src/cli/prompts.ts'
import type { Terminal } from '../../src/cli/terminal.ts'
import type { Host, LoginPrompt, ProtocolDescriptor, TransferPromptItem, TransferSnapshot } from '../../src/core/contracts/index.ts'

/** A terminal whose user gives these answers; undefined ends the input. */
function setup(answers: (string | undefined)[] | 'nobody', o: Partial<PromptOptions> = {}) {
  const questions: { text: string; secret: boolean }[] = [], messages: string[] = []
  const left = answers === 'nobody' ? [] : [...answers]
  const terminal: Terminal = {
    interactive: answers !== 'nobody', live: false, print: async () => {}, name: t => t, status: () => {}, flush: async () => {},
    message: text => { messages.push(text) },
    async ask(text, { secret = false } = {}) {
      questions.push({ text, secret })
      if (!left.length) throw new Error(`Unexpected question: ${text}`)
      return left.shift()
    },
  }
  return { terminal, questions, messages, left, prompts: createPrompts({ terminal, assumeYes: false, syncDefault: () => 'upload', onRedirect: () => true, ...o }) }
}
const host: Host = { uuid: '1', protocol: 'ftp', hostname: 'example.net', port: 21 }
const descriptor = { name: 'FTP' } as ProtocolDescriptor
const login = (fields: LoginPrompt['fields'], h = host) => ({ kind: 'login' as const, host: h, descriptor, prompt: { title: 'Login', reason: 'No login credentials could be found', fields } })
const both = { username: { label: 'Username' }, password: { label: 'Password', secret: true } }

describe('login', () => {
  it('asks for user name and password, and whether to save them', async () => {
    const t = setup(['joe', 'secret', 'y'])
    expect(await t.prompts.ask(login({ ...both, save: true }))).toEqual({ username: 'joe', password: 'secret', save: true })
    expect(t.questions.map(q => q.secret)).toEqual([false, true, false])
  })
  it('does not save without agreement, nor ask when nothing can be saved', async () => {
    expect(await setup(['joe', 'secret', '']).prompts.ask(login({ ...both, save: true }))).toEqual({ username: 'joe', password: 'secret' })
    expect(await setup(['joe', 'secret']).prompts.ask(login(both))).toEqual({ username: 'joe', password: 'secret' })
  })
  it('takes the suggestion for an empty answer, and does not ask for a user name that is given', async () => {
    expect(await setup(['', 'x']).prompts.ask(login({ ...both, username: { label: 'User', value: 'me' } }))).toMatchObject({ username: 'me' })
    const t = setup(['x'])
    expect(await t.prompts.ask(login({ ...both, username: { label: 'User', value: 'joe' } }, { ...host, username: 'joe' }))).toEqual({ password: 'x' })
  })
  it('offers choices by number', async () => {
    const t = setup(['7', '2'])
    expect(await t.prompts.ask(login({ username: { label: 'Role', choices: [{ id: 'a', label: 'Admin' }, { id: 'r', label: 'Reader' }] } }))).toEqual({ username: 'r' })
    expect(t.messages.join()).toContain('2  Reader')
  })
  it('logs in anonymously', async () => { expect(await setup(['anonymous']).prompts.ask(login({ ...both, anonymous: true }))).toEqual({ username: 'anonymous', anonymous: true }) })
  it('takes a private key instead of a password', async () => { expect(await setup(['joe', '', ' ~/key ']).prompts.ask(login({ ...both, identity: true }))).toMatchObject({ identityFile: '~/key' }) })
  it('ends when the user ends the input', async () => { await expect(setup([undefined]).prompts.ask(login(both))).rejects.toMatchObject({ code: 'login-canceled' }) })
  it('names the options when nobody can answer', async () => { await expect(setup('nobody').prompts.ask(login(both))).rejects.toMatchObject({ code: 'login-failure', message: expect.stringContaining('UDUCK_PASSWORD') }) })
})

describe('trust', () => {
  const key = { kind: 'host-key' as const, hostname: 'h', port: 22, type: 'ssh-ed25519', fingerprint: 'SHA256:x', changed: false }
  const certificate = { kind: 'certificate' as const, hostname: 'h', reason: 'The certificate has expired.', chain: [] }
  it('remembers a new host key, but never accepts a changed one with --assumeyes', async () => {
    expect(await setup('nobody', { assumeYes: true }).prompts.ask(key)).toEqual({ accept: true, always: true })
    expect(await setup('nobody', { assumeYes: true }).prompts.ask({ ...key, changed: true })).toEqual({ accept: false, always: false })
    // Somebody who can answer is asked in spite of the option.
    expect(await setup(['y'], { assumeYes: true }).prompts.ask({ ...key, changed: true })).toEqual({ accept: false, always: false })
    expect(await setup(['replace'], { assumeYes: true }).prompts.ask({ ...key, changed: true })).toEqual({ accept: true, always: true })
  })
  it('treats a certificate that has replaced an accepted one like a changed host key', async () => {
    const changed = { ...certificate, changed: true }
    for (const assumeYes of [false, true]) {
      const t = setup('nobody', { assumeYes })
      expect(await t.prompts.ask(changed)).toEqual({ accept: false, always: false })
      expect(t.messages.join('\n')).toMatch(/HAS CHANGED[\s\S]*has expired[\s\S]*refused/)
    }
    expect(await setup(['y'], { assumeYes: true }).prompts.ask(changed)).toEqual({ accept: false, always: false })
    expect(await setup(['replace']).prompts.ask(changed)).toEqual({ accept: true, always: true })
  })
  it('accepts for this run or for good', async () => {
    expect(await setup(['o']).prompts.ask(key)).toEqual({ accept: true, always: false })
    expect(await setup(['what', 'y']).prompts.ask(certificate)).toEqual({ accept: true, always: true })
    expect(await setup(['']).prompts.ask(certificate)).toEqual({ accept: false, always: false })
  })
  it('accepts an invalid certificate with --assumeyes for this run only, and says so', async () => {
    const t = setup('nobody', { assumeYes: true })
    expect(await t.prompts.ask(certificate)).toEqual({ accept: true, always: false })
    expect(t.messages.join('\n')).toMatch(/has expired[\s\S]*may not be the one/)
    expect(await setup('nobody').prompts.ask(certificate)).toEqual({ accept: false, always: false })
  })
})

it('agrees to other questions only when told to', async () => {
  const question = { kind: 'confirm' as const, title: 'Unsecured connection', message: 'Continue?', ok: 'Continue', cancel: 'Cancel', suppressKey: 'connection.unsecure.warning' }
  expect(await setup('nobody', { assumeYes: true }).prompts.ask(question)).toEqual({ ok: true })
  expect(await setup(['yes']).prompts.ask(question)).toEqual({ ok: true })
  expect(await setup(['']).prompts.ask(question)).toEqual({ ok: false })
  await expect(setup('nobody').prompts.ask(question)).rejects.toMatchObject({ code: 'login-canceled', message: expect.stringMatching(/--assumeyes.*connection\.unsecure\.warning/) })
})

it('leaves cautious questions to people', async () => {
  const question = { kind: 'confirm' as const, title: 'Send key', message: 'Send it?', ok: 'Send', cancel: 'Cancel', cautious: true }
  for (const assumeYes of [false, true]) await expect(setup('nobody', { assumeYes }).prompts.ask(question)).rejects.toMatchObject({ code: 'canceled' })
  expect(await setup([''], { assumeYes: true }).prompts.ask(question)).toEqual({ ok: false })
  expect(await setup(['y'], { assumeYes: true }).prompts.ask(question)).toEqual({ ok: true })
})

it('offers a third answer', async () => {
  const question = { kind: 'confirm' as const, title: 'T', message: 'M', ok: 'Keep Encrypted', cancel: 'Cancel', other: 'Store Decrypted' }
  expect(await setup(['1']).prompts.ask(question)).toEqual({ ok: true })
  expect(await setup(['2']).prompts.ask(question)).toEqual({ ok: false, other: true })
  expect(await setup(['3']).prompts.ask(question)).toEqual({ ok: false })
  // The first answer is the safe one: for Enter, for --assumeyes and when nobody can be asked.
  expect(await setup(['']).prompts.ask(question)).toEqual({ ok: true })
  for (const assumeYes of [false, true]) {
    const t = setup('nobody', { assumeYes })
    expect(await t.prompts.ask(question)).toEqual({ ok: true })
    expect(t.messages.join()).toContain('Chosen: Keep Encrypted')
  }
  expect(await setup(['']).prompts.ask({ ...question, cautious: true })).toEqual({ ok: false })
})

it('repeats a passphrase that has to be confirmed', async () => {
  const t = setup(['one', 'two', 'three', 'three'])
  expect(await t.prompts.ask({ kind: 'text', title: 'T', message: 'M', secret: true, confirmSecret: true })).toEqual({ value: 'three', save: false })
  expect(t.questions.every(q => q.secret)).toBe(true)
})

it('uses the passphrase of the environment once', async () => {
  const question = { kind: 'text' as const, title: 'Unlock Vault', message: 'Provide your passphrase', secret: true }
  const t = setup(['typed'])
  const vault = createVaultPrompts(t.prompts, t.terminal, 'from environment')
  expect(await vault.ask(question)).toEqual({ value: 'from environment', save: false })
  expect(await vault.ask(question)).toEqual({ value: 'typed', save: false })
  const nobody = setup('nobody')
  await expect(createVaultPrompts(nobody.prompts, nobody.terminal, undefined).ask(question)).rejects.toMatchObject({ code: 'vault-failure', message: expect.stringContaining('UDUCK_VAULT_PASSPHRASE') })
})

describe('oauth', () => {
  const question = (redirect: string) => ({ kind: 'oauth' as const, provider: 'P', url: `https://login.example/authorize?redirect_uri=${encodeURIComponent(redirect)}` })
  it('shows the address and waits until the login is over', async () => {
    const t = setup([]), done = new AbortController()
    const waiting = t.prompts.ask(question('http://127.0.0.1:1234/callback'), done.signal)
    done.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'canceled' })
    expect(t.messages.join()).toContain('https://login.example/authorize')
  })
  it('lets the user paste an address that only the desktop application would receive', async () => {
    const received: string[] = [], done = new AbortController()
    const t = setup(['nonsense', ' x-uploadduck-action:oauth?code=1 '], { onRedirect: url => { received.push(url); return url.startsWith('x-') } })
    const waiting = t.prompts.ask(question('x-uploadduck-action:oauth'), done.signal)
    await expect.poll(() => received).toEqual(['nonsense', 'x-uploadduck-action:oauth?code=1'])
    done.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'canceled' })
  })
})

describe('transfers', () => {
  const items: TransferPromptItem[] = [
    { id: '0', name: 'dir', folder: true, create: false }, { id: '0/a', name: 'a\u001b[31m', folder: false, create: false, local: { size: 1 }, remote: { size: 2048 } }, { id: '0/b', name: 'b', folder: false, create: true },
  ]
  const transfer = {} as TransferSnapshot
  const log = { debug() {}, info() {}, warn() {}, error() {} }
  it('lists existing files and takes the choice by letter or name', async () => {
    const t = setup(['RESUME'])
    expect(await t.prompts.ask({ kind: 'exists', transfer, items })).toEqual({ action: 'resume', excluded: [] })
    expect(t.messages[0]).toBe('This file already exists at the target:\n  a\\u001b[31m (local 1 byte, remote 2.0 KB)')
  })
  it('cancels without an answer', async () => {
    expect(await setup('nobody').prompts.ask({ kind: 'exists', transfer, items })).toEqual({ action: 'cancel', excluded: [] })
    expect(await setup('nobody').prompts.ask({ kind: 'sync', transfer, items: { download: [], upload: [], mirror: [] } })).toEqual({ action: 'cancel', excluded: [] })
  })
  it('overwrites with --assumeyes, unless the user has chosen to cancel', async () => {
    const t = setup('nobody', { assumeYes: true })
    const prompter = (cancelExisting: boolean) => createTransferPrompter({ prompts: t.prompts, terminal: t.terminal, log, cancelExisting })
    expect((await prompter(false).exists(transfer, items)).action).toBe('overwrite')
    expect((await prompter(true).exists(transfer, items)).action).toBe('cancel')
    expect((await prompter(false).sync(transfer, () => [])).action).toBe('upload')
  })
})
