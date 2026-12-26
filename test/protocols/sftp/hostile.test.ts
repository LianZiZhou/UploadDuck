import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { duplexPair } from 'node:stream'
import ssh2 from 'ssh2'
import type { AuthContext, Connection, KeyboardAuthContext, PasswordAuthContext } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import type { Connector } from '../../../src/core/contracts/index.ts'
import { connectSsh } from '../../../src/protocols/sftp/connect.ts'
import { descriptors } from '../../../src/protocols/sftp/descriptor.ts'
import { UserAuth } from '../../../src/protocols/sftp/userauth.ts'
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

  it('never sends a login request before the handshake is complete', async () => {
    // Whatever leads there: the keys of this connection do not exist yet, so everything would go out in plain text.
    const [socket, peer] = duplexPair()
    const sent: Buffer[] = []
    peer.on('data', (data: Buffer) => sent.push(data))
    const client = new ssh2.Client()
    client.on('error', () => {}).connect({ sock: socket, username: '', readyTimeout: 0 } as never)
    const auth = new UserAuth(client)
    const outcome = await Promise.race([auth.password('plain-user', 'plain-secret').catch((e: unknown) => e), new Promise(r => setTimeout(r, 300, 'no answer'))])
    expect(Buffer.concat(sent).toString('latin1')).not.toMatch(/plain-(user|secret)/)
    expect(outcome).toMatchObject({ code: 'interoperability' })
    socket.destroy(); peer.destroy()
  })
  it('does not begin another key exchange while the host key question is open', async () => {
    const { NullDecipher } = createRequire(import.meta.url)('ssh2/lib/protocol/crypto.js') as { NullDecipher: new (sequence: number, onPayload: unknown) => unknown }
    const [socket, peer] = duplexPair()
    const sent: Buffer[] = []
    const write = socket.write.bind(socket)
    socket.write = ((data: Buffer, ...rest: []) => { sent.push(Buffer.from(data)); return write(data, ...rest) }) as typeof socket.write
    let protocol: { _kex: { finish(): void }; _decipher: { inSeqno: number }; _onPayload: unknown; rekey(): void } | undefined
    const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, () => {})
    server.on('connection', client => { protocol = (client.on('error', () => {}) as unknown as { _protocol: typeof protocol })._protocol })
    const question = Promise.withResolvers<boolean>()
    let questions = 0
    const context = sftpContext({ credentials: { username: 'plain-user', password: 'plain-secret' }, hostKeys: () => { questions++; return question.promise }, connector: { connect: async () => socket } as unknown as Connector })
    server.injectSocket(peer as never)
    const connecting = connectSsh(testHost(descriptors[0]!, {}), descriptors[0]!, context).catch((e: unknown) => e)
    await expect.poll(() => questions).toBe(1)
    // The server uses its new keys at once and still reads the plain text of the client.
    const { inSeqno } = protocol!._decipher
    protocol!._kex.finish()
    protocol!._decipher = new NullDecipher(inSeqno, protocol!._onPayload) as never
    protocol!.rekey()
    expect(await connecting).toMatchObject({ name: 'BackendError' })
    expect(questions).toBe(1)
    expect(Buffer.concat(sent).toString('latin1')).not.toMatch(/plain-(user|secret)/)
    question.resolve(true)
    socket.destroy(); peer.destroy()
  }, 8000)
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
  it('asks for the code whatever the server has refused before', async () => {
    // The account needs password and code. The password method is refused, however correct the password is.
    let attempts: string[] = []
    const port = await listen(context => {
      const refuse = () => context.reject(['password', 'keyboard-interactive'])
      if (context.method === 'password') { attempts.push(`password ${password(context)}`); return refuse() }
      if (context.method !== 'keyboard-interactive') return refuse()
      const keyboard = context as KeyboardAuthContext
      keyboard.prompt([{ prompt: 'Password: ', echo: false }], first => {
        attempts.push(`interactive ${first[0]}`)
        if (first[0] !== 'stored' || context.username !== 'user') return refuse()
        keyboard.prompt([{ prompt: 'Authentication code: ', echo: false }], second => { if (second[0] === '4711') context.accept(); else refuse() })
      })
    })
    const code = { answers: [{ password: '4711' }] }
    expect(await login(port, code)).toMatchObject({ error: undefined })
    // Another user of the same server with a wrong password.
    expect(await login(port, { credentials: { username: 'other', password: 'wrong' } })).toMatchObject({ error: { code: 'login-canceled' } })
    attempts = []
    const after = await login(port, code)
    expect([after.error, after.context.prompts.map(p => p.fields.password?.label), attempts]).toEqual([undefined, ['Authentication code'], ['interactive stored']])
    // The same user after a typing mistake.
    attempts = []
    const typo = await login(port, { credentials: { username: 'user', password: 'typo' }, answers: [{ password: 'stored' }, { password: '4711' }] })
    expect([typo.error, attempts]).toEqual([undefined, ['interactive typo', 'interactive stored']])
    attempts = []
    expect(await login(port, code)).toMatchObject({ error: undefined })
    expect(attempts).toEqual(['interactive stored'])
  })
  it('does not blame the password for a wrong code', async () => {
    const received: string[] = []
    const port = await listen(context => {
      if (context.method === 'password') received.push(password(context))
      if (context.method !== 'keyboard-interactive') return context.reject(['password', 'keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }, { prompt: 'Code: ', echo: false }], answers => { if (answers.join() === 'stored,4711') context.accept(); else context.reject(['password', 'keyboard-interactive']) })
    })
    const context = sftpContext({ credentials: { username: 'user', password: 'stored' }, answers: [{ password: '1' }, { password: '2' }, { password: '3' }, { password: 'stored' }, { password: '4711' }] })
    let rejected = 0
    context.login.rejected = async () => { rejected++ }
    await (await connectSsh(testHost(descriptors[0]!, { port }), descriptors[0]!, context)).close()
    // The password method could only have failed, too.
    expect([rejected, received]).toEqual([0, []])
  })
  it('asks for the code when the user prefers the password method', async () => {
    const port = await listen(context => {
      if (context.method !== 'keyboard-interactive') return context.reject(['password', 'keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }, { prompt: 'Code: ', echo: false }], answers => { if (answers.join() === 'stored,4711') context.accept(); else context.reject(['password', 'keyboard-interactive']) })
    })
    mkdirSync('.tmp/sftp', { recursive: true })
    const folder = mkdtempSync(resolve('.tmp/sftp/preferred-'))
    writeFileSync(join(folder, 'config'), 'PreferredAuthentications password,keyboard-interactive')
    const { context, error } = await login(port, { options: { 'ssh.config.file': join(folder, 'config') }, answers: [{ password: '4711' }] })
    rmSync(folder, { recursive: true })
    expect([error, context.prompts.map(p => p.fields.password?.label)]).toEqual([undefined, ['Code']])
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
  it('keeps the saved password when the server has another secret question', async () => {
    const port = await listen(context => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }, { prompt: 'Response: ', echo: false }], answers => { if (answers.join() === 'stored,4711') context.accept(); else context.reject() })
    })
    const { context, error } = await login(port, { answers: [{ password: '4711', save: true }] })
    expect(error).toBeUndefined()
    expect(context.saved[0]).toMatchObject({ password: 'stored' })
    expect(context.prompts[0]!.fields.save).toBeUndefined()
  })
  it('does not give an accepted password to the second factor', async () => {
    const received: string[] = []
    const port = await listen(context => {
      if (context.method === 'password') return context.reject(['keyboard-interactive'], true)
      if (context.method !== 'keyboard-interactive') return context.reject(['password'])
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Response: ', echo: false }], answers => { received.push(...answers); context.accept() })
    })
    const { context } = await login(port, { answers: [{ password: '4711' }] })
    expect(received).toEqual(['4711'])
    expect(context.saved[0]).toMatchObject({ password: 'stored' })
  })
  it('drops the saved password only when the server has refused it', async () => {
    for (const [methods, expected] of [[['publickey'], 0], [['password'], 1]] as const) {
      const port = await listen(context => context.reject([...methods]))
      const context = sftpContext({ credentials: { username: 'user', password: 'stored' } })
      let rejected = 0
      context.login.rejected = async () => { rejected++ }
      await expect(connectSsh(testHost(descriptors[0]!, { port }), descriptors[0]!, context)).rejects.toMatchObject({ code: 'login-canceled' })
      expect(rejected).toBe(expected)
    }
  })
  it('connects again when the server did not wait for the answer', async () => {
    let connections = 0
    const port = await listen((context, client) => {
      if (context.method !== 'keyboard-interactive') { connections++; return context.reject(['keyboard-interactive']) }
      ;(context as KeyboardAuthContext).prompt([{ prompt: 'Password: ', echo: false }], answers => { if (answers[0] === 'typed') context.accept(); else context.reject() })
      if (connections === 1) setTimeout(() => client.end(), 50)
    })
    const context = sftpContext({ credentials: { username: 'user' } })
    let questions = 0
    context.login.prompt = async () => { questions++; await new Promise(r => setTimeout(r, 300)); return { password: 'typed' } }
    await (await connectSsh(testHost(descriptors[0]!, { port }), descriptors[0]!, context)).close()
    expect([connections, questions]).toEqual([2, 1])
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
    expect(context.prompts[0]!.title).toBe('Log in to 127.0.0.1 as user')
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
