import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { delimiter, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Credentials } from '../../../src/core/contracts/index.ts'
import * as environments from '../../../src/core/kerberos/environment.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { descriptors } from '../../../src/protocols/webdav/descriptor.ts'
import { protocol } from '../../../src/protocols/webdav/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { freePort, java, peerInstalled, startPeer, temporaryFolder, testEnvironment } from './peer.ts'
import type { Peer } from './peer.ts'

const tomcat = resolve('.tools/tomcat/apache-tomcat-11.0.30')
const tomcatInstalled = existsSync(join(tomcat, 'bin/bootstrap.jar'))
if (peerInstalled && !tomcatInstalled) console.warn('Apache Tomcat is missing in .tools/tomcat: the test of its Kerberos login is skipped')

/** The WebDAV servlet of Apache Tomcat behind its own SPNEGO login, and Apache Kerby as KDC. */
describe.skipIf(!peerInstalled)('WebDAV login with Kerberos', { timeout: 60_000 }, () => {
  const folder = temporaryFolder()
  const file = (name: string) => join(folder, name).replaceAll('\\', '/')
  const descriptor = descriptors.find(d => !d.secure)!
  let peer: Peer
  let config: string[]
  let port: number
  let server: ChildProcess | undefined
  let output = ''

  function use(cache: string, lines = config): void {
    const environment = { ...environments.systemEnvironment(), ...testEnvironment(folder, lines, { KRB5CCNAME: file(cache) }) }
    vi.spyOn(environments, 'systemEnvironment').mockReturnValue(environment)
  }
  async function connect(to: number, o: { credentials?: Credentials; answers?: Credentials[]; options?: Record<string, string>; username?: string; path?: string; signal?: AbortSignal; rejected?: () => Promise<void> } = {}) {
    const context = createTestContext({ credentials: o.credentials ?? {}, ...(o.answers && { answers: o.answers }), ...(o.options && { options: o.options }) })
    if (o.rejected) context.login.rejected = o.rejected
    const session = protocol.createSession(testHost(descriptor, { hostname: 'localhost', port: to, ...(o.username && { username: o.username }), ...(o.path && { defaultPath: o.path }) }), descriptor, context)
    await session.connect(o.signal)
    return { session, context }
  }

  beforeAll(async () => {
    peer = await startPeer(folder)
    const kdc = await freePort()
    config = ['[libdefaults]', 'default_realm = QUACK.TEST', 'dns_lookup_kdc = false', '[realms]', 'QUACK.TEST = {', `kdc = 127.0.0.1:${kdc}`, '}']
    await peer.run('kdc', 'QUACK.TEST', String(kdc), file('kdc'), 'both')
    await peer.run('principal', 'QUACK.TEST', 'duck@QUACK.TEST', 'invented-quack')
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', 'invented-quack', file('duck'))
    await peer.run('principal', 'QUACK.TEST', 'HTTP/localhost@QUACK.TEST', 'key')
    await peer.run('keytab', 'QUACK.TEST', 'HTTP/localhost@QUACK.TEST', file('keytab'))
    use('duck')
    await peer.run('configure', environments.systemEnvironment().variables.KRB5_CONFIG!)
    await peer.run('service', file('keytab'))
    if (!tomcatInstalled) return
    port = await freePort()
    for (const f of ['conf', 'logs', 'temp', 'work', 'webapps', 'files/WEB-INF']) mkdirSync(file(f), { recursive: true })
    writeFileSync(file('conf/server.xml'), `<Server port="-1"><Service name="Catalina"><Connector address="127.0.0.1" port="${port}" protocol="HTTP/1.1"/>
      <Engine name="Catalina" defaultHost="localhost"><Realm className="org.apache.catalina.realm.MemoryRealm" pathname="${file('conf/users.xml')}"/>
      <Host name="localhost" appBase="webapps" autoDeploy="false"><Context path="" docBase="${file('files')}"/></Host></Engine></Service></Server>`)
    writeFileSync(file('conf/users.xml'), '<tomcat-users><user username="duck" password="never-used" roles="user"/></tomcat-users>')
    writeFileSync(file('files/WEB-INF/web.xml'), `<web-app xmlns="https://jakarta.ee/xml/ns/jakartaee" version="6.0">
      <servlet><servlet-name>dav</servlet-name><servlet-class>org.apache.catalina.servlets.WebdavServlet</servlet-class><init-param><param-name>readonly</param-name><param-value>false</param-value></init-param><init-param><param-name>listings</param-name><param-value>true</param-value></init-param></servlet>
      <servlet-mapping><servlet-name>dav</servlet-name><url-pattern>/*</url-pattern></servlet-mapping>
      <security-constraint><web-resource-collection><web-resource-name>all</web-resource-name><url-pattern>/*</url-pattern></web-resource-collection><auth-constraint><role-name>user</role-name></auth-constraint></security-constraint>
      <login-config><auth-method>SPNEGO</auth-method></login-config><security-role><role-name>user</role-name></security-role></web-app>`)
    writeFileSync(file('jaas.conf'), `com.sun.security.jgss.krb5.accept { com.sun.security.auth.module.Krb5LoginModule required doNotPrompt=true principal="HTTP/localhost@QUACK.TEST" useKeyTab=true keyTab="${file('keytab')}" storeKey=true isInitiator=false; };`)
    server = spawn(java!, [
      '-XX:-UsePerfData', `-Djava.security.krb5.conf=${environments.systemEnvironment().variables.KRB5_CONFIG}`, `-Djava.security.auth.login.config=${file('jaas.conf')}`, `-Dcatalina.home=${tomcat}`, `-Dcatalina.base=${file('')}`, `-Djava.io.tmpdir=${file('temp')}`,
      '-cp', [join(tomcat, 'bin/bootstrap.jar'), join(tomcat, 'bin/tomcat-juli.jar')].join(delimiter), 'org.apache.catalina.startup.Bootstrap', 'start',
    ], { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    for (const s of [server.stdout!, server.stderr!]) s.on('data', d => { output += d })
    await vi.waitFor(async () => { const r = await fetch(`http://localhost:${port}/`); expect(r.status).toBe(401) }, { timeout: 40_000, interval: 200 }).catch((e: unknown) => { throw new Error(`Tomcat does not start: ${output.slice(-3000)}`, { cause: e }) })
  }, 60_000)
  afterAll(async () => {
    if (server) await new Promise(done => { server!.once('close', done); server!.kill() })
    await peer?.close()
    vi.restoreAllMocks()
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  })

  it.runIf(tomcatInstalled)('works on Apache Tomcat with the ticket only', async () => {
    use('duck')
    const { session, context } = await connect(port)
    const { features } = session
    const content = Buffer.alloc(300_000, 'quack ')
    await features.mkdir!({ path: '/folder', type: 'directory' })
    // A stream that cannot be read twice.
    await features.write!({ path: '/folder/a.bin', type: 'file' }, Readable.from([content.subarray(0, 1000), content.subarray(1000)]), { size: content.length })
    expect(readFileSync(file('files/folder/a.bin'))).toEqual(content)
    const [names, copies] = await Promise.all([
      (async () => { const all = []; for await (const items of features.list({ path: '/folder', type: 'directory' })) all.push(...items.map(i => i.name)); return all })(),
      Promise.all(Array.from({ length: 8 }, async () => readAll(await features.read({ path: '/folder/a.bin', type: 'file' })))),
    ])
    expect(names).toEqual(['a.bin'])
    for (const copy of copies) expect(copy).toEqual(content)
    await features.delete!.run([{ path: '/folder', type: 'directory' }])
    await session.close()
    expect(context.prompts).toEqual([])
    const lines = context.lines.map(l => l.line)
    expect(lines).toContain('Trying the Kerberos ticket of duck@QUACK.TEST')
    expect(lines.filter(l => /Negotiate [A-Za-z0-9+/]{8}/.test(l))).toEqual([])
  })
  it.runIf(tomcatInstalled)('does not ask for a password although the bookmark has a user name', async () => {
    use('duck')
    const { session, context } = await connect(port, { credentials: { username: 'duck' } })
    expect(context.prompts).toEqual([])
    await session.close()
  })

  it.runIf(tomcatInstalled)('checks each proof against its own request, also when the start folder is missing', async () => {
    use('duck')
    writeFileSync(file('files/b.txt'), 'quack')
    const { session } = await connect(port, { path: '/missing' })
    const reads = await Promise.all(Array.from({ length: 12 }, async () => String(await readAll(await session.features.read({ path: '/b.txt', type: 'file' })))))
    expect(new Set(reads)).toEqual(new Set(['quack']))
    await session.close()
  })

  const FOLDER = '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>'
  let contexts = 0
  /** Verifies tickets with the JDK. `handle` decides on each request; `proof` may change the answer of the JDK. */
  async function kerberosServer(o: { schemes?: string[]; open?: (method: string) => boolean; hold?: (method: string) => Promise<void>; proof?: (token: string) => string }, run: (port: number, seen: string[]) => Promise<void>): Promise<void> {
    const seen: string[] = []
    const kerberos = http.createServer((request, response) => {
      void (async () => {
        const [scheme = '', token] = (request.headers.authorization ?? '').split(' ')
        seen.push(`${request.method} ${scheme}`.trim())
        request.resume()
        const headers: Record<string, string | string[]> = { 'content-type': 'application/xml', dav: '1' }
        if (scheme !== 'Negotiate' && !o.open?.(request.method!)) {
          await o.hold?.(request.method!)
          return void response.writeHead(401, { 'www-authenticate': o.schemes ?? ['Negotiate'] }).end()
        }
        if (scheme === 'Negotiate') {
          const [reply] = await peer.run('accept', `dav${contexts++}`, file('keytab'), token!)
          headers['www-authenticate'] = `Negotiate ${o.proof?.(reply!) ?? reply}`
        }
        response.writeHead(request.method === 'PROPFIND' ? 207 : 201, headers).end(request.method === 'PROPFIND' ? FOLDER : '')
      })().catch((e: unknown) => { seen.push(String(e)); response.writeHead(500).end() })
    })
    await new Promise<void>(done => kerberos.listen(0, 'localhost', done))
    try { await run((kerberos.address() as AddressInfo).port, seen) } finally { kerberos.closeAllConnections(); await new Promise(done => kerberos.close(done)) }
  }
  it('repeats all requests that were sent before one of them learned about Kerberos', async () => {
    use('duck')
    // The first two are answered together.
    let waiting = 0, release = () => {}
    const both = new Promise<void>(done => { release = done })
    const hold = async () => { if (++waiting === 2) release(); await both }
    await kerberosServer({ open: method => method === 'PROPFIND' || method === 'OPTIONS', hold }, async (to, seen) => {
      const { session } = await connect(to)
      await Promise.all(['/a', '/b'].map(path => session.features.mkdir!({ path, type: 'directory' })))
      expect(seen.filter(s => s === 'MKCOL')).toHaveLength(2)
      expect(seen.filter(s => s === 'MKCOL Negotiate')).toHaveLength(2)
      await session.close()
    })
  })
  it('does not send the password to a server that gives a wrong proof', async () => {
    use('duck')
    // Later the proof of an earlier login is repeated.
    let honest = true, earlier = ''
    const proof = (token: string) => honest ? earlier = token : earlier
    await kerberosServer({ schemes: ['Negotiate', 'Basic realm="test"'], proof }, async (to, seen) => {
      await (await connect(to)).session.close()
      honest = false
      seen.length = 0
      await expect(connect(to, { credentials: { username: 'duck', password: 'invented-quack' } })).rejects.toMatchObject({ code: 'interoperability', message: expect.stringMatching(/^The server could not prove its identity/) as string })
      expect(seen.join()).not.toMatch(/Basic/)
    })
  })
  it('can be cancelled while the KDC is silent', async () => {
    const silent = net.createServer(() => {}).listen(0, '127.0.0.1')
    await new Promise(done => silent.once('listening', done))
    await peer.run('kinit', 'QUACK.TEST', 'duck@QUACK.TEST', 'invented-quack', file('stalled'))
    use('stalled', config.map(l => l.startsWith('kdc') ? `kdc = tcp/127.0.0.1:${(silent.address() as AddressInfo).port}` : l))
    await kerberosServer({}, async to => {
      const before = Date.now()
      await expect(connect(to, { signal: AbortSignal.timeout(300) })).rejects.toMatchObject({ code: 'canceled' })
      expect(Date.now() - before).toBeLessThan(2000)
    })
    silent.close()
  })

  /** Offers Kerberos and Basic, but only accepts Basic. */
  async function basicServer(run: (port: number, seen: string[]) => Promise<void>): Promise<void> {
    const seen: string[] = []
    const basic = http.createServer((request, response) => {
      const { authorization = '' } = request.headers
      seen.push(authorization.split(' ')[0]!)
      request.resume()
      if (authorization !== `Basic ${Buffer.from('duck:invented-quack').toString('base64')}`) return void response.writeHead(401, { 'www-authenticate': ['Negotiate', 'Basic realm="test"'] }).end()
      response.writeHead(207, { 'content-type': 'application/xml', dav: '1' }).end(FOLDER)
    })
    await new Promise<void>(done => basic.listen(0, 'localhost', done))
    try { await run((basic.address() as AddressInfo).port, seen) } finally { basic.closeAllConnections(); await new Promise(done => basic.close(done)) }
  }
  const credentials = { username: 'duck', password: 'invented-quack' }
  it('goes on with the password when the server refuses the ticket', () => basicServer(async (to, seen) => {
    use('duck')
    const { session, context } = await connect(to, { answers: [credentials] })
    expect(seen.filter(s => s === 'Negotiate')).toHaveLength(1)
    expect(seen.at(-1)).toBe('Basic')
    expect(context.prompts).toHaveLength(1)
    await session.close()
  }))
  it('uses the saved password when the server refuses the ticket', () => basicServer(async (to, seen) => {
    use('duck')
    const { session, context } = await connect(to, { credentials })
    expect(seen.slice(0, 4)).toEqual(['', 'Negotiate', '', 'Basic'])
    expect(context.prompts).toEqual([])
    await session.close()
  }))
  it('tries the ticket again after connecting anew', async () => {
    use('duck')
    const schemes = ['Basic realm="test"']
    await kerberosServer({ schemes }, async (to, seen) => {
      const context = createTestContext()
      const session = protocol.createSession(testHost(descriptor, { hostname: 'localhost', port: to }), descriptor, context)
      await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
      expect(seen).not.toContain('PROPFIND Negotiate')
      schemes[0] = 'Negotiate'
      await session.connect()
      expect(seen).toContain('PROPFIND Negotiate')
      await session.close()
    })
  })
  it('keeps saved secrets when only the ticket was refused', () => basicServer(async to => {
    use('duck')
    const rejected = vi.fn(async () => {})
    const { session, context } = await connect(to, { credentials: { username: 'duck', clientCertificatePassphrase: 'secret' }, answers: [credentials], rejected })
    expect(context.prompts).toHaveLength(1)
    expect(rejected).not.toHaveBeenCalled()
    await session.close()
  }))
  it.each([['missing', {}], ['duck', { 'webdav.negotiate.enable': 'false' }]])('does not try Kerberos: %s %j', (cache, options) => basicServer(async (to, seen) => {
    use(cache)
    const { session, context } = await connect(to, { answers: [credentials], options })
    expect(seen).not.toContain('Negotiate')
    expect(context.prompts).toHaveLength(1)
    await session.close()
  }))
})
