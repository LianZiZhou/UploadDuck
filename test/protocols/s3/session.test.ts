import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { checksumOf, hexToBase64 } from '../../../src/protocols/s3/checksum.ts'
import { S3Session } from '../../../src/protocols/s3/session.ts'
import type { AwsCredentials, AwsLogin } from '../../../src/protocols/s3/types.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { connect, createSession, plain } from './peer.ts'
import type { ConnectOptions } from './peer.ts'

interface Seen { method: string; host: string; path: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: Buffer }
interface Answer { status?: number; headers?: Record<string, string>; body?: string | Buffer; /** Close the connection after the body. */ cut?: boolean }
/** Answers one request; undefined continues with the next handler. */
type Handler = (r: Seen) => Answer | undefined

const xml = (body: string) => '<?xml version="1.0" encoding="UTF-8"?>\n' + body
const fail = (status: number, code: string, extra = '', headers: Record<string, string> = {}): Answer => ({ status, headers, body: xml(`<Error><Code>${code}</Code><Message>${code} message</Message>${extra}</Error>`) })
const volume = (path: string): PathRef => ({ path, type: 'volume' })
const MIB = 1024 * 1024

const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c() })

/** Behaviour of Amazon and of compatible stores that moto does not show. */
async function mock(...handlers: Handler[]) {
  const seen: Seen[] = []
  const answer = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => {
    const url = new URL(req.url!, 'http://x')
    const r: Seen = { method: req.method!, host: req.headers.host!, path: url.pathname, query: url.searchParams, headers: req.headers, body }
    seen.push(r)
    for (const handler of handlers) {
      const a = handler(r)
      if (!a) continue
      const content = Buffer.from(a.body as string ?? '')
      res.writeHead(a.status ?? 200, { 'content-length': String(a.cut ? content.length + 10 : content.length), ...a.headers })
      if (a.cut) { res.write(content); setTimeout(() => res.destroy(), 50) } else res.end(r.method === 'HEAD' ? undefined : content)
      return
    }
    res.writeHead(501).end(xml(`<Error><Code>NotImplemented</Code><Message>${r.method} ${req.url}</Message></Error>`))
  }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => { chunks.push(c) }).on('end', () => answer(req, res, Buffer.concat(chunks))).on('error', () => { /* the client gave up */ })
  })
  // Like Amazon: decide on the headers and ask for the body only when the request is acceptable.
  server.on('checkContinue', (req, res) => {
    const url = new URL(req.url!, 'http://x')
    const early = handlers.map(h => h({ method: 'EARLY', host: req.headers.host!, path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.alloc(0) })).find(Boolean)
    if (early) { seen.push({ method: 'EARLY', host: req.headers.host!, path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.alloc(0) }); res.writeHead(early.status!, early.headers); res.end(early.body); return }
    res.writeContinue()
    server.emit('request', req, res)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  cleanup.push(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address() as AddressInfo
  return { seen, port, connect: async (o: ConnectOptions = {}) => { const s = await connect(port, o); cleanup.push(() => s.close()); seen.length = 0; return s }, session: (o: ConnectOptions = {}) => createSession(port, o) }
}

const buckets: Handler = r => r.method === 'GET' && r.path === '/' && r.host.startsWith('s3.') && !r.query.has('location') ? { body: xml('<ListAllMyBucketsResult><Buckets><Bucket><Name>one</Name><CreationDate>2020-01-02T03:04:05.000Z</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>') } : undefined
const region = (name: string): Handler => r => r.method === 'HEAD' && r.path === '/' ? { headers: { 'x-amz-bucket-region': name } } : undefined
const plainBuckets: Handler = r => r.method === 'GET' && r.path === '/' ? { body: xml('<ListAllMyBucketsResult><Buckets/></ListAllMyBucketsResult>') } : undefined

describe('S3 requests', () => {
  it('moves an upload to the right region before the stream is touched', async () => {
    let actual = 'eu-west-1'
    const data = randomBytes(2 * MIB)
    const server = await mock(buckets, r => region(actual)(r), r => {
      if (!['EARLY', 'PUT'].includes(r.method)) return undefined
      if (!r.host.includes(actual)) return fail(301, 'PermanentRedirect', '<Endpoint>one.s3-eu-north-1.amazonaws.com</Endpoint>', { 'x-amz-bucket-region': actual })
      return r.method === 'PUT' ? { headers: { etag: '"abc"' } } : undefined
    })
    const s = await server.connect()
    expect(await s.bucketRegion('one')).toBe('eu-west-1')
    actual = 'eu-north-1'
    await s.features.write!(file('/one/a.bin'), bufferStream(data), { size: data.length })
    const uploads = server.seen.filter(r => r.path === '/a.bin')
    expect(uploads.map(r => [r.method, r.host])).toEqual([['EARLY', 'one.s3.dualstack.eu-west-1.amazonaws.com'], ['PUT', 'one.s3.dualstack.eu-north-1.amazonaws.com']])
    expect(uploads[1]!.headers.authorization).toContain('/eu-north-1/s3/')
    expect(await s.bucketRegion('one')).toBe('eu-north-1')
  })
  it('follows the redirect for a bucket whose host name is not known yet', async () => {
    const server = await mock(buckets, region('eu-west-1'), r => r.path !== '/new.txt' ? undefined
      : r.host.includes('dualstack') ? fail(307, 'TemporaryRedirect', '<Endpoint>one.s3-eu-west-1.amazonaws.com</Endpoint>', { location: 'https://one.s3-eu-west-1.amazonaws.com/new.txt?x=1' }) : { body: 'content' })
    const s = await server.connect()
    expect((await readAll(await s.features.read(file('/one/new.txt')))).toString()).toBe('content')
    expect(server.seen.at(-1)).toMatchObject({ host: 'one.s3-eu-west-1.amazonaws.com', path: '/new.txt' })
  })
  it('learns the region of a compatible store from its error', async () => {
    const server = await mock(r => /\/fr-par\/s3\//.test(r.headers.authorization ?? '') ? undefined : fail(400, 'AuthorizationHeaderMalformed', '<Region>fr-par</Region>'), plainBuckets)
    const s = await server.connect({ descriptor: plain })
    expect(s.region).toBe('fr-par')
    await server.connect({ descriptor: { ...plain, regions: ['ams', 'nl-ams'], defaultHostname: 's3.nl-ams.example.com' } }).then(o => expect(o.region).toBe('fr-par'))
    const { session } = server.session({ descriptor: { ...plain, regions: ['ams', 'nl-ams'], defaultHostname: 's3.nl-ams.example.com' } })
    expect(session.region).toBe('nl-ams')
  })
  it('renews expired credentials once and passes on what was rejected', async () => {
    const used: (AwsCredentials | undefined)[] = []
    let token = 'old'
    class Temporary extends S3Session {
      protected override login(): AwsLogin {
        return { interactive: false, prompt: { title: '', fields: {} }, complete: () => true, provider: () => ({ get: async () => ({ accessKeyId: 'ASIA', secretAccessKey: 'x', sessionToken: token }), invalidate: c => { used.push(c); token = 'new' } }) }
      }
    }
    const server = await mock(r => r.headers['x-amz-security-token'] === 'old' ? fail(400, 'ExpiredToken') : undefined, plainBuckets)
    const { session, context } = server.session({ descriptor: plain })
    const s = new Temporary(session.host, plain, context)
    cleanup.push(() => s.close())
    await s.connect()
    expect(used).toMatchObject([{ sessionToken: 'old' }])
    expect(server.seen.map(r => r.headers['x-amz-security-token'])).toEqual(['old', 'new'])
    expect(context.lines.some(l => l.line.includes('old') || /Signature=[0-9a-f]{64}/.test(l.line))).toBe(false)
  })
  it('repeats throttled requests as configured', async () => {
    let n = 0
    const server = await mock(plainBuckets, r => r.path === '/b/a' ? n++ < 1 ? fail(503, 'SlowDown', '', { 'retry-after': '0' }) : { headers: { 'content-length': '1' }, body: 'x' } : undefined)
    const s = await server.connect({ descriptor: plain, options: { 'connection.retry': '1' } })
    expect((await readAll(await s.features.read(file('/b/a')))).toString()).toBe('x')
    n = -5
    await expect(s.features.read(file('/b/a'))).rejects.toMatchObject({ code: 'retriable', status: 503 })
  })
  it('asks for the reason when HEAD is rejected', async () => {
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? { status: 403 } : r.path === '/b/a' ? fail(403, 'AllAccessDisabled') : undefined)
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.stat(file('/b/a'))).rejects.toMatchObject({ code: 'access-denied', message: 'AllAccessDisabled message' })
    expect(server.seen.map(r => [r.method, r.headers.range])).toEqual([['HEAD', undefined], ['GET', 'bytes=0-0']])
  })
  it('maps errors to what the user can do', async () => {
    let answer: Answer = {}
    const server = await mock(plainBuckets, r => r.path.startsWith('/b/') ? answer : undefined)
    const s = await server.connect({ descriptor: plain })
    const cases: [number, string, string][] = [
      [404, 'NoSuchKey', 'not-found'], [404, 'NoSuchBucket', 'not-found'], [403, 'AccessDenied', 'access-denied'], [403, 'InvalidAccessKeyId', 'login-failure'], [403, 'SignatureDoesNotMatch', 'login-failure'],
      [400, 'ExpiredToken', 'expired-token'], [403, 'InvalidObjectState', 'unsupported'], [409, 'OperationAborted', 'conflict'], [500, 'InternalError', 'retriable'], [501, 'NotImplemented', 'unsupported'],
      [400, 'KeyTooLongError', 'invalid-filename'], [403, 'QuotaExceeded', 'quota-exceeded'], [400, 'SomethingNew', 'invalid-argument'],
    ]
    for (const [status, code, expected] of cases) {
      answer = fail(status, code)
      await expect(s.features.read(file('/b/a'))).rejects.toMatchObject({ name: 'BackendError', code: expected, status, path: '/b/a' })
    }
    answer = { status: 403, body: xml('<Error><Code>AccessDenied</Code><Message>Access Denied because object protected by object lock.</Message></Error>') }
    await expect(s.features.delete!.run([file('/b/a')])).rejects.toMatchObject({ code: 'locked' })
    answer = { status: 502, body: '<html>Bad gateway' }
    await expect(s.features.read(file('/b/a'))).rejects.toMatchObject({ code: 'retriable' })
  })
  it('reports lost connections and cancellation while reading', async () => {
    const server = await mock(plainBuckets, r => r.path === '/b/a' ? { body: Buffer.alloc(100_000), cut: true } : undefined)
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.read(file('/b/a')).then(readAll)).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost' })
    const abort = new AbortController()
    const stream = await s.features.read(file('/b/a'), { signal: abort.signal })
    abort.abort()
    await expect(readAll(stream)).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
  })
  it('refuses names that HTTP would change', async () => {
    const server = await mock(plainBuckets)
    const s = await server.connect({ descriptor: plain })
    await expect(s.request({ method: 'DELETE', bucket: 'b', key: 'a/../c' })).rejects.toMatchObject({ code: 'invalid-filename' })
    expect(server.seen).toEqual([])
  })
})

describe('S3 login', () => {
  it('accepts keys that may not list buckets, but not a denied anonymous login', async () => {
    const server = await mock(() => fail(403, 'AccessDenied'))
    const s = await server.connect({ descriptor: plain })
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'access-denied' })
    const { session, context } = server.session({ descriptor: plain, credentials: { anonymous: true }, host: { defaultPath: 'private/folder' } })
    await expect(session.connect()).rejects.toMatchObject({ code: 'login-canceled' })
    expect(context.prompts).toHaveLength(1)
    expect(server.seen.at(-1)).toMatchObject({ path: '/private' })
    expect(server.seen.at(-1)!.query.get('prefix')).toBe('folder/')
    expect(server.seen.at(-1)!.headers.authorization).toBeUndefined()
  })
  it('checks only the bucket of the default path', async () => {
    const server = await mock(region('eu-west-1'), r => r.query.has('list-type') ? { body: xml('<ListBucketResult/>') } : undefined)
    const { session } = server.session({ host: { defaultPath: '/one' } })
    cleanup.push(() => session.close())
    await session.connect()
    expect(server.seen.map(r => `${r.method} ${r.host}`)).toEqual(['HEAD one.s3.dualstack.us-east-1.amazonaws.com', 'GET one.s3.dualstack.eu-west-1.amazonaws.com'])
  })
})

describe('S3 hosts', () => {
  const host = (hostname: string, o: ConnectOptions = {}) => createSession(1, { ...o, host: { hostname, ...o.host } }).session
  it('recognises the endpoints of Amazon', () => {
    const parse = (h: string) => { const { aws, region, bucket, dnsSuffix } = host(h).endpoint; return { aws, region, bucket, suffix: dnsSuffix } }
    expect(parse('s3.amazonaws.com')).toEqual({ aws: true, region: undefined, bucket: undefined, suffix: 'amazonaws.com' })
    for (const h of ['s3.eu-west-1.amazonaws.com', 's3-eu-west-1.amazonaws.com', 's3.dualstack.eu-west-1.amazonaws.com']) expect(parse(h)).toMatchObject({ aws: true, region: 'eu-west-1', bucket: undefined })
    expect(parse('my.bucket.s3.us-gov-west-1.amazonaws.com')).toMatchObject({ region: 'us-gov-west-1', bucket: 'my.bucket' })
    expect(parse('b.s3.cn-north-1.amazonaws.com.cn')).toMatchObject({ aws: true, region: 'cn-north-1', bucket: 'b', suffix: 'amazonaws.com.cn' })
    expect(parse('point-123456789012.s3-accesspoint.eu-west-1.amazonaws.com')).toMatchObject({ aws: true, region: 'eu-west-1', bucket: 'point-123456789012' })
    expect(parse('bucket.vpce-1a2b3c4d-5e6f.s3.us-east-1.vpce.amazonaws.com')).toMatchObject({ aws: true, region: 'us-east-1', bucket: undefined })
    expect(parse('minio.example.com')).toMatchObject({ aws: false, region: undefined })
    expect(parse('s3.eu-central-003.backblazeb2.com')).toMatchObject({ aws: false, region: 'eu-central-003' })
    expect(parse('0123.r2.cloudflarestorage.com')).toMatchObject({ aws: false, region: 'auto' })
  })
  it('builds public URLs without network', () => {
    const url = (h: string, bucket = 'bbb', o: ConnectOptions = {}) => host(h, o).publicUrl(bucket, 'a b/ü').href
    expect(url('s3.amazonaws.com')).toBe('https://bbb.s3.amazonaws.com/a%20b/%C3%BC')
    expect(url('s3.cn-north-1.amazonaws.com.cn')).toBe('https://bbb.s3.cn-north-1.amazonaws.com.cn/a%20b/%C3%BC')
    expect(url('bucket.vpce-1a2b3c4d-5e6f.s3.us-east-1.vpce.amazonaws.com')).toBe('https://bbb.bucket.vpce-1a2b3c4d-5e6f.s3.us-east-1.vpce.amazonaws.com/a%20b/%C3%BC')
    expect(url('point-1.s3-accesspoint.eu-west-1.amazonaws.com', 'point-1')).toBe('https://point-1.s3-accesspoint.eu-west-1.amazonaws.com/a%20b/%C3%BC')
    expect(url('minio.example.com', 'bbb', { host: { port: 9000 } })).toBe('https://bbb.minio.example.com:9000/a%20b/%C3%BC')
    expect(url('minio.example.com', 'bbb', { options: { 's3.bucket.virtualhost.disable': 'true' } })).toBe('https://minio.example.com/bbb/a%20b/%C3%BC')
    expect(url('127.0.0.1')).toBe('https://127.0.0.1/bbb/a%20b/%C3%BC')
  })
  it('puts the context of a profile in front of every path', async () => {
    const server = await mock(r => r.path === '/services/Walrus/' ? { body: xml('<ListAllMyBucketsResult><Buckets/></ListAllMyBucketsResult>') } : r.path === '/services/Walrus/b/a' ? { body: 'x' } : undefined)
    const s = await server.connect({ descriptor: { ...plain, context: 'services/Walrus/' } })
    expect((await readAll(await s.features.read(file('/b/a')))).toString()).toBe('x')
  })
  it('takes a host that answers with a listing for one bucket', async () => {
    const server = await mock(r => r.method === 'GET' && r.path === '/' ? { body: xml('<ListBucketResult><Name>site</Name><Contents><Key>index.html</Key><Size>3</Size></Contents></ListBucketResult>') } : undefined)
    const s = await server.connect({ descriptor: { ...plain, defaultHostname: 'd111.cloudfront.example' }, credentials: { anonymous: true } })
    expect(await s.features.home()).toEqual({ path: '/site', type: 'volume' })
    expect((await listAll(s, folder('/site'))).map(i => i.path)).toEqual(['/site/index.html'])
    expect(server.seen[0]).toMatchObject({ path: '/', host: expect.stringContaining('d111.cloudfront.example') })
  })
  it('knows documented limits of providers', async () => {
    const server = await mock(plainBuckets)
    const multipart = async (hostname: string) => (await server.connect({ descriptor: { ...plain, defaultHostname: hostname } })).features.multipart!
    for (const h of ['0123.r2.cloudflarestorage.com', 's3.eu-central-1.s4.mega.io', 'oos.eu-west-2.outscale.com']) expect((await multipart(h)).partMultiple).toBe('equal')
    const scaleway = await multipart('s3.fr-par.scw.cloud')
    expect([scaleway.maxParts, scaleway.partSize(100 * 1024 * MIB)]).toEqual([1000, 103 * MIB])
    const other = await multipart('minio.example.com')
    expect([other.partMultiple, other.maxParts, other.partSize(1), other.partSize(1024 * 1024 * MIB)]).toEqual([undefined, 10_000, 10 * MIB, 105 * MIB])
  })
})

describe('S3 operations', () => {
  it('tells folders with nothing but old versions apart', async () => {
    const server = await mock(plainBuckets, r => r.query.has('versions') ? { body: xml('<ListVersionsResult><IsTruncated>false</IsTruncated>'
      + '<DeleteMarker><Key>a.txt</Key><VersionId>3</VersionId><IsLatest>true</IsLatest><LastModified>2024-01-03T00:00:00.000Z</LastModified></DeleteMarker><Version><Key>a.txt</Key><VersionId>2</VersionId><IsLatest>false</IsLatest><LastModified>2024-01-02T00:00:00.000Z</LastModified><Size>5</Size></Version>'
      + '<Version><Key>b.txt</Key><VersionId>9</VersionId><IsLatest>true</IsLatest><Size>1</Size></Version><CommonPrefixes><Prefix>gone/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>here/</Prefix></CommonPrefixes></ListVersionsResult>') }
      : r.query.has('uploads') ? { body: xml('<ListMultipartUploadsResult/>') }
        : r.query.get('list-type') === '2' ? { body: xml('<ListBucketResult><CommonPrefixes><Prefix>here/</Prefix></CommonPrefixes><Contents><Key>b.txt</Key></Contents></ListBucketResult>') } : undefined)
    const s = await server.connect({ descriptor: plain })
    const items: RemoteItem[] = []
    for await (const page of s.features.list(volume('/b'), { versions: true })) items.push(...page)
    expect(items.map(i => [i.name, i.versionId, i.attributes.previousVersion, i.attributes.deleteMarker])).toEqual([
      ['gone', undefined, true, undefined], ['here', undefined, undefined, undefined], ['a.txt', '3', true, true], ['a.txt', '2', true, undefined], ['b.txt', undefined, undefined, undefined],
    ])
  })
  it('lists stores without versions and without version 2 of the API', async () => {
    const keys = Array.from({ length: 5 }, (_, i) => `k${i}`)
    const server = await mock(plainBuckets, r => {
      if (r.query.has('versions')) return fail(501, 'NotImplemented')
      // Ignores list-type, encoding-type and does not send NextMarker.
      const rest = keys.filter(k => k > (r.query.get('marker') ?? ''))
      return { body: xml(`<ListBucketResult><IsTruncated>${rest.length > 2}</IsTruncated>${rest.slice(0, 2).map(k => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}</ListBucketResult>`) }
    })
    const s = await server.connect({ descriptor: plain })
    const items: string[] = []
    for await (const page of s.features.list(volume('/b'), { versions: true })) items.push(...page.map(i => i.name))
    expect(items).toEqual(keys)
  })
  it('decodes keys that XML cannot represent', async () => {
    const server = await mock(plainBuckets, r => r.query.get('encoding-type') === 'url' ? { body: xml('<ListBucketResult><EncodingType>url</EncodingType><Contents><Key>a+b%2Bc%01%C3%BC</Key></Contents></ListBucketResult>') } : undefined, r => r.method === 'DELETE' ? { status: 204 } : undefined)
    const s = await server.connect({ descriptor: plain })
    const [item] = await listAll(s, volume('/b'))
    expect(item!.name).toBe('a b+c\u0001ü')
    // Cannot be named in the XML of a bulk request either.
    await s.features.delete!.run([item!, { ...item!, path: item!.path + '2' }])
    expect(server.seen.filter(r => r.method !== 'GET').map(r => r.method + ' ' + r.path)).toEqual(['DELETE /b/a%20b%2Bc%01%C3%BC', 'DELETE /b/a%20b%2Bc%01%C3%BC2'])
  })

  const deleted = (body = '') => ({ body: xml(`<DeleteResult>${body}</DeleteResult>`) })
  it('reports the failures of a bulk deletion', async () => {
    const server = await mock(plainBuckets, r => r.query.has('delete') ? deleted('<Error><Key>x</Key><Code>NoSuchKey</Code></Error><Error><Key>y</Key><Code>AccessDenied</Code><Message>No</Message></Error>') : undefined)
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.delete!.run([file('/b/x'), file('/b/y & <z>')])).rejects.toMatchObject({ code: 'access-denied', path: '/b/y', message: 'No' })
    const [request] = server.seen
    expect(request!.body.toString()).toContain('<Object><Key>y &amp; &lt;z&gt;</Key></Object>')
    expect(request!.headers['content-md5']).toBe(hexToBase64(checksumOf('md5', request!.body).hash))
  })
  it('deletes one by one when the server knows no bulk deletion', async () => {
    const server = await mock(plainBuckets, r => r.query.has('delete') ? fail(501, 'NotImplemented') : r.method === 'DELETE' ? { status: 204 } : undefined)
    const s = await server.connect({ descriptor: plain })
    const done: string[] = []
    await s.features.delete!.run([file('/b/1'), file('/b/2')], { onDeleted: i => done.push(i.path) })
    await s.features.delete!.run([file('/b/3'), file('/b/4')])
    expect(server.seen.map(r => r.method)).toEqual(['POST', 'DELETE', 'DELETE', 'DELETE', 'DELETE'])
    expect(done).toEqual(['/b/1', '/b/2'])
  })
  it('asks for a new MFA code for every request that needs one', async () => {
    const server = await mock(plainBuckets, r => r.query.has('versioning') && r.method === 'GET' ? { body: xml('<VersioningConfiguration><Status>Enabled</Status><MfaDelete>Enabled</MfaDelete></VersioningConfiguration>') } : undefined,
      r => r.method === 'GET' ? undefined : /^arn:mfa \d{6}$/.test(String(r.headers['x-amz-mfa'])) ? deleted() : fail(403, 'AccessDenied'))
    const answers = ['111111', '222222', '333333'].map(password => ({ username: 'arn:mfa', password }))
    const { session: s, context } = server.session({ descriptor: plain, answers })
    cleanup.push(() => s.close())
    await s.connect()
    await s.features.delete!.run([{ ...file('/b/1'), versionId: 'v1' }, { ...file('/b/2'), versionId: 'v2' }])
    await s.features.delete!.run([{ ...file('/b/1'), versionId: 'v0' }])
    await s.features.versioning!.config!.set(volume('/b'), { enabled: false })
    expect(server.seen.map(r => r.headers['x-amz-mfa']).filter(Boolean)).toEqual(['arn:mfa 111111', 'arn:mfa 222222', 'arn:mfa 333333'])
    expect(context.prompts[1]!.fields.username!.value).toBe('arn:mfa')
    expect(server.seen.at(-1)!.body.toString()).toBe('<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Suspended</Status></VersioningConfiguration>')
    // Without version id nothing is lost, so no code is needed.
    await expect(s.features.delete!.run([file('/b/1')])).rejects.toMatchObject({ code: 'access-denied' })
  })

  it('recognises failures behind a successful status', async () => {
    const server = await mock(plainBuckets, r => r.method === 'HEAD' ? r.path === '/b/from' ? { headers: { 'content-length': '5' } } : { status: 404 } : undefined, r => r.query.has('acl') ? fail(501, 'NotImplemented') : undefined,
      r => r.headers['x-amz-copy-source'] || r.query.has('uploadId') ? { body: xml('   <Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>') } : undefined)
    const s = await server.connect({ descriptor: plain })
    await expect(s.features.copy!.run(file('/b/from'), file('/b/to'))).rejects.toMatchObject({ code: 'retriable' })
    await expect(s.features.multipart!.complete({ id: 'u', file: file('/b/x') }, [{ number: 1, size: 5, etag: 'e' }])).rejects.toMatchObject({ code: 'retriable' })
  })
  it('accepts a completion whose first answer got lost', async () => {
    const server = await mock(plainBuckets, r => r.query.has('uploadId') ? fail(404, 'NoSuchUpload') : r.method === 'HEAD' ? { headers: { 'content-length': '5', etag: '"0123-2"' } } : undefined)
    const s = await server.connect({ descriptor: plain })
    const parts = [{ number: 1, size: 3, etag: 'a' }, { number: 2, size: 2, etag: 'b' }]
    expect((await s.features.multipart!.complete({ id: 'u', file: file('/b/x') }, parts)).attributes).toMatchObject({ size: 5, etag: '0123-2' })
    await expect(s.features.multipart!.complete({ id: 'u', file: file('/b/x') }, parts.slice(1))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('notices content that a compatible store received differently', async () => {
    const server = await mock(plainBuckets, r => r.method === 'PUT' ? { headers: { etag: '"d41d8cd98f00b204e9800998ecf8427e"', ...(r.path === '/b/kms' && { 'x-amz-server-side-encryption': 'aws:kms' }) } } : undefined)
    const s = await server.connect({ descriptor: plain })
    const write = (path: string, size: number) => s.features.write!(file(path), bufferStream(Buffer.alloc(size)), { size })
    for (const size of [10, 2 * MIB]) await expect(write('/b/a', size)).rejects.toMatchObject({ code: 'checksum-mismatch' })
    await write('/b/kms', 10)
    expect(server.seen[0]!.headers['x-amz-checksum-crc64nvme']).toBeUndefined()
  })
  it('releases the source when an upload fails or is canceled', async () => {
    const server = await mock(plainBuckets, r => r.method === 'EARLY' && r.path === '/b/denied' ? fail(403, 'AccessDenied') : undefined, r => r.query.has('uploads') ? { body: xml('<R><UploadId>u</UploadId></R>') } : r.method === 'DELETE' ? { status: 204 } : undefined)
    const s = await server.connect({ descriptor: plain })
    const denied = bufferStream(Buffer.alloc(2 * MIB))
    await expect(s.features.write!(file('/b/denied'), denied, { size: 2 * MIB })).rejects.toMatchObject({ code: 'access-denied', message: 'AccessDenied message' })
    expect(denied.destroyed).toBe(true)
    const abort = new AbortController()
    const endless = new Readable({ read() {} })
    const running = s.features.write!(file('/b/a'), endless, { size: 3 * MIB, signal: abort.signal })
    setTimeout(() => abort.abort(), 50)
    await expect(running).rejects.toMatchObject({ code: 'canceled' })
    expect(endless.destroyed).toBe(true)
    for (const size of [10, undefined]) {
      const stalled = new Readable({ read() {} })
      const stop = new AbortController()
      const waiting = s.features.write!(file('/b/a'), stalled, { ...(size && { size }), signal: stop.signal })
      setTimeout(() => stop.abort(), 50)
      await expect(waiting).rejects.toMatchObject({ code: 'canceled' })
    }
  })

  it('shows ACLs read-only where the bucket has them disabled', async () => {
    const policy = '<AccessControlPolicy xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><Owner><ID>me</ID></Owner><AccessControlList><Grant><Grantee xsi:type="CanonicalUser"><ID>me</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>'
    const server = await mock(buckets, region('us-east-1'), r => r.query.has('ownershipControls') ? { body: xml('<OwnershipControls><Rule><ObjectOwnership>BucketOwnerEnforced</ObjectOwnership></Rule></OwnershipControls>') } : r.query.has('acl') && r.method === 'GET' ? { body: xml(policy) } : undefined)
    const s = await server.connect()
    expect((await s.features.acl!.get(file('/one/a'))).entries).toEqual([{ kind: 'canonicalUser', identifier: 'me', role: 'FULL_CONTROL', editable: false }])
    await expect(s.features.share!.download!.create(file('/one/a'))).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('Object Ownership') })
  })
  it('lets the log delivery group write before it enables logging', async () => {
    let allowed = false
    const server = await mock(buckets, region('us-east-1'), r => {
      if (r.query.has('acl')) { if (r.method === 'PUT') { allowed = /LogDelivery/.test(r.body.toString()); return {} } return { body: xml('<AccessControlPolicy><Owner><ID>me</ID></Owner><AccessControlList/></AccessControlPolicy>') } }
      if (r.query.has('ownershipControls')) return fail(404, 'OwnershipControlsNotFoundError')
      return r.query.has('logging') && r.method === 'PUT' ? allowed ? {} : fail(400, 'InvalidTargetBucketForLogging') : undefined
    })
    const s = await server.connect()
    await s.features.logging!.set(volume('/one'), { enabled: true, target: 'logs' })
    expect(allowed).toBe(true)
  })
  it('does not take ETags of content encrypted with KMS for checksums', async () => {
    const etag = '0123456789abcdef0123456789abcdef'
    const server = await mock(plainBuckets, r => r.query.has('encryption') ? { body: xml(`<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>${r.path === '/kms' ? 'aws:kms' : 'AES256'}</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>`) }
      : r.query.has('list-type') ? { body: xml(`<ListBucketResult><Contents><Key>a</Key><ETag>"${etag}"</ETag></Contents></ListBucketResult>`) }
        : r.method === 'HEAD' ? { headers: { etag: `"${etag}"`, ...(r.path === '/aes/secret' && { 'x-amz-server-side-encryption': 'aws:kms' }) } } : undefined)
    const s = await server.connect({ descriptor: plain })
    const checksum = async (p: Promise<RemoteItem[]>) => (await p)[0]!.attributes.checksum
    expect(await checksum(listAll(s, volume('/aes')))).toEqual({ algorithm: 'md5', hash: etag })
    expect(await checksum(listAll(s, volume('/kms')))).toBeUndefined()
    expect((await s.features.stat(file('/aes/a'))).attributes.checksum).toEqual({ algorithm: 'md5', hash: etag })
    expect((await s.features.stat(file('/aes/secret'))).attributes.checksum).toBeUndefined()
  })
  it('pays for requests to buckets of others unless told otherwise', async () => {
    const server = await mock(buckets, region('us-east-1'), r => r.path === '/a' ? { body: 'x' } : undefined)
    for (const [value, expected] of [['true', 'requester'], ['false', undefined]] as const) {
      const s = await server.connect({ options: { 's3.bucket.requesterpays': value } })
      await readAll(await s.features.read(file('/one/a')))
      expect(server.seen.at(-1)!.headers['x-amz-request-payer']).toBe(expected)
    }
  })
  it('offers only what the store can do', async () => {
    const server = await mock(plainBuckets, buckets)
    const other = (await server.connect({ descriptor: plain })).features
    expect([other.cdn, other.restore, other.transferAcceleration, other.logging]).toEqual([undefined, undefined, undefined, undefined])
    expect(other.checksumAlgorithm).toBe('sha256')
    const aws = (await server.connect()).features
    expect(aws.cdn?.name).toMatch(/CloudFront/)
    expect(aws.checksumAlgorithm).toBe('crc64nvme')
    expect(aws.restore && aws.transferAcceleration && aws.logging).toBeTruthy()
    expect(aws.location!.options()).toContainEqual({ id: 'eu-central-1', label: 'EU (Frankfurt)' })
    expect(aws.storageClass!.options().map(c => c.id)).toContain('DEEP_ARCHIVE')
  })
})
