import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createSession, hasPython, multistatus, openSession, python, startMock, startWsgidav, temporary } from './servers.ts'
import type { MockServer, TestServer } from './servers.ts'

describe.skipIf(!hasPython)('TLS', () => {
  let certificates: string
  const path = (name: string) => join(certificates, name)
  const pem = (name: string) => readFileSync(path(name))
  beforeAll(async () => {
    certificates = await temporary()
    execFileSync(python, [fileURLToPath(new URL('certificates.py', import.meta.url)), certificates])
  })
  afterAll(() => rm(certificates, { recursive: true, force: true }))

  let server: TestServer
  const credentials = { username: 'tester', password: 's3cret:pass' }
  conformance('webdav (HTTPS, Digest)', {
    async connect() { server = await startWsgidav('digest', `tls=${path('server.pem')}|${path('server.key')}`); return (await openSession(server.port, { secure: true, credentials })).session },
    teardown: () => server.stop(),
  })

  it('sends Basic credentials with the first request and does not warn', async () => {
    const mock = await startMock((req, res) => req.headers.authorization ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }), l => https.createServer({ cert: pem('server.pem'), key: pem('server.key') }, l))
    const { session, context } = await openSession(mock.port, { secure: true, credentials })
    expect(mock.requests).toHaveLength(2)
    expect(context.confirms).toEqual([])
    await session.close()
    const { session: waiting } = await openSession(mock.port, { secure: true, credentials, options: { 'webdav.basic.preemptive': 'false' } })
    expect(mock.requests[2]!.headers.authorization).toBeUndefined()
    await waiting.close(); await mock.stop()
  })
  it('follows a redirect to HTTPS before sending a password, but none back', async () => {
    const target = await startMock((req, res) => req.headers.authorization ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }), l => https.createServer({ cert: pem('server.pem'), key: pem('server.key') }, l))
    const plain = await startMock((req, res) => void res.writeHead(301, { location: `https://127.0.0.1:${target.port}${req.url}` }))
    const { session, context } = await openSession(plain.port, { credentials })
    expect(plain.requests.map(r => r.headers.authorization)).toEqual([undefined])
    expect(context.confirms).toEqual([])
    expect(await listAll(session, folder('/'))).toEqual([])
    await session.close()
    const downgrade = await startMock((_, res) => void res.writeHead(301, { location: `http://127.0.0.1:${plain.port}/` }), l => https.createServer({ cert: pem('server.pem'), key: pem('server.key') }, l))
    await expect(openSession(downgrade.port, { secure: true, credentials })).rejects.toMatchObject({ code: 'ssl-failure' })
    await downgrade.stop(); await plain.stop(); await target.stop()
  })
  it('renames on a server that does not know about the TLS of its proxy', async () => {
    // Apache httpd 2.4 behind nginx: another scheme in the address is a foreign server, and a path alone a bad request.
    let name = '/a'
    const seen: string[] = []
    const mock = await startMock((req, res) => {
      if (req.method !== 'MOVE') return req.url === '/' || req.url === name ? multistatus(res, [{ href: req.url!, folder: req.url === '/' }]) : void res.writeHead(404)
      const destination = String(req.headers.destination)
      seen.push(destination)
      if (!destination.startsWith('http://')) return void res.writeHead(destination.startsWith('/') ? 400 : 502)
      name = new URL(destination).pathname
      res.writeHead(201)
    }, l => https.createServer({ cert: pem('server.pem'), key: pem('server.key') }, l))
    const { session } = await openSession(mock.port, { secure: true })
    await session.features.move!.run(file('/a'), file('/b'))
    await session.features.move!.run(file('/b'), file('/c'))
    expect(name).toBe('/c')
    expect(seen).toEqual([`https://127.0.0.1:${mock.port}/b`, `http://127.0.0.1:${mock.port}/b`, `http://127.0.0.1:${mock.port}/c`])
    await session.close(); await mock.stop()
  })
  it('rejects an untrusted certificate', async () => {
    const mock = await startMock((_, res) => multistatus(res, []), l => https.createServer({ cert: pem('server.pem'), key: pem('server.key') }, l))
    await expect(openSession(mock.port, { secure: true, trust: false })).rejects.toMatchObject({ code: 'certificate-rejected' })
    expect(mock.requests).toEqual([])
    await mock.stop()
  })

  for (const version of ['TLSv1.2', 'TLSv1.3'] as const) describe(`client certificates, ${version}`, () => {
    let mock: MockServer
    const subjects: string[] = []
    beforeAll(async () => {
      mock = await startMock((req, res) => { subjects.push((req.socket as TLSSocket).getPeerCertificate().subject.CN as string); multistatus(res, [{ href: '/', folder: true }]) },
        l => https.createServer({ cert: pem('server.pem'), key: pem('server.key'), ca: pem('ca.pem'), requestCert: true, rejectUnauthorized: true, minVersion: version, maxVersion: version }, l))
    })
    afterAll(() => mock.stop())
    it('uses the certificate of the bookmark', async () => {
      subjects.length = 0
      const { session, context } = await openSession(mock.port, { secure: true, host: { clientCertificate: path('client.p12') }, credentials: { anonymous: true, clientCertificatePassphrase: 'p12 secret' } })
      expect(context.prompts).toEqual([])
      expect(subjects[0]).toBe('Client')
      await session.close()
    })
    it('asks for a missing passphrase and saves it', async () => {
      const { session, context } = await openSession(mock.port, { secure: true, credentials: { anonymous: true, clientCertificate: path('client.p12') }, answers: [{ password: 'wrong' }, { password: 'p12 secret' }] })
      expect(context.prompts.map(p => p.fields.password?.label)).toEqual(['Passphrase', 'Passphrase'])
      expect(context.saved).toEqual([{ anonymous: true, clientCertificate: path('client.p12'), clientCertificatePassphrase: 'p12 secret' }])
      await session.close()
    })
    it('asks for a certificate when the server insists on one', async () => {
      const { session, context } = await openSession(mock.port, { secure: true, credentials: { anonymous: true }, answers: [{ clientCertificate: path('client.p12'), clientCertificatePassphrase: 'p12 secret' }] })
      expect(context.prompts.map(p => p.fields.certificate)).toEqual([true])
      await session.close()
    })
    it('goes on without a certificate when the prompt is canceled, and does not ask again', async () => {
      const uuid = `declined-${version}`
      const made = createSession(mock.port, { secure: true, host: { uuid }, credentials: { anonymous: true } })
      for (let i = 0; i < 2; i++) await expect(made.session.connect()).rejects.toMatchObject({ code: 'ssl-failure' })
      expect(made.context.prompts).toHaveLength(1)
      // Choosing one in the bookmark still works.
      const { session } = await openSession(mock.port, { secure: true, host: { uuid, clientCertificate: path('client.p12') }, credentials: { anonymous: true, clientCertificatePassphrase: 'p12 secret' } })
      await session.close()
    })
  })
  it('explains unusable certificate files', async () => {
    await writeFile(path('garbage.p12'), 'garbage')
    for (const [name, code] of [['garbage.p12', 'invalid-argument'], ['missing.p12', 'local-not-found']]) {
      await expect(openSession(1, { secure: true, credentials: { anonymous: true, clientCertificate: path(name!) } })).rejects.toMatchObject({ code })
    }
  })
})
