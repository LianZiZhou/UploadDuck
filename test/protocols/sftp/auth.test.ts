import { execFileSync, spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { parsePrivateKey } from '../../../src/protocols/sftp/keys.ts'
import { string, uint32, uint8, WireReader } from '../../../src/protocols/sftp/wire.ts'
import type { TestContextOptions } from '../../support/context.ts'
import puttygen from './fixtures/puttygen.json' with { type: 'json' }
import { available, connect, sftpContext, sftpSession, sshKeygen, startServer, temporaryFolder } from './server.ts'
import type { ServerConfig, TestServer } from './server.ts'

describe.skipIf(!available || !sshKeygen)('SFTP authentication', () => {
  const folder = temporaryFolder('auth')
  const root = folder.path
  const servers: TestServer[] = []
  const serve = async (config: Partial<ServerConfig> = {}) => { const s = await startServer({ root, ...config }); servers.push(s); return s }
  const path = (name: string) => join(root, name)
  const keygen = (...args: string[]) => execFileSync(sshKeygen!, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const generate = (name: string, ...args: string[]) => { keygen('-q', '-f', path(name), ...args); return { file: path(name), line: readFileSync(path(name) + '.pub', 'utf8').trim() } }
  const configFile = (text: string) => { const file = path(`config-${randomUUID()}`); writeFileSync(file, text); return { 'ssh.config.file': file } }
  let ed25519: { file: string; line: string }
  let encrypted: { file: string; line: string }

  beforeAll(() => {
    ed25519 = generate('ed25519', '-t', 'ed25519', '-N', '')
    encrypted = generate('encrypted', '-t', 'ecdsa', '-N', 'open sesame')
  })
  afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.stop())) })
  afterAll(() => folder.remove())

  describe('password', () => {
    it('logs in and saves the credentials', async () => {
      const server = await serve({ banner: 'Welcome\r\nto \x1b[31mthe server' })
      const { session, context } = await connect(server.port)
      expect(session.connected).toBe(true)
      expect(context.saved).toEqual([expect.objectContaining({ username: 'user', password: 'secret' })])
      expect(context.prompts).toEqual([])
      expect(context.lines).toContainEqual({ kind: 'response', line: 'Welcome' })
      expect(context.lines).toContainEqual({ kind: 'response', line: 'to [31mthe server' })
      expect(JSON.stringify(context.lines)).not.toContain('secret')
      await session.close()
      await session.close()
      expect(session.connected).toBe(false)
    })
    it('asks for missing and rejected credentials', async () => {
      const server = await serve()
      const { session, context } = await connect(server.port, {}, { answers: [{ username: 'user', password: 'wrong' }, { username: 'user', password: 'secret', save: true }] })
      expect(context.prompts.map(p => [p.fields.username?.value, p.reason])).toEqual([[undefined, 'No login credentials could be found.'], ['user', 'The login of user was rejected.']])
      expect(context.saved).toEqual([expect.objectContaining({ username: 'user', password: 'secret', save: true })])
      await session.close()
    })
    it('asks for the password when only the user is known', async () => {
      const server = await serve()
      const { session, context } = await connect(server.port, { username: 'user' }, { answers: [{ username: 'user', password: 'secret' }] })
      expect(context.prompts.map(p => p.reason)).toEqual(['A password is required for user.'])
      expect(server.count('password')).toBe(1)
      await session.close()
    })
    it('ends when the prompt is dismissed', async () => {
      const server = await serve()
      await expect(connect(server.port, { username: 'user', password: 'wrong' })).rejects.toMatchObject({ code: 'login-canceled' })
    })
    it('can be cancelled while a prompt is open', async () => {
      const server = await serve({ steps: [['keyboard-interactive']], rounds: [{ prompts: [['Password: ', false]], answers: ['secret'] }] })
      for (const credentials of [{}, { username: 'user' }]) {
        const context = sftpContext({ credentials })
        const controller = new AbortController()
        context.login.prompt = () => { setTimeout(() => controller.abort(), 20); return new Promise(() => {}) }
        await expect(sftpSession(server.port, context).connect(controller.signal)).rejects.toMatchObject({ code: 'canceled' })
      }
      await expect.poll(() => server.count('disconnect')).toBe(1)
    })
    it('changes an expired password', async () => {
      const server = await serve({ expired: 'fresh' })
      const { session, context } = await connect(server.port, undefined, { answers: [{ password: 'fresh' }, { password: 'typo' }, {}, { password: 'fresh' }, { password: 'fresh', save: true }] })
      expect(context.prompts[0]).toMatchObject({ title: 'The password has expired', reason: 'Your password has expired' })
      expect(context.prompts.map(p => p.reason.split('\n')[0]).slice(2)).toEqual(['The passwords are different. Enter the new password again.', 'Enter a new password.', 'Enter a new password.'])
      expect(context.saved[0]).toMatchObject({ password: 'fresh', save: true })
      await session.close()
    })
    it('goes on with other methods after the password was changed', async () => {
      const server = await serve({ expired: 'fresh', steps: [['password'], ['keyboard-interactive']], rounds: [{ prompts: [['Code: ', false]], answers: ['7'] }] })
      const { session, context } = await connect(server.port, undefined, { answers: [{ password: 'fresh' }, { password: 'fresh' }, { password: '7' }] })
      expect(context.saved[0]).toMatchObject({ password: 'fresh' })
      await session.close()
    })
    it('needs no credentials for an open server', async () => {
      const server = await serve({ steps: [] })
      const { session, context } = await connect(server.port, { username: 'guest' })
      expect(context.prompts).toEqual([])
      await session.close()
    })
    it('reports unsupported login methods', async () => {
      const server = await serve({ steps: [['none-of-these']] })
      await expect(connect(server.port)).rejects.toMatchObject({ code: 'unsupported' })
    })
  })

  describe('keyboard-interactive', () => {
    const otp = { name: 'Two factor', instruction: 'Look at your phone', prompts: [['Verification code: ', false], ['Device: ', true]] as [string, boolean][], answers: ['123456', 'phone'] }
    it('answers the password itself and asks for codes', async () => {
      const server = await serve({ steps: [['keyboard-interactive']], rounds: [{ prompts: [['Password: ', false]], answers: ['secret'] }, otp, { prompts: [], answers: [] }] })
      const { session, context } = await connect(server.port, undefined, { answers: [{ password: '123456' }, { password: 'phone' }] })
      expect(context.prompts).toEqual([
        { title: 'Log in to 127.0.0.1 as user', reason: 'Two factor\nLook at your phone', fields: { password: { label: 'Verification code', secret: true } } },
        { title: 'Log in to 127.0.0.1 as user', reason: 'Two factor\nLook at your phone', fields: { password: { label: 'Device', secret: false } } },
      ])
      expect(context.saved[0]).toMatchObject({ username: 'user', password: 'secret' })
      await session.close()
    })
    it('asks for an unknown password and repeats after a mistake', async () => {
      const server = await serve({ steps: [['keyboard-interactive']], rounds: [{ prompts: [['Password: ', false]], answers: ['secret'] }] })
      const { session, context } = await connect(server.port, { username: 'user' }, { answers: [{ password: 'typo' }, { password: 'secret', save: true }] })
      expect(context.prompts).toHaveLength(2)
      expect(context.prompts[0]!.fields).toEqual({ password: { label: 'Password', secret: true }, save: true })
      expect(context.prompts[1]!.reason).toContain('Try again')
      expect(context.saved[0]).toMatchObject({ password: 'secret', save: true })
      expect(server.count('connect')).toBe(1)
      await session.close()
    })
    it('repeats a mistyped code with the same password', async () => {
      const server = await serve({ steps: [['keyboard-interactive']], rounds: [{ prompts: [['Password: ', false]], answers: ['secret'] }, { prompts: [['One-time code: ', false]], answers: ['42'] }] })
      const { session, context } = await connect(server.port, undefined, { answers: [{ password: '41' }, { password: '42' }] })
      expect(context.prompts).toHaveLength(2)
      await session.close()
    })
    it('follows a password and a key', async () => {
      const server = await serve({ steps: [['password'], ['publickey'], ['keyboard-interactive']], keys: [ed25519.line], rounds: [{ prompts: [['Token: ', false]], answers: ['99'] }] })
      const { session, context } = await connect(server.port, { username: 'user', password: 'secret', identityFile: ed25519.file }, { answers: [{ password: '99' }] })
      expect(server.events.filter(e => ['password', 'key', 'interactive'].includes(e.event)).map(e => e.event)).toEqual(['password', 'key', 'key', 'interactive'])
      expect(context.lines.map(l => l.line)).toContain('Further authentication is required: keyboard-interactive')
      await session.close()
    })
  })

  describe('keys', () => {
    it.each([['rsa', ['-t', 'rsa', '-b', '2048']], ['ecdsa', ['-t', 'ecdsa', '-b', '384']], ['ecdsa521', ['-t', 'ecdsa', '-b', '521', '-m', 'PEM']], ['ed25519-2', ['-t', 'ed25519']]] as const)('logs in with %s', async (name, args) => {
      const key = generate(`key-${name}`, ...args, '-N', '')
      const server = await serve({ steps: [['publickey']], keys: [key.line] })
      const { session, context } = await connect(server.port, { username: 'user', identityFile: key.file })
      if (name === 'rsa') expect(context.lines.some(l => l.line.includes('rsa-sha2-512'))).toBe(true)
      await session.close()
    })
    it('logs in with an encrypted PuTTY key', async () => {
      const { content, passphrase } = puttygen.keys.at(-1)!
      writeFileSync(path('key.ppk'), content)
      const server = await serve({ steps: [['publickey']], keys: ['ssh-rsa ' + parsePrivateKey(content)!.publicKey!.toString('base64')] })
      const { session, context } = await connect(server.port, { username: 'user', identityFile: path('key.ppk') }, { answers: [{ password: 'wrong' }, { password: passphrase, save: true }] })
      expect(context.prompts.map(p => p.title)).toEqual(['Private key password protected', 'Private key password protected'])
      expect(context.saved[0]).toMatchObject({ identityPassphrase: passphrase, save: true })
      await session.close()
    })
    it('uses a stored passphrase, and only for accepted keys', async () => {
      const accepting = await serve({ steps: [['publickey', 'password']], keys: [encrypted.line] })
      const first = await connect(accepting.port, { username: 'user', identityFile: encrypted.file, identityPassphrase: 'open sesame' })
      expect(first.context.prompts).toEqual([])
      const refusing = await serve({ steps: [['publickey', 'password']], keys: [ed25519.line] })
      const second = await connect(refusing.port, { username: 'user', identityFile: encrypted.file, password: 'secret' })
      expect(second.context.prompts).toEqual([])
      expect(refusing.events.filter(e => ['key', 'password'].includes(e.event)).map(e => e.event)).toEqual(['key', 'password'])
      await Promise.all([first.session.close(), second.session.close()])
    })
    it('asks before it signs with SHA-1', async () => {
      const key = generate('sha1', '-t', 'rsa', '-b', '2048', '-N', '')
      const server = await serve({ steps: [['publickey']], keys: [key.line], options: { signature_algs: ['ssh-rsa'] } })
      const declined = sftpContext({ credentials: { username: 'user', identityFile: key.file }, confirm: false })
      await expect(sftpSession(server.port, declined).connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(declined.prompts[0]!.reason).toContain('SHA-1')
      const { session, context } = await connect(server.port, { username: 'user', identityFile: key.file })
      expect(context.confirms).toHaveLength(1)
      await session.close()
    })
    it('uses the default keys only by option', async () => {
      const home = path('home')
      mkdirSync(join(home, '.ssh'), { recursive: true })
      copyFileSync(ed25519.file, join(home, '.ssh', 'id_ed25519'))
      const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
      const before = process.env[variable]
      process.env[variable] = home
      try {
        const server = await serve({ steps: [['publickey']], keys: [ed25519.line] })
        const without = sftpContext({ credentials: { username: 'user' } })
        await expect(sftpSession(server.port, without).connect()).rejects.toMatchObject({ code: 'login-canceled' })
        expect(server.count('key')).toBe(0)
        await (await connect(server.port, { username: 'user' }, { options: { 'ssh.authentication.publickey.default.enable': 'true' } })).session.close()
        expect(server.count('key')).toBe(2)
      } finally { process.env[variable] = before }
    })
    it('explains missing keys', async () => {
      const server = await serve({ steps: [['publickey', 'password']] })
      const context = sftpContext({ credentials: { username: 'user', identityFile: path('nowhere') } })
      await expect(sftpSession(server.port, context).connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(context.prompts[0]!.reason).toContain('nowhere does not exist')
    })
    it.each([['ed25519', []], ['rsa', ['-b', '2048']], ['ecdsa', []]] as const)('logs in with an %s certificate', async (type, args) => {
      const ca = existsSync(path('ca')) ? { line: readFileSync(path('ca.pub'), 'utf8') } : generate('ca', '-t', 'ed25519', '-N', '')
      const key = generate(`certified-${type}`, '-t', type, ...args, '-N', '')
      keygen('-q', '-s', path('ca'), '-I', 'id', '-n', 'user', key.file + '.pub')
      const server = await serve({ steps: [['publickey']], ca: [ca.line] })
      const { session } = await connect(server.port, { username: 'user', identityFile: key.file })
      expect(server.events).toContainEqual({ event: 'ca', ok: true })
      await session.close()
    })
    it('tries a known password before the keys, unless a key is selected', async () => {
      const server = await serve({ steps: [['publickey', 'password']], keys: [ed25519.line] })
      const byConfig = await connect(server.port, undefined, { options: configFile(`IdentityFile ${ed25519.file}`) })
      expect(server.count('key')).toBe(0)
      const selected = await connect(server.port, { username: 'user', password: 'secret', identityFile: ed25519.file })
      expect([server.count('password'), server.count('key')]).toEqual([1, 2])
      const preferred = await connect(server.port, undefined, { options: configFile(`IdentityFile ${ed25519.file}\nPreferredAuthentications publickey`) })
      expect(server.count('password')).toBe(1)
      await Promise.all([byConfig, selected, preferred].map(c => c.session.close()))
    })
  })

  const gitAgent = sshKeygen?.replace('ssh-keygen', 'ssh-agent')
  describe.skipIf(!gitAgent || !existsSync(gitAgent))('ssh-agent', () => {
    const environment = { ...process.env, PATH: join(sshKeygen!, '..') + (process.platform === 'win32' ? ';' : ':') + process.env.PATH, SSH_AUTH_SOCK: 'agent.sock' }
    let agent: ReturnType<typeof spawn>
    const names = ['agent-a', 'agent-b', 'agent-c']
    const lines: string[] = []
    const options = (extra = ''): TestContextOptions => ({ options: { ...configFile(`IdentityAgent ${path('agent.sock')}\n${extra}`), 'ssh.authentication.agent.enable': 'true' } })
    beforeAll(async () => {
      agent = spawn(gitAgent!, ['-D', '-a', 'agent.sock'], { cwd: root, env: environment, stdio: 'ignore' })
      await vi.waitFor(() => { if (!existsSync(path('agent.sock'))) throw new Error('The agent did not start') }, 5000)
      names.forEach((name, i) => {
        const key = generate(name, '-t', i === 1 ? 'rsa' : 'ed25519', '-N', '')
        lines.push(key.line)
        execFileSync(sshKeygen!.replace('ssh-keygen', 'ssh-add'), ['-q', name], { cwd: root, env: environment, stdio: 'pipe' })
        // Only the agent has the private key now.
        copyFileSync(key.file + '.pub', path(`${name}-only.pub`))
      })
    })
    afterAll(async () => { const ended = new Promise(r => agent.on('exit', r)); agent.kill(); await ended })

    it('offers all keys until one is accepted', async () => {
      const server = await serve({ steps: [['publickey']], keys: [lines[1]!] })
      const { session } = await connect(server.port, { username: 'user' }, options())
      expect(server.events.filter(e => e.event === 'key').map(e => e.ok)).toEqual([false, true, true])
      await session.close()
    })
    it('offers only the key named by a public key file', async () => {
      const server = await serve({ steps: [['publickey']], keys: [lines[2]!] })
      const { session } = await connect(server.port, { username: 'user', identityFile: path('agent-c-only.pub') }, options())
      expect(server.events.filter(e => e.event === 'key').map(e => e.ok)).toEqual([true, true])
      await session.close()
    })
    it('obeys IdentitiesOnly', async () => {
      const server = await serve({ steps: [['publickey']], keys: [lines[2]!] })
      const context = sftpContext({ credentials: { username: 'user' }, ...options(`IdentitiesOnly yes\nIdentityFile ${path('agent-a-only.pub')}`) })
      await expect(sftpSession(server.port, context).connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(server.events.filter(e => e.event === 'key').map(e => e.ok)).toEqual([false])
    })
    it('continues with a second factor after a key of the agent', async () => {
      const server = await serve({ steps: [['publickey'], ['keyboard-interactive']], keys: [lines[0]!], rounds: [{ prompts: [['Code: ', false]], answers: ['7'] }] })
      const { session } = await connect(server.port, { username: 'user' }, { ...options(), answers: [{ password: '7' }] })
      expect(server.count('key')).toBe(2)
      await session.close()
    })
    it('does not log in after too many keys, and says so', async () => {
      const server = await serve({ steps: [['publickey']], keys: [ed25519.line], options: { max_auth_tries: 2 } })
      const context = sftpContext({ credentials: { username: 'user' }, ...options() })
      await expect(sftpSession(server.port, context).connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(context.prompts[0]!.reason).toMatch(/Too many authentication failures/)
    })
  })

  it('logs in with a FIDO2 key of an agent', async () => {
    // Signature format of PROTOCOL.u2f in the OpenSSH sources; asyncssh verifies it.
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
    const type = 'sk-ssh-ed25519@openssh.com'
    const blob = Buffer.concat([string(type), string(raw), string('ssh:')])
    const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest()
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\uploadduck-${randomUUID()}` : path('sk.sock')
    const agent: Server = createServer(socket => socket.on('data', (data: Buffer) => {
      const message = new WireReader(new WireReader(data).string())
      const reply = (...parts: Buffer[]) => socket.write(string(Buffer.concat(parts)))
      if (message.uint8() === 11) return reply(uint8(12), uint32(1), string(blob), string('token'))
      expect(message.string().equals(blob)).toBe(true)
      const counter = Buffer.concat([uint8(1), uint32(5)]) // user presence
      const signature = sign(null, Buffer.concat([sha256('ssh:'), counter, sha256(message.string())]), privateKey)
      reply(uint8(14), string(Buffer.concat([string(type), string(signature), counter])))
    }))
    await new Promise<void>(r => agent.listen(pipe, r))
    const server = await serve({ steps: [['publickey']], keys: [`${type} ${blob.toString('base64')}`] })
    const { session } = await connect(server.port, { username: 'user' }, { options: { ...configFile(`IdentityAgent ${pipe.replaceAll('\\', '/')}`), 'ssh.authentication.agent.enable': 'true' } })
    expect(server.events).toContainEqual(expect.objectContaining({ event: 'key', ok: true, type }))
    await session.close()
    await new Promise(r => agent.close(r))
  })
})
