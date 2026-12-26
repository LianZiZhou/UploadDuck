import { describe, expect, it } from 'vitest'
import type { Credentials, Host, LoginPrompt } from '../../../src/core/contracts/index.ts'
import { createLoginCallback } from '../../../src/core/auth/login.ts'
import { createTokenCache } from '../../../src/core/auth/tokens.ts'
import { testHost } from '../../support/context.ts'
import { memoryDescriptor as descriptor } from '../../support/memory.ts'
import type { PromptQuestion } from '../../../src/core/auth/prompts.ts'
import { testCredentials, testLogger, testPreferences, testPrompts } from './support.ts'
import type { TestPrompts } from './support.ts'

const host = testHost(descriptor, { username: 'joe' })
const prompt: LoginPrompt = { title: 'Login', reason: 'x', fields: { username: { label: 'Username' }, password: { label: 'Password', secret: true }, save: true } }
function setup(o: { answer?: Credentials | null; preferences?: Record<string, string>; initial?: { host: Host; credentials: Credentials } } = {}) {
  const credentials = testCredentials()
  const preferences = testPreferences(o.preferences)
  const log = testLogger()
  const prompts: TestPrompts = testPrompts({ login: async () => { await new Promise(r => setTimeout(r, 20)); return o.answer ?? null } })
  const tokens = createTokenCache({ credentials, preferences, log })
  const login = createLoginCallback({ credentials, prompts, preferences, tokens, log, ...(o.initial && { initial: o.initial }) })
  return { credentials, preferences, prompts, tokens, login, log }
}
const shown = (p: TestPrompts, i = 0) => (p.asked[i] as PromptQuestion<'login'>).prompt

describe('createLoginCallback', () => {
  it('combines the bookmark with stored credentials and does not offer rejected ones again', async () => {
    const { login, credentials } = setup()
    await credentials.save(host, descriptor, { password: 'old' })
    expect(await login.stored({ ...host, identityFile: '/key' }, descriptor)).toEqual({ username: 'joe', password: 'old', identityFile: '/key' })
    await login.rejected!(host, descriptor)
    expect(await login.stored(host, descriptor)).toEqual({ username: 'joe' })
  })
  it('deletes a rejected password only when another one works: the account may just be locked', async () => {
    const { login, credentials } = setup({ answer: { password: 'new' } })
    await credentials.save(host, descriptor, { password: 'right' })
    await login.stored(host, descriptor)
    await login.rejected!(host, descriptor)
    expect([...credentials.passwords.values()]).toEqual([{ password: 'right' }])
    await login.succeeded(host, descriptor, await login.prompt(host, descriptor, prompt))
    expect(credentials.passwords.size).toBe(0)
  })
  it('lets the window withdraw a login prompt', async () => {
    const { login, prompts } = setup({ answer: { password: 'new' } })
    const signals: unknown[] = []
    const { ask } = prompts
    prompts.ask = (q, signal) => { signals.push(signal); return ask(q, signal) }
    await login.prompt(host, descriptor, prompt)
    expect(signals).toEqual([undefined])
  })
  it('keeps entered passwords in memory and saves them only on request', async () => {
    for (const save of [false, true]) {
      const { login, credentials, prompts } = setup({ answer: { username: 'joe', password: 'new', save } })
      const entered = await login.prompt(host, descriptor, prompt)
      expect(shown(prompts).fields).toMatchObject({ username: { value: 'joe' }, save: true })
      expect(credentials.passwords.size).toBe(0)
      await login.succeeded(host, descriptor, entered)
      expect(credentials.passwords.size).toBe(save ? 1 : 0)
      expect(await login.stored(host, descriptor)).toMatchObject({ username: 'joe', password: 'new' })
    }
  })
  it('does not use the credential store when the keychain is disabled', async () => {
    const { login, credentials, prompts, tokens } = setup({ preferences: { 'connection.login.keychain': 'false' }, answer: { password: 'new', save: true } })
    await credentials.save(host, descriptor, { password: 'old' })
    expect(await login.stored(host, descriptor)).toEqual({ username: 'joe' })
    await login.succeeded(host, descriptor, await login.prompt(host, descriptor, prompt))
    expect(shown(prompts).fields.save).toBe(false)
    expect([...credentials.passwords.values()]).toEqual([{ password: 'old' }])
    await tokens.save(host, descriptor, { accessToken: 'a' })
    expect(credentials.tokens.size).toBe(0)
    expect(await tokens.load(host, descriptor)).toEqual({ accessToken: 'a' })
  })
  it('tries initial credentials first and leaves the store alone when they are wrong', async () => {
    const { login, credentials } = setup({ initial: { host, credentials: { username: 'joe', password: 'typed' } } })
    await credentials.save(host, descriptor, { password: 'saved' })
    expect(await login.stored(host, descriptor)).toMatchObject({ password: 'typed' })
    await login.rejected!(host, descriptor)
    expect(await login.stored(host, descriptor)).toMatchObject({ password: 'saved' })
  })
  it('shares one prompt between sessions that ask the same', async () => {
    const { login, prompts } = setup({ answer: { password: 'new' } })
    const answers = await Promise.all([1, 2, 3].map(() => login.prompt(host, descriptor, prompt)))
    expect(answers).toEqual(Array(3).fill({ username: 'joe', password: 'new', save: false }))
    expect(prompts.asked).toHaveLength(1)
  })
  it('passes choices through and does not touch the stored password then', async () => {
    const { login, credentials, prompts } = setup({ answer: { username: 'role-1', save: true } })
    await credentials.save(host, descriptor, { password: 'keep' })
    const choices = [{ id: 'role-1', label: 'Admin' }, { id: 'role-2', label: 'Reader' }]
    const answer = await login.prompt(host, descriptor, { title: 'Role', reason: '', fields: { username: { label: 'Role', choices }, save: true } })
    expect(shown(prompts).fields).toEqual({ username: { label: 'Role', choices }, save: false })
    expect(answer).toEqual({ username: 'role-1', save: false })
    await login.succeeded(host, descriptor, answer)
    expect(await login.stored(host, descriptor)).toMatchObject({ username: 'joe', password: 'keep' })
  })
  it('files tokens again under the user name found after the login', async () => {
    const { login, credentials } = setup()
    const unnamed = testHost(descriptor)
    await login.succeeded(unnamed, descriptor, { username: 'joe@example.com', oauth: { accessToken: 'a' } })
    expect(await credentials.loadTokens({ ...unnamed, username: 'joe@example.com' }, descriptor)).toEqual({ accessToken: 'a' })
  })
  it('logs in anonymously without the store and reports a dismissed prompt', async () => {
    const { login } = setup()
    expect(await login.stored(testHost(descriptor, { anonymous: true }), descriptor)).toEqual({ anonymous: true, username: 'anonymous' })
    await expect(login.prompt(host, descriptor, prompt)).rejects.toMatchObject({ code: 'login-canceled' })
  })
  it('remembers suppressed questions only when the user agreed', async () => {
    const { login, prompts, preferences } = setup()
    const ask = () => login.confirm('Unsecured', 'Go on?', { suppressKey: 'connection.unsecure.warning' })
    prompts.on.confirm = () => ({ ok: false, suppress: true })
    expect(await ask()).toBe(false)
    prompts.on.confirm = () => ({ ok: true, suppress: true })
    expect(await ask()).toBe(true)
    expect(await ask()).toBe(true)
    expect(prompts.asked).toHaveLength(2)
    expect(preferences.get('connection.unsecure.warning')).toBe('false')
  })
  it('goes on without the store when it fails', async () => {
    const { login, credentials, log } = setup()
    credentials.load = async () => { throw new Error('locked') }
    expect(await login.stored(host, descriptor)).toEqual({ username: 'joe' })
    expect(log.text()).toContain('locked')
  })
})
