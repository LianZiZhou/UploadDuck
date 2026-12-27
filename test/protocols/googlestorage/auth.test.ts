import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createAssertion, parseServiceAccount } from '../../../src/protocols/googlestorage/auth.ts'
import { signUrl } from '../../../src/protocols/googlestorage/urls.ts'
import { listAll } from '../../support/conformance.ts'
import { GoogleStorage } from './mock.ts'
import { open } from './support.ts'

const vectors = JSON.parse(readFileSync(new URL('./fixtures/v4_signatures.json', import.meta.url), 'utf8')) as {
  clientEmail: string
  publicKey: string
  signingV4Tests: { description: string; method: string; expiration: number; timestamp: string; expectedUrl: string; expectedStringToSign: string; headers?: Record<string, string>; queryParameters?: Record<string, string> }[]
}
const root = { path: '/', type: 'directory' } as const
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const email = 'robot@test-project.iam.gserviceaccount.com'

describe('signatures', () => {
  const account = parseServiceAccount(JSON.stringify({ type: 'service_account', project_id: 'dummy-project-id', private_key_id: 'k1', private_key: pem, client_email: vectors.clientEmail, token_uri: 'https://oauth2.googleapis.com/token' }))
  // The private key of the vectors is not included. With this key the signature differs, but it has to cover the same text.
  const covers = (key: string | typeof privateKey, text: string, signature: string) => verify('RSA-SHA256', Buffer.from(text), createPublicKey(key), Buffer.from(signature, 'hex'))
  // Google's libraries leave a port out of the signed `host`, but clients send it. This only matters for emulators.
  for (const v of vectors.signingV4Tests.filter(v => !/^https?:\/\/[^/]+:\d/.test(v.expectedUrl))) {
    it(`matches Google's signed URL: ${v.description}`, () => {
      // The endpoint is part of the expected URL; everything that belongs to the signature is taken off.
      const url = new URL(v.expectedUrl.slice(0, v.expectedUrl.indexOf('?')))
      url.search = new URLSearchParams(v.queryParameters).toString().replace(/\+/g, '%20')
      const signed = signUrl(account, url, v.expiration, {
        method: v.method, date: new Date(v.timestamp), ...(v.headers && { headers: v.headers }),
        ...(v.headers?.['X-Goog-Content-SHA256'] && { payloadHash: v.headers['X-Goog-Content-SHA256'] }),
      })
      const parts = (u: string) => { const [address, query = ''] = u.split('?'); return { address, query: query.split('&').filter(p => !p.startsWith('X-Goog-Signature=')).sort() } }
      expect(parts(signed.href)).toEqual(parts(v.expectedUrl))
      expect(covers(privateKey, v.expectedStringToSign, signed.searchParams.get('X-Goog-Signature')!)).toBe(true)
      expect(covers(vectors.publicKey, v.expectedStringToSign, new URL(v.expectedUrl).searchParams.get('X-Goog-Signature')!)).toBe(true)
    })
  }
  it('signs assertions as RFC 7523 demands', () => {
    const [head, claims, signature] = createAssertion(account, ['scope-a', 'scope-b'], 1_700_000_000_500).split('.')
    const json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString()) as unknown
    expect(json(head!)).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'k1' })
    expect(json(claims!)).toEqual({ iss: vectors.clientEmail, scope: 'scope-a scope-b', aud: 'https://oauth2.googleapis.com/token', iat: 1_700_000_000, exp: 1_700_003_600 })
    expect(verify('RSA-SHA256', Buffer.from(`${head}.${claims}`), createPublicKey(account.key), Buffer.from(signature!, 'base64url'))).toBe(true)
  })
})

describe('login', () => {
  let server: GoogleStorage
  let folder: string
  const keyFile = (changes: object = {}, name = 'key.json') => {
    const path = join(folder, name)
    writeFileSync(path, JSON.stringify({ type: 'service_account', project_id: 'test-project', private_key_id: 'k1', private_key: pem, client_email: email, token_uri: `${server.origin}/token`, ...changes }))
    return path
  }
  beforeAll(() => { folder = mkdtempSync(join(tmpdir(), 'uploadduck-gcs-')) })
  afterAll(() => rmSync(folder, { recursive: true }))
  beforeEach(async () => {
    server = new GoogleStorage()
    await server.start()
    server.account = { email, key: privateKey }
    server.addBucket('one'); server.addBucket('two')
    return async () => { expect(server.violations).toEqual([]); await server.stop() }
  })

  it('uses OAuth and the project ID', async () => {
    const { session, context } = await open(server)
    expect((await listAll(session, root)).map(i => [i.path, i.type])).toEqual([['/one', 'volume'], ['/two', 'volume']])
    expect(context.saved).toEqual([{ username: 'test-project' }])
    await session.close()
  })
  it('refreshes a rejected token once for parallel requests', async () => {
    server.tokens.clear()
    server.tokens.add('fresh')
    let refreshed = 0
    const { session } = await open(server, { oauth: { refresh: async () => { refreshed++; await new Promise(r => setTimeout(r, 20)); return { accessToken: 'fresh' } } } })
    expect(refreshed).toBe(1)
    server.tokens.clear()
    server.tokens.add('test-token')
    await session.close()
    const again = await open(server, { oauth: { refresh: async () => { refreshed++; await new Promise(r => setTimeout(r, 20)); return { accessToken: 'newer' } } } })
    server.tokens.clear()
    server.tokens.add('newer')
    refreshed = 0
    await Promise.all(Array.from({ length: 8 }, () => listAll(again.session, root)))
    expect(refreshed).toBe(1)
    await again.session.close()
  })
  it('asks for the project, and again when it is wrong', async () => {
    const { session, context } = await open(server, { credentials: {}, answers: [{ username: 'wrong' }, { username: 'test-project' }] })
    expect(context.prompts.map(p => p.reason)).toEqual(['Enter the ID of your project, or choose the JSON key file of a service account.', 'Unknown project id: wrong'])
    expect(context.saved).toEqual([{ username: 'test-project' }])
    await session.close()
  })
  it('asks for consent again when the token lacks a permission', async () => {
    server.before = r => r.headers.authorization === 'Bearer test-token' ? { status: 403, reason: 'insufficientPermissions', message: 'Request had insufficient authentication scopes.' } : undefined
    server.tokens.add('complete')
    const forced: (boolean | undefined)[] = []
    const { session } = await open(server, { oauth: { authorize: async (_h, _d, _c, o) => { forced.push(o?.force); return { accessToken: o?.force ? 'complete' : 'test-token' } } } })
    expect(forced).toEqual([undefined, true])
    expect((await listAll(session, root)).length).toBe(2)
    await session.close()
  })
  it('opens a single bucket without project or permission to list buckets', async () => {
    server.denied.add('buckets.list').add('buckets.get')
    const { session, context } = await open(server, { credentials: {} }, { defaultPath: '/one' })
    expect(context.prompts).toEqual([])
    expect(await session.features.stat({ path: '/one', type: 'volume' })).toMatchObject({ type: 'volume', name: 'one' })
    expect(await listAll(session, { path: '/one', type: 'volume' })).toEqual([])
    await expect(listAll(session, root)).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('project ID') })
    await session.close()
  })
  it('reports missing permission to list buckets with the message of the server', async () => {
    server.denied.add('buckets.list')
    const { session } = await open(server)
    await expect(listAll(session, root)).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('does not have buckets.list access') })
    await session.close()
  })

  it('logs in with the key of a service account', async () => {
    const { session, context } = await open(server, { credentials: { identityFile: keyFile() }, oauth: { authorize: async () => { throw new Error('unexpected') } } })
    expect((await listAll(session, root)).length).toBe(2)
    expect(server.requests.filter(r => r.path === '/token').length).toBe(1)
    // The next token is requested after the server has forgotten the first one.
    server.tokens.clear()
    expect((await listAll(session, root)).length).toBe(2)
    expect(server.requests.filter(r => r.path === '/token').length).toBe(2)
    const log = context.lines.map(l => l.line).join('\n')
    expect(log).not.toMatch(/service-[0-9a-f]{12}|eyJ|PRIVATE KEY/)
    await session.close()
  })
  it('accepts the content of a key in place of a password', async () => {
    const { session } = await open(server, { credentials: { password: readFileSync(keyFile(), 'utf8') } })
    expect((await listAll(session, root)).length).toBe(2)
    await session.close()
  })
  it('asks again for unusable keys without quoting them', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const files = [
      join(folder, 'missing.json'), keyFile({ type: 'authorized_user' }, 'user.json'), keyFile({ private_key: '-----BEGIN PRIVATE KEY-----\nc2VjcmV0\n-----END PRIVATE KEY-----\n' }, 'damaged.json'),
      keyFile({ private_key: other }, 'other.json'), keyFile({}, 'good.json'),
    ]
    const { session, context } = await open(server, { credentials: { identityFile: files[0]! }, answers: files.slice(1).map(identityFile => ({ identityFile })) })
    expect(context.prompts.map(p => p.reason)).toEqual([
      `Cannot read the key file ${files[0]}`, 'The file is not a JSON key of a Google service account', 'The private key of the service account is damaged', 'Invalid JWT Signature.',
    ])
    await session.close()
  })
})
