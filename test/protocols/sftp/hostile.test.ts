import type { AddressInfo } from 'node:net'
import ssh2 from 'ssh2'
import type { AuthContext, Connection, KeyboardAuthContext, PasswordAuthContext } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { connectSsh } from '../../../src/protocols/sftp/connect.ts'
import { descriptors } from '../../../src/protocols/sftp/descriptor.ts'
import { testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { sftpContext } from './server.ts'

/** Servers that do what no ordinary one does. The server of ssh2 lets the test decide every answer. */
describe('login at misbehaving servers', () => {
  const servers: InstanceType<typeof ssh2.Server>[] = []
  const listen = async (onAuth: (context: AuthContext, client: Connection) => void, options: Partial<ConstructorParameters<typeof ssh2.Server>[0]> = {}) => {
    const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private], ...options }, client => {
      client.on('error', () => {}).on('authentication', context => onAuth(context, client))
    })
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    return (server.address() as AddressInfo).port
  }
  const login = async (port: number, options: TestContextOptions = {}, signal?: AbortSignal) => {
    const context = sftpContext({ credentials: { username: 'user', password: 'stored' }, ...options })
    const transport = await connectSsh(testHost(descriptors[0]!, { port }), descriptors[0]!, context, signal).catch((error: unknown) => ({ error }))
    if (!('error' in transport)) await transport.close()
    return { context, error: 'error' in transport ? transport.error : undefined }
  }
  const password = (context: AuthContext) => (context as PasswordAuthContext).password
  afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r)))) })

  it('answers while the server renews the session keys', async () => {
    const port = await listen((context, client) => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }], answers => { if (answers[0] === 'stored') context.accept(); else context.reject() })
      // The answer must not be sent in the middle of the key exchange.
      ;(client as unknown as { _protocol: { rekey(): void } })._protocol.rekey()
    })
    expect(await login(port)).toMatchObject({ error: undefined, context: { prompts: [] } })
  })
  it('sends the password once when the server never has enough', async () => {
    const received: string[] = []
    const port = await listen(context => {
      if (context.method === 'password' && received.push(password(context)) >= 5) return context.accept()
      context.reject(['password'], context.method === 'password')
    })
    expect(await login(port)).toMatchObject({ error: { code: 'login-canceled' } })
    expect(received).toEqual(['stored'])
  })
  it('does not try a refused password with another method', async () => {
    const received: string[] = []
    const check = (context: AuthContext, given: string | undefined) => { received.push(given ?? ''); if (given === 'typed') context.accept(); else context.reject(['password', 'keyboard-interactive']) }
    const port = await listen(context => {
      if (context.method === 'password') check(context, password(context))
      else if (context.method === 'keyboard-interactive') (context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }], answers => check(context, answers[0]))
      else context.reject(['password', 'keyboard-interactive'])
    })
    const { context, error } = await login(port, { answers: [{ password: 'typo' }, { password: 'typed' }] })
    expect(error).toBeUndefined()
    // Every wrong password counts once for the lock of the account.
    expect(received).toEqual(['stored', 'typo', 'typed'])
    expect(context.prompts.map(p => p.reason)).toEqual(['The login of user was rejected.', 'The login of user was rejected.'])
  })
  it('logs in when only one of two password methods works, without asking twice', async () => {
    for (const broken of ['password', 'keyboard-interactive']) {
      const port = await listen(context => {
        const check = (given: string | undefined) => { if (given === 'stored' && context.method !== broken) context.accept(); else context.reject(['password', 'keyboard-interactive']) }
        if (context.method === 'password') check(password(context))
        else if (context.method === 'keyboard-interactive') (context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }], answers => check(answers[0]))
        else context.reject(['password', 'keyboard-interactive'])
      })
      const first = await login(port, { answers: [{ password: 'stored' }] })
      expect(first.error).toBeUndefined()
      expect(first.context.prompts.length).toBeLessThanOrEqual(1)
      expect(await login(port)).toMatchObject({ error: undefined, context: { prompts: [] } })
    }
  })
  it('does not answer questions for a new password with the old one', async () => {
    const received: string[][] = []
    const port = await listen(context => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'New password: ', echo: false }, { prompt: 'Retype new password: ', echo: false }], answers => { received.push(answers); context.accept() })
    })
    const { context } = await login(port, { answers: [{ password: 'fresh' }, { password: 'fresh' }] })
    expect(received).toEqual([['fresh', 'fresh']])
    expect(context.saved[0]).toMatchObject({ password: 'fresh' })
  })
  it('ignores the address in a prompt for the password', async () => {
    const port = await listen(context => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Password for user@code.example.net:', echo: false }], answers => { if (answers[0] === 'stored') context.accept(); else context.reject() })
    })
    expect(await login(port)).toMatchObject({ error: undefined, context: { prompts: [] } })
  })
  it('shows that a question comes from the server', async () => {
    const port = await listen(context => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Passcode\x1b[2J:', echo: false }], 'Private key password protected', 'Enter the passphrase\x07 for the private key file C:\\id_rsa', () => context.accept())
    })
    const { context } = await login(port, { answers: [{ password: '1' }] })
    expect(context.prompts[0]!.title).toBe('Login user@127.0.0.1')
    expect(context.prompts[0]!.reason).toContain('Private key password protected')
    expect(JSON.stringify(context.prompts)).not.toMatch(/\\u00/)
  })
  it('passes on messages without a question', async () => {
    const port = await listen(context => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([], 'Two factor', 'Confirm the login on your phone', () => context.accept())
    })
    const { context } = await login(port)
    expect(context.lines).toContainEqual({ kind: 'response', line: 'Confirm the login on your phone' })
  })
  it('asks before it relies on SHA-1 host key signatures', async () => {
    const options = { hostKeys: [ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 }).private], algorithms: { serverHostKey: ['ssh-rsa' as const] } }
    let logins = 0
    const port = await listen(context => { logins++; context.accept() }, options)
    const declined = await login(port, { confirm: false })
    expect(declined).toMatchObject({ error: { code: 'interoperability' }, context: { confirms: [expect.stringContaining('outdated algorithms')] } })
    expect(logins).toBe(0)
    expect(await login(port)).toMatchObject({ error: undefined, context: { confirms: [expect.stringContaining('outdated algorithms')] } })
    expect(await login(port)).toMatchObject({ error: undefined, context: { confirms: [] } })
  })
  it('can be cancelled while a question about the algorithms is open', async () => {
    const port = await listen(context => context.accept(), { algorithms: { kex: ['diffie-hellman-group14-sha1'] } })
    const context = sftpContext({ credentials: { username: 'user', password: 'stored' } })
    context.login.confirm = () => new Promise(() => {})
    await expect(connectSsh(testHost(descriptors[0]!, { port }), descriptors[0]!, context, AbortSignal.timeout(500))).rejects.toMatchObject({ code: 'canceled' })
  }, 5000)
})
