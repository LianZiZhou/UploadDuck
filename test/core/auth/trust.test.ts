import fs from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { certificateInfo, createCertificateCallback, createCertificateExceptions, trustSystemAuthorities } from '../../../src/core/auth/trust.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import type { PromptQuestion } from '../../../src/core/auth/prompts.ts'
import { testLogger, testPrompts } from './support.ts'

const root = path.resolve(`.tmp/session-services/trust-${process.pid}`)
const fixture = (name: string) => fs.readFile(path.join(import.meta.dirname, 'fixtures', name), 'utf8')
const closers: (() => void)[] = []
let file: string, run = 0
beforeEach(() => { file = path.join(root, String(run++), 'certificates.json') })
afterEach(() => { for (const c of closers.splice(0)) c() })
afterAll(() => fs.rm(root, { recursive: true, force: true }))

async function serve(name: string): Promise<number> {
  const pem = await fixture(name)
  const server = tls.createServer({ key: pem, cert: pem }, s => { s.on('error', () => undefined); s.end('ok') })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  closers.push(() => server.close())
  return (server.address() as AddressInfo).port
}
async function der(name: string): Promise<Uint8Array> { return Buffer.from(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END/.exec(await fixture(name))![1]!, 'base64') }

describe('certificate exceptions', () => {
  const connect = async (trust: ReturnType<typeof createCertificateCallback>, port: number, servername: string) => {
    const socket = await createConnector({ trust, timeout: 5000 }).connect({ host: '127.0.0.1', port, tls: { servername } })
    socket.destroy()
  }
  it('asks once for parallel connections and explains every problem', async () => {
    const port = await serve('expired.pem')
    const prompts = testPrompts({ certificate: async () => { await new Promise(r => setTimeout(r, 30)); return { accept: true, always: false } } })
    const trust = createCertificateCallback(createCertificateExceptions({ file, log: testLogger() }), prompts)
    await Promise.all([1, 2, 3].map(() => connect(trust, port, 'files.test')))
    await connect(trust, port, 'files.test')
    expect(prompts.asked).toHaveLength(1)
    const question = prompts.asked[0] as PromptQuestion<'certificate'>
    expect(question.hostname).toBe('files.test')
    expect(question.reason).toMatch(/self-signed/)
    expect(question.reason).toMatch(/has expired/)
    expect(question.reason).toMatch(/pretending to be files\.test/)
    // Another name is another decision.
    await connect(trust, port, 'other.test')
    expect(prompts.asked).toHaveLength(2)
    await expect(fs.stat(file)).rejects.toThrow()
  })
  it('remembers permanent exceptions and rejects declined certificates', async () => {
    const port = await serve('expired.pem')
    const log = testLogger()
    const accept = testPrompts({ certificate: () => ({ accept: true, always: true }) })
    await connect(createCertificateCallback(createCertificateExceptions({ file, log }), accept), port, 'files.test')
    const never = testPrompts({ certificate: () => ({ accept: false, always: false }) })
    const restarted = createCertificateCallback(createCertificateExceptions({ file, log }), never)
    await connect(restarted, port, 'FILES.test')
    expect(never.asked).toHaveLength(0)
    await expect(connect(restarted, port, 'other.test')).rejects.toMatchObject({ code: 'certificate-rejected' })
    // The same name with another certificate is not covered.
    await expect(connect(restarted, await serve('server.pem'), 'files.test')).rejects.toMatchObject({ code: 'certificate-rejected' })
  })
  it('asks again when a certificate gets another problem, such as its expiry', async () => {
    const leaf = await der('server.pem')
    const prompts = testPrompts({ certificate: () => ({ accept: true, always: true }) })
    const decide = (reason: string) => createCertificateExceptions({ file, log: testLogger() }).decide(prompts, 'files.test', [leaf], reason)
    expect(await decide('UNABLE_TO_VERIFY_LEAF_SIGNATURE')).toBe(true)
    expect(await decide('UNABLE_TO_GET_ISSUER_CERT_LOCALLY')).toBe(true)
    expect(prompts.asked).toHaveLength(1)
    vi.useFakeTimers({ now: Date.UTC(2121, 0, 1), toFake: ['Date'] })
    try {
      expect(await decide('CERT_HAS_EXPIRED')).toBe(true)
      expect(prompts.asked).toHaveLength(2)
      expect((prompts.asked[1] as PromptQuestion<'certificate'>).reason).toMatch(/has expired/)
      expect(await decide('CERT_HAS_EXPIRED')).toBe(true)
    } finally { vi.useRealTimers() }
    expect(prompts.asked).toHaveLength(2)
    expect(await decide('CERT_REVOKED')).toBe(true)
    expect(prompts.asked).toHaveLength(3)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toHaveLength(1)
  })
  it('keeps the other exceptions when the file cannot be read for a moment', async () => {
    // A folder in place of the file fails with another error than a missing file.
    await fs.mkdir(file, { recursive: true })
    const log = testLogger()
    const prompts = testPrompts({ certificate: () => ({ accept: true, always: true }) })
    expect(await createCertificateExceptions({ file, log }).decide(prompts, 'x.test', [await der('server.pem')], 'SELF_SIGNED')).toBe(true)
    expect((await fs.stat(file)).isDirectory()).toBe(true)
    expect(log.text()).toContain('Cannot save the certificate exception')
  })
  const always = () => testPrompts({ certificate: () => ({ accept: true, always: true }) })
  const questions = (p: ReturnType<typeof testPrompts>) => p.asked as PromptQuestion<'certificate'>[]
  it('loses no exception when several processes save at the same time', async () => {
    const leaf = await der('server.pem')
    const names = Array.from({ length: 8 }, (_, i) => `host${i}.test`)
    await Promise.all(names.map(name => createCertificateExceptions({ file, log: testLogger() }).decide(always(), name, [leaf], 'SELF_SIGNED')))
    expect((JSON.parse(await fs.readFile(file, 'utf8')) as { host: string }[]).map(e => e.host).sort()).toEqual(names)
  })
  it('does not take a file that cannot be read for an empty one', async () => {
    const leaf = await der('server.pem')
    await createCertificateExceptions({ file, log: testLogger() }).decide(always(), 'a.test', [leaf], 'SELF_SIGNED')
    const read = vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    const log = testLogger()
    try { expect(await createCertificateExceptions({ file, log }).decide(always(), 'b.test', [leaf], 'SELF_SIGNED')).toBe(true) } finally { read.mockRestore() }
    expect(log.text()).toContain('Cannot save the certificate exception')
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject([{ host: 'a.test' }])
  })
  it('warns when a server shows another certificate than the one accepted for good', async () => {
    const [first, second] = [await der('server.pem'), await der('expired.pem')]
    const decide = async (leaf: Uint8Array, port: number | undefined, prompts = always(), host = 'files.test') => { await createCertificateExceptions({ file, log: testLogger() }).decide(prompts, host, [leaf], 'SELF_SIGNED', port); return questions(prompts)[0] }
    expect((await decide(first, 990))!.changed).toBe(false)
    // Another service of the same machine, and another machine.
    expect((await decide(second, 443, testPrompts({ certificate: () => ({ accept: true, always: false }) })))!.changed).toBe(false)
    expect((await decide(second, 990, testPrompts({ certificate: () => ({ accept: false, always: false }) }), 'other.test'))!.changed).toBe(false)
    const refused = await decide(second, 990, testPrompts({ certificate: () => ({ accept: false, always: false }) }))
    expect(refused).toMatchObject({ changed: true, reason: expect.stringContaining('another certificate than the one you have accepted') })
    // Without a port it could be the same service.
    expect((await decide(second, undefined, testPrompts({ certificate: () => ({ accept: false, always: false }) })))!.changed).toBe(true)
    // The accepted one is still good, on every port, because only the server has its key.
    expect(await decide(first, 443)).toBeUndefined()
    // The new one takes its place.
    expect((await decide(second, 990))!.changed).toBe(true)
    expect(await decide(second, 990)).toBeUndefined()
    expect((await decide(first, 990))!.changed).toBe(true)
  })
  it('does not call a certificate changed that was accepted for this run only, or that got a new problem', async () => {
    const [first, second] = [await der('server.pem'), await der('expired.pem')]
    const once = testPrompts({ certificate: () => ({ accept: true, always: false }) })
    const exceptions = createCertificateExceptions({ file, log: testLogger() })
    await exceptions.decide(once, 'files.test', [first], 'SELF_SIGNED', 990)
    await exceptions.decide(once, 'files.test', [second], 'SELF_SIGNED', 990)
    const permanent = always()
    await exceptions.decide(permanent, 'b.test', [first], 'SELF_SIGNED', 990)
    await exceptions.decide(permanent, 'b.test', [first], 'CERT_REVOKED', 990)
    expect([...questions(once), ...questions(permanent)].map(q => q.changed)).toEqual([false, false, false, false])
  })
  it('ignores a damaged file', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{oops')
    const prompts = testPrompts({ certificate: () => ({ accept: true, always: true }) })
    await connect(createCertificateCallback(createCertificateExceptions({ file, log: testLogger() }), prompts), await serve('expired.pem'), 'x.test')
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject([{ host: 'x.test' }])
  })
})

it('describes certificates', async () => {
  const info = certificateInfo(await der('server.pem'))
  expect(info).toMatchObject({
    subject: 'CN=files.test, O=UploadDuck Test, C=CH', issuer: 'CN=UploadDuck Test CA, O=UploadDuck Test, C=CH',
    validFrom: Date.UTC(2020, 0, 1), validTo: Date.UTC(2120, 0, 1),
  })
  expect(info.altNames.slice(0, 3)).toEqual(['files.test', '*.files.test', '127.0.0.1'])
  expect(info.altNames).toHaveLength(4)
  expect(info.sha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  expect(info.sha1).toMatch(/^([0-9A-F]{2}:){19}[0-9A-F]{2}$/)
  expect(info.pem).toContain('BEGIN CERTIFICATE')
})

it('uses the authorities of the system next to the bundled ones', async () => {
  const before = tls.getCACertificates('default')
  const log = testLogger()
  trustSystemAuthorities(log)
  const after = tls.getCACertificates('default')
  const body = (pem: string) => pem.replace(/\s/g, '')
  const known = new Set(after.map(body))
  expect([...before, ...tls.getCACertificates('system')].filter(pem => !known.has(body(pem)))).toEqual([])
  expect(log.text()).toBe('')
  // The runtime really verifies against the list set this way.
  const port = await serve('server.pem')
  const refuse = { verify: async () => false }
  const options = { host: '127.0.0.1', port, tls: { servername: 'a.files.test' } }
  await expect(createConnector({ trust: refuse }).connect(options)).rejects.toMatchObject({ code: 'certificate-rejected' })
  tls.setDefaultCACertificates([...after, await fixture('ca.pem')])
  try { (await createConnector({ trust: refuse }).connect(options)).destroy() } finally { tls.setDefaultCACertificates(before) }
})
