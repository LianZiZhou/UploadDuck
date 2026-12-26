import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Credentials } from '../../../src/core/contracts/index.ts'
import { parseCache } from '../../../src/core/kerberos/ccache.ts'
import * as environments from '../../../src/core/kerberos/environment.ts'
import { createAppPaths, createPreferences } from '../../../src/core/preferences/index.ts'
import { connectSsh } from '../../../src/protocols/sftp/connect.ts'
import { descriptors } from '../../../src/protocols/sftp/descriptor.ts'
import type { Transport } from '../../../src/protocols/sftp/transport.ts'
import { openChannel } from '../../../src/protocols/sftp/transport.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { buildMitPrograms, canBuild } from './mit-programs.ts'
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
  function use(cache: string, lines = config, variables: Record<string, string> = {}): void {
    const environment = { ...environments.systemEnvironment(), ...testEnvironment(folder, lines, { KRB5CCNAME: file(cache), ...variables }) }
    vi.spyOn(environments, 'systemEnvironment').mockReturnValue(environment)
  }
  async function connect(port: number, o: { credentials?: Credentials; answers?: Credentials[]; options?: Record<string, string>; realm?: string; custom?: Record<string, string>; preferences?: Record<string, string> } = {}) {
    const context = createTestContext({ credentials: { username: 'duck', ...o.credentials }, ...(o.answers && { answers: o.answers }), options: { 'ssh.config.file': file('none'), 'ssh.authentication.agent.enable': 'false', ...o.options } })
    const host = testHost(descriptors[0]!, { hostname: 'localhost', port, ...(o.realm && { kerberosRealm: o.realm }), ...(o.custom && { custom: o.custom }) })
    // As in the application, where not every option may come from a bookmark.
    if (o.preferences || o.custom) context.options = createPreferences(createAppPaths({ support: file('support') }), { env: { 'ssh.config.file': file('none'), 'ssh.authentication.agent.enable': 'false', ...o.preferences } }).forHost(host, descriptors[0]!)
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
  it('reads the ticket from the file in the preferences, but never from one in a bookmark', async () => {
    use('goose')
    const cache = { 'ssh.authentication.gssapi.ticketcache': file('duck') }
    expect((await connect(ports.gssapi, { preferences: cache })).info).toContain('Trying the Kerberos ticket of duck@QUACK.TEST')
    use('duck')
    const foreign = { 'ssh.authentication.gssapi.ticketcache': file('goose') }
    expect((await connect(ports.gssapi, { custom: foreign })).info).toContain('Trying the Kerberos ticket of duck@QUACK.TEST')
  })
  it.runIf(canBuild)('uses the ticket of MIT Kerberos for Windows, with programs that only the preferences can name', async () => {
    const programs = buildMitPrograms(file('mit'))
    const ticket = parseCache(readFileSync(file('duck')), 'duck').credentials.find(c => c.server.name[0] === 'krbtgt')!
    programs.set(ticket)
    use('', config, { KRB5CCNAME: '', SystemRoot: process.env.SystemRoot!, USERPROFILE: folder })
    const directory = { 'ssh.authentication.gssapi.mit.directory': programs.folder }
    // Neither from a bookmark nor when it is switched off.
    await expect(connect(ports.gssapi, { custom: directory })).rejects.toMatchObject({ code: 'unsupported' })
    await expect(connect(ports.gssapi, { preferences: { ...directory, 'ssh.authentication.gssapi.mit': 'false' } })).rejects.toMatchObject({ code: 'unsupported' })
    expect(programs.calls()).toEqual([])
    const { context, info } = await connect(ports.gssapi, { preferences: directory })
    expect(info).toContain('Trying the Kerberos ticket of duck@QUACK.TEST')
    expect(context.prompts).toEqual([])
    expect(programs.calls().map(c => c[0])).toEqual(['klist', 'kcpytkt'])
  })
  it('takes the realm from an option of the bookmark or the preferences, after the one in the bookmark itself', async () => {
    use('duck')
    const other = { 'ssh.authentication.gssapi.realm': 'POND.TEST' }
    // The KDC has no trust with the other realm, so that the ticket is used for nothing.
    for (const o of [{ custom: other }, { preferences: other }]) await expect(connect(ports.gssapi, o)).rejects.toMatchObject({ info: expect.arrayContaining([expect.stringContaining('krbtgt/POND.TEST@QUACK.TEST')]) as string[] })
    expect((await connect(ports.gssapi, { custom: other, realm: 'QUACK.TEST' })).user).toBe('duck')
    expect((await connect(ports.gssapi, { custom: { 'ssh.authentication.gssapi.realm': 'QUACK.TEST' }, preferences: other })).user).toBe('duck')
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
