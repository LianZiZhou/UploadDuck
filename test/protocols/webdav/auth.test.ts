import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { OutgoingRequest } from '../../../src/core/net/http.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { parseChallenges } from '../../../src/core/net/challenge.ts'
import { DigestState, selectDigest } from '../../../src/protocols/webdav/digest.ts'
import { md4, ntlmAuthenticate, ntlmKey, ntlmNegotiate, ntlmv2Response, splitDomain } from '../../../src/core/net/ntlm.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { ntlmChallenge, startNtlmProxy, verifyNtlm } from './ntlm-server.ts'
import type { NtlmProxy } from './ntlm-server.ts'
import { hasPython, multistatus, openSession, python, startMock, startWsgidav } from './servers.ts'
import type { MockRequest, TestServer } from './servers.ts'

describe('challenges', () => {
  it('separates schemes, parameters and tokens', () => {
    expect(parseChallenges(['Basic realm="a, \\"b\\"", charset=UTF-8, Digest realm="x",nonce="n=1", qop="auth,auth-int"', 'NTLM', 'Negotiate YII=='])).toEqual([
      { scheme: 'basic', params: { realm: 'a, "b"', charset: 'UTF-8' } },
      { scheme: 'digest', params: { realm: 'x', nonce: 'n=1', qop: 'auth,auth-int' } },
      { scheme: 'ntlm', params: {} },
      { scheme: 'negotiate', token: 'YII==', params: {} },
    ])
    expect(parseChallenges(['Negotiate, NTLM, Basic realm=""']).map(c => c.scheme)).toEqual(['negotiate', 'ntlm', 'basic'])
  })
  it('prefers the strongest supported digest', () => {
    const pick = (...values: string[]) => selectDigest(parseChallenges(values))?.params.algorithm
    expect(pick('Digest nonce="1", algorithm=MD5', 'Digest nonce="1", algorithm=SHA-256', 'Digest nonce="1", algorithm=SHA3-512')).toBe('SHA-256')
    expect(pick('Digest nonce="1", algorithm=TOKEN')).toBeUndefined()
  })
})

describe('digest vectors', () => {
  const get = (path: string): OutgoingRequest => ({ method: 'GET', url: new URL(path, 'http://host'), headers: {}, attempt: 0 })
  const respond = async (challenge: string, cnonce: string, path: string, user: string, password: string) => {
    const header = await new DigestState(parseChallenges([challenge])[0]!, cnonce).header(get(path), user, password)
    return parseChallenges([header])[0]!.params
  }
  it('RFC 2617', async () => {
    expect(await respond('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"', '0a4f113b', '/dir/index.html', 'Mufasa', 'Circle Of Life'))
      .toMatchObject({ response: '6629fae49393a05397450978507c4ef1', nc: '00000001', qop: 'auth', uri: '/dir/index.html', opaque: '5ccc069c403ebaf9f0171e9517f40e41' })
  })
  it('RFC 7616', async () => {
    const cnonce = 'f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ'
    for (const [algorithm, response] of [['MD5', '8ca523f5e9506fed4657c9700eebdbec'], ['SHA-256', '753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1']]) {
      expect(await respond(`Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=${algorithm}, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"`, cnonce, '/dir/index.html', 'Mufasa', 'Circle of Life')).toMatchObject({ response })
    }
    // The values printed in the RFC are truncated SHA-512; these are the ones of its erratum 4897.
    const hashed = await respond('Digest realm="api@example.org", qop="auth", algorithm=SHA-512-256, nonce="5TsQWLVdgBdmrQ0XsxbDODV+57QdFR34I9HAbC/RVvkK", opaque="HRPCssKJSGjCrkzDg8OhwpzCiGPChXYjwrI2QmXDssOS", charset=UTF-8, userhash=true', 'NTg6RKcb9boFIAS3KrFK9BGeh+iDa/sm6jUMp2wds69v', '/doe.json', 'Jäsøn Doe', 'Secret, or not?')
    expect(hashed).toMatchObject({ userhash: 'true', username: '793263caabb707a56211940d90411ea4a575adeccb7e360aeb624ed06ece9b0b', response: '3798d4131c277846293534c3edc11bd8a5e4cdcbff78b05db9d95eeb1cec68a5' })
  })
})

describe('digest server variants', () => {
  const md5 = (s: string) => createHash('md5').update(s).digest('hex')
  const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
  /** Server side of RFC 7616, written against the RFC independently of the client code. */
  const valid = (request: MockRequest, { algorithm, qop, nonce }: { algorithm?: string; qop?: string; nonce: string }) => {
    const [{ scheme, params: p } = { scheme: '', params: {} as Record<string, string> }] = parseChallenges([request.headers.authorization ?? ''])
    const h = algorithm?.startsWith('SHA-256') ? sha256 : md5
    if (scheme !== 'digest' || p.nonce !== nonce || p.uri !== request.url || p.qop !== qop) return false
    let a1 = h('user:realm:secret')
    if (algorithm?.endsWith('-sess')) a1 = h(`${a1}:${nonce}:${p.cnonce}`)
    const a2 = h(qop === 'auth-int' ? `${request.method}:${request.url}:${h(request.body)}` : `${request.method}:${request.url}`)
    return p.response === (qop ? h(`${a1}:${nonce}:${p.nc}:${p.cnonce}:${qop}:${a2}`) : h(`${a1}:${nonce}:${a2}`))
  }
  for (const variant of [{ algorithm: 'SHA-256', qop: 'auth' }, { algorithm: 'MD5-sess', qop: 'auth' }, { algorithm: 'SHA-256-sess', qop: 'auth-int' }, { algorithm: 'MD5', qop: 'auth-int' }, {}] as { algorithm?: string; qop?: string }[]) {
    it(`${variant.algorithm ?? 'no algorithm'}, ${variant.qop ?? 'no qop'}, expiring nonces`, async () => {
      let uses = 0, stored = ''
      const nonce = () => `n${Math.floor(uses / 3)}`
      const server = await startMock((req, res) => {
        if (!valid(req, { ...variant, nonce: nonce() })) {
          return void res.writeHead(401, { 'www-authenticate': `Digest realm="realm", nonce="${nonce()}"${variant.algorithm ? `, algorithm=${variant.algorithm}` : ''}${variant.qop ? `, qop="${variant.qop}"` : ''}` })
        }
        uses++
        if (req.method === 'PUT') { stored = req.body; return void res.writeHead(201) }
        if (req.method === 'PROPFIND') return multistatus(res, [{ href: '/', folder: true }])
        res.writeHead(200)
      })
      const { session, context } = await openSession(server.port, { credentials: { username: 'user', password: 'secret' } })
      for (let i = 0; i < 5; i++) {
        await listAll(session, folder('/'))
        await session.features.write!(file('/a b.txt'), bufferStream(`content ${i}`), { size: 9 })
        expect(stored).toBe(`content ${i}`)
      }
      // A large upload cannot be repeated by the session when the nonce expires in the middle: the caller has to.
      const large = 'x'.repeat(200_000)
      for (let i = 0; i < 4; i++) {
        const send = () => session.features.write!(file('/large'), bufferStream(large), { size: large.length })
        stored = ''
        await send().catch(async e => { expect(e).toMatchObject({ code: 'retriable' }); await send() })
        expect(stored).toBe(large)
      }
      expect(context.prompts).toEqual([])
      await session.close()
      await server.stop()
    })
  }
  it('continues with nextnonce', async () => {
    let nonce = 0, denied = 0
    const server = await startMock((req, res) => {
      if (!valid(req, { qop: 'auth', nonce: `n${nonce}` })) { denied++; return void res.writeHead(401, { 'www-authenticate': `Digest realm="realm", nonce="n${nonce}", qop="auth"` }) }
      multistatus(res, [{ href: '/', folder: true }], { 'authentication-info': `nextnonce="n${++nonce}"` })
    })
    const { session } = await openSession(server.port, { credentials: { username: 'user', password: 'secret' } })
    for (let i = 0; i < 3; i++) await listAll(session, folder('/'))
    expect(denied).toBe(1)
    await session.close(); await server.stop()
  })
  it('keeps the session key of the first nonce', async () => {
    // RFC 7616, section 3.4.2: `nextnonce` does not begin a new authentication session.
    let nonce = 0, denied = 0
    const server = await startMock((req, res) => {
      const [{ params: p } = { params: {} as Record<string, string> }] = parseChallenges([req.headers.authorization ?? ''])
      const response = md5(`${md5(`${md5('user:realm:secret')}:n0:${p.cnonce}`)}:n${nonce}:${p.nc}:${p.cnonce}:auth:${md5(`${req.method}:${req.url}`)}`)
      if (p.response !== response) { denied++; nonce = 0; return void res.writeHead(401, { 'www-authenticate': 'Digest realm="realm", nonce="n0", algorithm=MD5-sess, qop="auth"' }) }
      multistatus(res, [{ href: '/', folder: true }], { 'authentication-info': `nextnonce="n${++nonce}"` })
    })
    const { session } = await openSession(server.port, { credentials: { username: 'user', password: 'secret' } })
    for (let i = 0; i < 3; i++) await listAll(session, folder('/'))
    expect(denied).toBe(1)
    await session.close(); await server.stop()
  })
  it('never uses a count twice when a folder is refused with the same nonce', async () => {
    const counts: string[] = []
    const server = await startMock((req, res) => {
      const [{ params: p } = { params: {} as Record<string, string> }] = parseChallenges([req.headers.authorization ?? ''])
      if (p.nc) counts.push(p.nc)
      if (!valid(req, { qop: 'auth', nonce: 'n' }) || req.url === '/private/') return void res.writeHead(401, { 'www-authenticate': 'Digest realm="realm", nonce="n", qop="auth"' })
      multistatus(res, [{ href: '/', folder: true }])
    })
    const { session } = await openSession(server.port, { credentials: { username: 'user', password: 'secret' } })
    await expect(listAll(session, folder('/private'))).rejects.toMatchObject({ code: 'access-denied' })
    await listAll(session, folder('/'))
    expect(counts.length).toBeGreaterThan(3)
    expect(new Set(counts).size).toBe(counts.length)
    await session.close(); await server.stop()
  })
  it('asks before it sends a password in the clear, also without waiting for the server', async () => {
    const server = await startMock((_, res) => multistatus(res, [{ href: '/', folder: true }]))
    const options = { credentials: { username: 'u', password: 'p' }, options: { 'webdav.basic.preemptive': 'true' } }
    await expect(openSession(server.port, { ...options, confirm: false })).rejects.toMatchObject({ code: 'login-canceled' })
    expect(server.requests.some(r => r.headers.authorization)).toBe(false)
    await server.stop()
  })
  for (const scheme of ['Basic', 'Digest']) it(`logs in for parallel uploads when only writing needs ${scheme}`, async () => {
    const stored: string[] = []
    const accepted = (req: MockRequest) => scheme === 'Basic' ? req.headers.authorization === 'Basic ' + Buffer.from('user:secret').toString('base64') : valid(req, { qop: 'auth', nonce: 'n' })
    let waiting: (() => void)[] = []
    const server = await startMock(async (req, res) => {
      if (req.method !== 'PUT') return multistatus(res, [{ href: '/', folder: true }])
      if (accepted(req)) { stored.push(req.url); return void res.writeHead(201) }
      // All of them are on their way before the first one is refused.
      if (waiting.length < 3) await new Promise<void>(done => { waiting.push(done); if (waiting.length === 3) for (const go of waiting) go() })
      res.writeHead(401, { 'www-authenticate': scheme === 'Basic' ? 'Basic realm="realm"' : 'Digest realm="realm", nonce="n", qop="auth"' })
    })
    const { session } = await openSession(server.port, { credentials: { username: 'user', password: 'secret' } })
    await Promise.all(['/a', '/b', '/c'].map(path => session.features.write!(file(path), bufferStream('x'), { size: 1 })))
    expect(stored.sort()).toEqual(['/a', '/b', '/c'])
    waiting = []
    await session.close(); await server.stop()
  })
  it('gives up after one repetition when the password is refused', async () => {
    const server = await startMock((req, res) => req.method === 'PUT' ? void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }) : multistatus(res, [{ href: '/', folder: true }]))
    const { session } = await openSession(server.port, { credentials: { username: 'user', password: 'wrong' } })
    await expect(session.features.write!(file('/a'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'access-denied' })
    expect(server.requests.filter(r => r.method === 'PUT').length).toBeLessThanOrEqual(2)
    await session.close(); await server.stop()
  })
  it('never offers a password in the clear to a Digest server', async () => {
    const server = await startMock((req, res) => valid(req, { qop: 'auth', nonce: 'n' }) ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': ['Basic realm="realm"', 'Digest realm="realm", nonce="n", qop="auth"'] }))
    const { session, context } = await openSession(server.port, { credentials: { username: 'user', password: 'secret' } })
    expect(server.requests.some(r => r.headers.authorization?.startsWith('Basic'))).toBe(false)
    expect(context.confirms).toEqual([])
    await session.close(); await server.stop()
  })
  it('tries Latin-1 credentials after UTF-8', async () => {
    const expected = 'Basic ' + Buffer.from('jörg:grün', 'latin1').toString('base64')
    const server = await startMock((req, res) => req.headers.authorization === expected ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }))
    const { session, context } = await openSession(server.port, { credentials: { username: 'jörg', password: 'grün' } })
    expect(context.prompts).toEqual([])
    await session.close(); await server.stop()
  })
  it('reports 401 for a single folder as missing permission', async () => {
    const server = await startMock((req, res) => req.headers.authorization && req.url === '/' ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }))
    const { session } = await openSession(server.port, { credentials: { username: 'u', password: 'p' } })
    await expect(listAll(session, folder('/private'))).rejects.toMatchObject({ code: 'access-denied' })
    await session.close(); await server.stop()
  })
})

describe('NTLM vectors', () => {
  const hex = (s: string) => Buffer.from(s, 'hex')
  it('MD4 (RFC 1320)', () => {
    for (const [text, digest] of [['', '31d6cfe0d16ae931b73c59d7e0c089c0'], ['abc', 'a448017aaf21d8525fc10ae87aa6729d'], ['message digest', 'd9130a8164549fe818874806e1c7014b'],
      ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', '043f8582f241db351ce627e153e7f0e4'], ['1234567890'.repeat(8), 'e33b4ddc9c38f2199c3e7b164fcc0536']]) expect(md4(Buffer.from(text!)).toString('hex')).toBe(digest)
  })
  it('NTLMv2 (MS-NLMP 4.2.4)', () => {
    const key = ntlmKey('User', 'Domain', 'Password')
    expect(key.toString('hex')).toBe('0c868a403bfd7a93a3001ef22ef02e3f')
    const info = hex('02000c0044006f006d00610069006e0001000c0053006500720076006500720000000000')
    const { response, sessionKey } = ntlmv2Response(key, hex('0123456789abcdef'), Buffer.alloc(8, 0xaa), Buffer.alloc(8), info)
    expect(response.subarray(0, 16).toString('hex')).toBe('68cd0ab851e51c96aabc927bebef6a1c')
    expect(sessionKey.toString('hex')).toBe('8de40ccadbc14a82f15cb0ad0de95ca3')
  })
  it('splits domains', () => {
    expect(splitDomain('CORP\\me', 'X')).toEqual({ domain: 'CORP', username: 'me' })
    expect(splitDomain('me', 'X')).toEqual({ domain: 'X', username: 'me' })
    expect(splitDomain('me@corp.example', 'X')).toEqual({ domain: '', username: 'me@corp.example' })
  })
  it('is accepted by the verifier used below', () => {
    const login = { username: 'tester', domain: 'CORP', password: 'Pässwörd', workstation: 'PC', target: 'HTTP/host' }
    for (const timestamp of [true, false]) {
      const [negotiate, challenge] = [ntlmNegotiate(), ntlmChallenge({ timestamp })]
      const answer = ntlmAuthenticate(login, negotiate, challenge)!
      expect(verifyNtlm({ tester: 'Pässwörd' }, negotiate, challenge, answer)).toMatchObject({ user: 'tester', domain: 'CORP' })
      expect(verifyNtlm({ tester: 'other' }, negotiate, challenge, answer)).toBe('wrong password')
    }
    expect(ntlmAuthenticate(login, ntlmNegotiate(), Buffer.from('garbage'))).toBeUndefined()
    // Target information: flags with one byte instead of four, and a timestamp.
    const info = Buffer.from('0600010001' + '07000800' + '00'.repeat(8) + '00000000', 'hex')
    const broken = Buffer.concat([ntlmChallenge().subarray(0, 56), info])
    broken.writeUInt16LE(info.length, 40); broken.writeUInt32LE(56, 44)
    expect(ntlmAuthenticate(login, ntlmNegotiate(), broken)).toBeUndefined()
  })
  it.skipIf(!hasPython || process.platform !== 'win32')('the verifier accepts the NTLM client of Windows', async () => {
    const child = execFile(python, [fileURLToPath(new URL('sspi_client.py', import.meta.url)), 'tester', 'CORP', 'Secret-1'])
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
    const negotiate = Buffer.from((await lines.next()).value!, 'base64')
    const challenge = ntlmChallenge()
    child.stdin!.end(challenge.toString('base64') + '\n')
    const answer = Buffer.from((await lines.next()).value!, 'base64')
    expect(verifyNtlm({ tester: 'Secret-1' }, negotiate, challenge, answer)).toMatchObject({ user: 'tester', domain: 'CORP', target: 'HTTP/127.0.0.1' })
    expect(verifyNtlm({ tester: 'secret-1' }, negotiate, challenge, answer)).toBe('wrong password')
  })
})

describe.skipIf(!hasPython)('NTLM connections', () => {
  const users = { tester: 'Secret-1' }
  const credentials = { username: 'CORP\\tester', password: 'Secret-1' }
  for (const [name, options] of [['persistent', {}], ['Negotiate, per request', { scheme: 'Negotiate', everyRequest: true }], ['closing connections', { closeAfter: 3 }]] as const) {
    let server: TestServer, proxy: NtlmProxy
    conformance(`webdav (NTLM, ${name})`, {
      async connect() {
        server = await startWsgidav('anonymous')
        proxy = await startNtlmProxy(server.port, { users, ...options })
        return (await openSession(proxy.port, { credentials })).session
      },
      async teardown() { expect(proxy.refused).toEqual([]); await proxy.stop(); await server.stop() },
    })
  }
  describe('behaviour', () => {
    let server: TestServer, proxy: NtlmProxy
    beforeAll(async () => { server = await startWsgidav('anonymous'); proxy = await startNtlmProxy(server.port, { users }) })
    afterAll(async () => { await proxy.stop(); await server.stop() })
    it('keeps connections apart when used in parallel', async () => {
      const { session: s } = await openSession(proxy.port, { credentials: { username: 'tester', password: 'Secret-1' }, options: { 'webdav.ntlm.domain': 'DEFAULT' } })
      const before = proxy.handshakes
      await Promise.all(Array.from({ length: 8 }, (_, i) => s.features.write!(file(`/p${i}`), bufferStream(`data ${i}`), { size: 6 })))
      const open = await s.features.read(file('/p0'))
      // A second request must not wait for the unread download.
      expect((await readAll(await s.features.read(file('/p1')))).toString()).toBe('data 1')
      expect((await readAll(open)).toString()).toBe('data 0')
      expect(proxy.handshakes - before).toBeLessThanOrEqual(8)
      expect(proxy.users).toContain('DEFAULT\\tester')
      await s.close()
    })
    it('takes domain and workstation from the environment when told to', async () => {
      const before = process.env.USERDOMAIN
      process.env.USERDOMAIN = 'FROM-ENV'
      try {
        const { session } = await openSession(proxy.port, { credentials: { username: 'tester', password: 'Secret-1' }, options: { 'webdav.ntlm.environment': 'true' } })
        await session.close()
      } finally { if (before === undefined) delete process.env.USERDOMAIN; else process.env.USERDOMAIN = before }
      expect(proxy.users).toContain('FROM-ENV\\tester')
    })
    it('cancels a login on a new connection', async () => {
      const server = await startMock((req, res) => {
        const token = Buffer.from((req.headers.authorization ?? '').split(' ')[1] ?? '', 'base64')
        // Only answers the first message until the session is open, then stalls.
        if (stall) return new Promise(() => {})
        if (token[8] === 1) return void res.writeHead(401, { 'www-authenticate': `NTLM ${ntlmChallenge().toString('base64')}` })
        token[8] === 3 ? multistatus(res, [{ href: '/', folder: true }]) : void res.writeHead(401, { 'www-authenticate': 'NTLM' })
      })
      let stall = false
      const { session } = await openSession(server.port, { credentials })
      stall = true
      const start = Date.now()
      await expect(session.features.write!(file('/x'), bufferStream(Buffer.alloc(200_000)), { size: 200_000, signal: AbortSignal.timeout(200) })).rejects.toMatchObject({ code: 'canceled' })
      expect(Date.now() - start).toBeLessThan(1000)
      await session.close(); await server.stop()
    })
    it('asks again after a wrong password', async () => {
      const { session, context } = await openSession(proxy.port, { credentials: { ...credentials, password: 'wrong' }, answers: [credentials] })
      expect(context.prompts).toHaveLength(1)
      expect(proxy.refused).toEqual(['wrong password'])
      await session.close()
    })
  })
})
