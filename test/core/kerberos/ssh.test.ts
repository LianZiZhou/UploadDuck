import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Credentials } from '../../../src/core/contracts/index.ts'
import * as environments from '../../../src/core/kerberos/environment.ts'
import { connectSsh } from '../../../src/protocols/sftp/connect.ts'
import { descriptors } from '../../../src/protocols/sftp/descriptor.ts'
import type { Transport } from '../../../src/protocols/sftp/transport.ts'
import { openChannel } from '../../../src/protocols/sftp/transport.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { freePort, peerInstalled, startPeer, temporaryFolder, testEnvironment } from './peer.ts'
import type { Peer } from './peer.ts'

/** Apache MINA SSHD with a keytab, and Apache Kerby as KDC. */
describe.skipIf(!peerInstalled)('SSH login with Kerberos', { timeout: 60_000 }, () => {
  const folder = temporaryFolder()
  const file = (name: string) => join(folder, name)
  const password = 'invented-quack'
  let peer: Peer
  let ports: { gssapi: number; both: number; unknown: number }
  let config: string[]

  /** Everything below the session sees only this folder. */
  function use(cache: string, lines = config): void {
    const environment = { ...environments.systemEnvironment(), ...testEnvironment(folder, lines, { KRB5CCNAME: file(cache) }) }
    vi.spyOn(environments, 'systemEnvironment').mockReturnValue(environment)
  }
  async function connect(port: number, o: { credentials?: Credentials; answers?: Credentials[]; options?: Record<string, string>; realm?: string } = {}) {
    const context = createTestContext({ credentials: { username: 'duck', ...o.credentials }, ...(o.answers && { answers: o.answers }), options: { 'ssh.config.file': file('none'), 'ssh.authentication.agent.enable': 'false', ...o.options } })
    const host = testHost(descriptors[0]!, { hostname: 'localhost', port, ...(o.realm && { kerberosRealm: o.realm }) })
    const info = () => context.lines.filter(l => l.kind === 'info').map(l => l.line)
    const transport = await connectSsh(host, descriptors[0]!, context).catch((e: unknown) => { throw Object.assign(e as Error, { info: info(), prompts: context.prompts }) })
    const user = await whoami(transport)
    await transport.close()
    return { context, user, info: info() }
  }
  async function whoami(transport: Transport): Promise<string> {
    const channel = await openChannel(transport, (client, callback) => client.exec('whoami', callback))
    let output = ''
    for await (const chunk of channel) output += String(chunk)
    return output.trim()
  }

  beforeAll(async () => {
    peer = await startPeer(folder)
    const kdc = await freePort()
    config = ['[libdefaults]', 'default_realm = QUACK.TEST', 'dns_lookup_kdc = false', 'dns_canonicalize_hostname = false', '[realms]', 'QUACK.TEST = {', `kdc = 127.0.0.1:${kdc}`, '}']
    await peer.run('kdc', 'QUACK.TEST', String(kdc), file('kdc'), 'both')
    for (const user of ['duck', 'goose']) {
      await peer.run('principal', 'QUACK.TEST', `${user}@QUACK.TEST`, password)
      await peer.run('kinit', 'QUACK.TEST', `${user}@QUACK.TEST`, password, file(user))
    }
    await peer.run('principal', 'QUACK.TEST', 'host/localhost@QUACK.TEST', 'key')
    await peer.run('keytab', 'QUACK.TEST', 'host/localhost@QUACK.TEST', file('keytab'))
    use('duck')
    await peer.run('configure', environments.systemEnvironment().variables.KRB5_CONFIG!)
    ports = { gssapi: await freePort(), both: await freePort(), unknown: 0 }
    await peer.run('ssh', String(ports.gssapi), 'host/localhost@QUACK.TEST', file('keytab'), folder, 'gssapi')
    await peer.run('ssh', String(ports.both), 'host/localhost@QUACK.TEST', file('keytab'), folder, 'gssapi,password')
  }, 60_000)
  afterAll(async () => {
    await peer?.close()
    vi.restoreAllMocks()
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  })

  it('logs in with the ticket and without any prompt', async () => {
    use('duck')
    for (const port of [ports.gssapi, ports.both]) {
      const { context, user, info } = await connect(port)
      expect(user).toBe('duck')
      expect(context.prompts).toEqual([])
      expect(info).toContain('Trying the Kerberos ticket of duck@QUACK.TEST')
    }
  })
  it('takes the realm of the bookmark', async () => {
    use('duck')
    expect((await connect(ports.gssapi, { realm: 'QUACK.TEST' })).user).toBe('duck')
  })
  it('goes on with the password when the ticket belongs to another user', async () => {
    use('goose')
    const { context, user, info } = await connect(ports.both, { answers: [{ password }] })
    expect(user).toBe('duck')
    expect(info).toContain('Trying the Kerberos ticket of goose@QUACK.TEST')
    expect(context.prompts).toHaveLength(1)
  })
  it('goes on with the password without a ticket and does not mention Kerberos', async () => {
    use('missing')
    const { context, user, info } = await connect(ports.both, { answers: [{ password }] })
    expect(user).toBe('duck')
    expect(context.prompts[0]!.reason).toBe('A password is required for duck.')
    expect(info.join()).not.toMatch(/kerberos/i)
  })
  it('goes on with the password when the KDC cannot be reached', async () => {
    use('duck-again', config.map(l => l.startsWith('kdc') ? 'kdc = tcp/127.0.0.1:1' : l))
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', password, file('duck-again'))
    const { context, user } = await connect(ports.both, { answers: [{ password }] })
    expect(user).toBe('duck')
    expect(context.prompts[0]!.reason).toMatch(/The Kerberos server of the realm QUACK.TEST does not answer/)
  })
  it('uses a saved password first', async () => {
    use('duck')
    // Also when a key is selected, here one that does not exist.
    for (const key of [{}, { identityFile: file('no-key') }]) expect((await connect(ports.both, { credentials: { password, ...key } })).info.join()).not.toMatch(/Kerberos/)
  })
  it('can be switched off', async () => {
    use('duck')
    const options = { 'ssh.authentication.gssapi.enable': 'false' }
    expect((await connect(ports.both, { answers: [{ password }], options })).info.join()).not.toMatch(/Kerberos/)
    await expect(connect(ports.gssapi, { options })).rejects.toMatchObject({ code: 'unsupported', prompts: [] })
  })
  it('explains what is missing when the server accepts nothing else', async () => {
    use('missing')
    await expect(connect(ports.gssapi)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringMatching(/Kerberos tickets? was found/) as string, prompts: [] })
  })
})
