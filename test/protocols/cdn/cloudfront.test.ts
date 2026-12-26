import { spawnSync } from 'node:child_process'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { CdnDistribution, PathRef } from '../../../src/core/contracts/index.ts'
import { HttpClient } from '../../../src/core/net/http.ts'
import { createCloudFrontCdn, createCustomOriginCdn } from '../../../src/protocols/cdn/index.ts'
import { invalidationPath } from '../../../src/protocols/cdn/cloudfront.ts'
import { clearSharedProviders } from '../../../src/protocols/s3/auth/index.ts'
import { staticProvider } from '../../../src/protocols/s3/auth/provider.ts'
import { signRequest } from '../../../src/protocols/s3/signer.ts'
import type { AwsCredentials, S3Access } from '../../../src/protocols/s3/types.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContextOptions } from '../../support/context.ts'
import { S3, awsFolder } from '../s3-auth/support/env.ts'
import { PYTHON, hasPython, python, startMoto } from '../s3-auth/support/python.ts'
import type { Moto } from '../s3-auth/support/python.ts'

const KEYS: AwsCredentials = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'secret' }
const PRELUDE = `
import boto3, json, sys
c = lambda s: boto3.client(s, region_name='us-east-1', endpoint_url=sys.argv[1], aws_access_key_id='test', aws_secret_access_key='test')
cf = c('cloudfront')
out = lambda v: print(json.dumps(v, default=str))
`
const bucket = (name: string): PathRef => ({ path: '/' + name, type: 'volume' })
const file = (path: string): PathRef => ({ path, type: 'file' })

describe('invalidation paths', () => {
  test('escape unsafe characters only', () => {
    expect(invalidationPath('/a b/ü%#?(1)+@!.txt')).toBe('/a%20b/%C3%BC%25%23%3F(1)+@!.txt')
  })
  test('cover names with a tilde, which CloudFront does not support in paths, with a wildcard', () => {
    expect(invalidationPath('/docs/report ~1.txt')).toBe('/docs/report%20*')
    expect(invalidationPath('/~home/a')).toBe('/*')
  })
})

describe.skipIf(!hasPython)('CloudFront', () => {
  let moto: Moto
  let folder: ReturnType<typeof awsFolder>
  beforeAll(async () => { moto = await startMoto(); folder = awsFolder() })
  afterAll(async () => { folder?.remove(); await moto?.stop() })
  beforeEach(async () => { clearSharedProviders(); await moto.reset() })
  const boto = <T>(script: string, ...args: string[]) => python<T>(PRELUDE + script, [moto.url, ...args])
  const config = (id: string) => boto<Record<string, any>>(`out(cf.get_distribution_config(Id=sys.argv[2])['DistributionConfig'])`, id)
  const contextFor = (o: TestContextOptions = {}, endpoint = moto.url) => createTestContext({ ...o, options: { 's3.aws.directory': folder.path, 's3.cloudfront.endpoint': endpoint, ...o.options } })

  /** S3 through moto with path style addresses. */
  function s3Access(context: ReturnType<typeof createTestContext>, credentials = KEYS): S3Access {
    const http = new HttpClient({ context, baseUrl: moto.url, authorize: r => { signRequest(r, { credentials, region: 'eu-central-1', service: 's3' }) } })
    const call: S3Access['request'] = r => {
      const query = Object.entries(r.query ?? {}).map(([k, v]) => `${k}=${v}`).join('&')
      return http.request({ ...(r.method && { method: r.method }), url: `/${r.bucket}?${query}`, ...(r.body !== undefined && { body: r.body }), ...(r.headers && { headers: r.headers }), ...(r.allow && { allow: r.allow }) })
    }
    return {
      credentials: staticProvider(credentials), region: 'eu-central-1', aws: true, dnsSuffix: 'amazonaws.com', request: call,
      xml: async r => (await call(r)).xml(), send: async r => { const x = await call(r); await x.discard(); return x }, bucketRegion: async () => 'eu-central-1', listBuckets: async () => [],
    }
  }
  function cdnFor(o: TestContextOptions = {}, endpoint?: string) {
    const context = contextFor(o, endpoint)
    return createCloudFrontCdn({ host: testHost(S3), context, s3: s3Access(context) })
  }
  /** Relays to moto; `intercept` may answer itself. */
  async function relay(intercept: (method: string, url: string) => { status: number; body: string } | string, loseFirst?: string): Promise<{ url: string; stop(): Promise<void> }> {
    let lost = false
    const server = createServer((req, res) => {
      const verdict = intercept(req.method!, req.url!)
      if (typeof verdict !== 'string') { req.resume(); res.writeHead(verdict.status, { 'content-type': 'text/xml' }).end(verdict.body); return }
      const forward = request(moto.url + verdict, { method: req.method, headers: req.headers }, r => {
        // Executed, but the client never gets to know.
        if (req.method === loseFirst && !lost) { lost = true; r.resume().once('end', () => req.socket.destroy()); return }
        res.writeHead(r.statusCode!, r.headers); r.pipe(res)
      })
      req.pipe(forward)
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => new Promise(done => { server.close(() => done()); server.closeAllConnections() }) }
  }

  /**
   * moto rejects every signature of CloudFront requests, those of boto3 too. This relay computes the expected one with
   * botocore instead and passes on what matches.
   */
  async function verifyingRelay(secrets: Record<string, string>): Promise<{ url: string; verified: string[]; stop(): Promise<void> }> {
    const verified: string[] = []
    const script = `
import json, sys
from datetime import datetime
from unittest import mock
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
r = json.load(sys.stdin)
id, day, region, service, _ = r['headers']['authorization'].split('Credential=')[1].split(',')[0].split('/')
signed = r['headers']['authorization'].split('SignedHeaders=')[1].split(',')[0].split(';')
a = AWSRequest(method=r['method'], url=r['url'], data=r['body'].encode(), headers={k: v for k, v in r['headers'].items() if k in signed and k != 'x-amz-date'})
auth = SigV4Auth(Credentials(id, r['secrets'].get(id, '')), service, region)
with mock.patch('botocore.auth.get_current_datetime', return_value=datetime.strptime(r['headers']['x-amz-date'], '%Y%m%dT%H%M%SZ'), create=True):
  auth.add_auth(a)
print(json.dumps({'expected': a.headers['Authorization'], 'scope': [region, service]}))`
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = Buffer.concat(chunks)
      const r = spawnSync(PYTHON, ['-c', script], { input: JSON.stringify({ method: req.method, url: `http://${req.headers.host}${req.url}`, headers: req.headers, body: body.toString('utf8'), secrets }), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } })
      const { expected = r.stderr, scope } = r.status === 0 ? JSON.parse(r.stdout) as { expected: string; scope: string[] } : {}
      if (expected !== req.headers.authorization || scope?.join() !== 'us-east-1,cloudfront') {
        res.writeHead(403, { 'content-type': 'text/xml' }).end('<ErrorResponse><Error><Type>Sender</Type><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match.</Message></Error></ErrorResponse>')
        return
      }
      verified.push(`${req.method} ${req.url}`)
      request(moto.url + req.url, { method: req.method, headers: req.headers }, m => { res.writeHead(m.statusCode!, m.headers); m.pipe(res) }).end(body)
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, verified, stop: () => new Promise(done => { server.close(() => done()); server.closeAllConnections() }) }
  }

  /** `changes` are merged into the configuration of a distribution for `<name>.s3.amazonaws.com`. */
  const distribution = (name: string, changes = '{}') => boto<string>(`
o = lambda id, domain, **more: dict({'Id': id, 'DomainName': domain, 'S3OriginConfig': {'OriginAccessIdentity': ''}}, **more)
config = {'CallerReference': sys.argv[2] + str(len(cf.list_distributions()['DistributionList'].get('Items', []))), 'Comment': '', 'Enabled': True, 'Origins': {'Quantity': 1, 'Items': [o('main', sys.argv[2] + '.s3.amazonaws.com')]}, 'DefaultCacheBehavior': {'TargetOriginId': 'main', 'ViewerProtocolPolicy': 'allow-all'}}
config.update(${changes})
out(cf.create_distribution(DistributionConfig=config)['Distribution']['Id'])`, name)
  const invalidated = (id: string) => boto<string[][]>(`out([sorted(cf.get_invalidation(DistributionId=sys.argv[2], Id=i['Id'])['Invalidation']['InvalidationBatch']['Paths']['Items']) for i in cf.list_invalidations(DistributionId=sys.argv[2])['InvalidationList'].get('Items', [])])`, id)

  test('leaves distributions alone that use the bucket for some paths only', async () => {
    // A web shop that takes its images from the bucket. Disabling "the distribution of the bucket" must not take it offline.
    const shop = distribution('images', `{'Origins': {'Quantity': 2, 'Items': [o('main', 'images.s3.amazonaws.com'), {'Id': 'shop', 'DomainName': 'shop.example.org', 'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'https-only'}}]}, 'DefaultCacheBehavior': {'TargetOriginId': 'shop', 'ViewerProtocolPolicy': 'allow-all'}, 'CacheBehaviors': {'Quantity': 1, 'Items': [{'PathPattern': '/images/*', 'TargetOriginId': 'main', 'ViewerProtocolPolicy': 'allow-all', 'MinTTL': 0, 'ForwardedValues': {'QueryString': False, 'Cookies': {'Forward': 'none'}}}]}}`)
    const cdn = cdnFor()
    expect(await cdn.read(bucket('images'), 'download')).toMatchObject({ status: 'None', enabled: false })
    const own = await cdn.write(bucket('images'), { method: 'download', enabled: true, status: '', cnames: [] })
    expect(own.id).not.toBe(shop)
    await cdn.write(bucket('images'), { ...own, enabled: false })
    expect(config(shop).Enabled).toBe(true)
  })

  test('changes the distribution that was shown, even if another one would be found now', async () => {
    const first = distribution('photos')
    const cdn = cdnFor()
    const shown = await cdn.read(bucket('photos'), 'download')
    expect(shown.id).toBe(first)
    const off = await cdn.write(bucket('photos'), { ...shown, enabled: false })
    const second = distribution('photos')
    await cdn.write(bucket('photos'), { ...off, indexDocument: 'changed.html' })
    expect([config(first).DefaultRootObject, config(second).DefaultRootObject]).toEqual(['changed.html', ''])
  })

  test('only changes what the user changed when somebody else has been at work', async () => {
    const id = distribution('files', `{'Aliases': {'Quantity': 2, 'Items': ['a.example.org', 'b.example.org']}}`)
    const cdn = cdnFor()
    const shown = await cdn.read(bucket('files'), 'download')
    boto(`
r = cf.get_distribution_config(Id=sys.argv[2])
c = r['DistributionConfig']
c.update({'Enabled': False, 'DefaultRootObject': 'theirs.html', 'Aliases': {'Quantity': 3, 'Items': ['a.example.org', 'b.example.org', 'theirs.example.org']}, 'Logging': {'Enabled': True, 'IncludeCookies': False, 'Bucket': 'theirs.s3.amazonaws.com', 'Prefix': 'x/'}})
cf.update_distribution(Id=sys.argv[2], IfMatch=r['ETag'], DistributionConfig=c); out(1)`, id)
    const after = await cdn.write(bucket('files'), { ...shown, cnames: ['b.example.org', 'ours.example.org'] })
    expect(after).toMatchObject({ enabled: false, indexDocument: 'theirs.html', cnames: ['b.example.org', 'theirs.example.org', 'ours.example.org'], logging: { enabled: true, target: 'theirs', prefix: 'x/' } })
    expect(config(id)).toMatchObject({ Enabled: false, DefaultRootObject: 'theirs.html', Aliases: { Quantity: 3 }, Logging: { Bucket: 'theirs.s3.amazonaws.com' } })
  })

  test.each([['amazonaws.com', 'eu-central-1'], ['amazonaws.com.cn', 'cn-north-1'], ['amazonaws.eu', 'eusc-de-east-1']])('finds the distribution of a bucket in the partition %s', async (dnsSuffix, region) => {
    // As custom origin, because moto takes names of the commercial partition only for buckets.
    // The connection keeps a commercial region: moto has separate distributions for every partition that signs.
    const at = (domain: string) => distribution('files', `{'Origins': {'Quantity': 1, 'Items': [{'Id': 'main', 'DomainName': '${domain}', 'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'https-only'}}]}}`)
    at(`files.s3.${region}.${dnsSuffix}.example.org`)
    const id = at(`files.s3.${region}.${dnsSuffix}`)
    const context = contextFor()
    const cdn = createCloudFrontCdn({ host: testHost(S3), context, s3: { ...s3Access(context), dnsSuffix, bucketRegion: async () => region } })
    expect((await cdn.read(bucket('files'), 'download')).id).toBe(id)
  })

  test('tells website endpoints from buckets in the regions that write them with a dash', async () => {
    const id = distribution('site', `{'Origins': {'Quantity': 1, 'Items': [{'Id': 'main', 'DomainName': 'site.s3-website-us-east-1.amazonaws.com', 'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'http-only'}}]}}`)
    const context = contextFor()
    const cdn = createCloudFrontCdn({ host: testHost(S3), context, s3: { ...s3Access(context), bucketRegion: async () => 'us-east-1' } })
    expect((await cdn.read(bucket('site'), 'download')).status).toBe('None')
    expect((await cdn.read(bucket('site'), 'website-cdn')).id).toBe(id)
  })

  test('redirection rules are not deleted without asking, and folders are cached under their name', async () => {
    boto(`c('s3').create_bucket(Bucket='site'); c('s3').put_bucket_website(Bucket='site', WebsiteConfiguration={'IndexDocument': {'Suffix': 'home.html'}, 'RoutingRules': [{'Condition': {'KeyPrefixEquals': 'docs/'}, 'Redirect': {'ReplaceKeyPrefixWith': 'documents/'}}]}); out(1)`)
    const context = contextFor({ confirm: false })
    const cdn = createCloudFrontCdn({ host: testHost(S3), context, s3: s3Access(context) })
    const site = await cdn.read(bucket('site'), 'website')
    await expect(cdn.write(bucket('site'), { ...site, enabled: false })).rejects.toMatchObject({ code: 'canceled' })
    expect(context.confirms).toEqual(['The website configuration of site contains redirection rules, which are deleted with it. Disable it anyway?'])
    expect((await cdn.read(bucket('site'), 'website')).enabled).toBe(true)
    const front = await cdn.write(bucket('site'), { method: 'website-cdn', enabled: true, status: '', cnames: [] })
    await cdn.purge!(bucket('site'), 'website-cdn', [file('/site/home.html'), file('/site/a b/home.html'), file('/site/index.html')])
    expect(invalidated(front.id!)).toEqual([['/', '/a%20b/', '/a%20b/home.html', '/home.html', '/index.html']])
  })

  test('links and invalidations follow the origin path', async () => {
    const id = distribution('files', `{'DefaultRootObject': 'index.html', 'Origins': {'Quantity': 1, 'Items': [o('main', 'files.s3.amazonaws.com', OriginPath='/my%20site')]}}`)
    const cdn = cdnFor()
    const d = await cdn.read(bucket('files'), 'download')
    expect(Object.keys(d)).not.toContain('originPath')
    expect(cdn.urls(file('/files/my site/css/a b.css')).map(u => u.url)).toEqual([`${d.url}/css/a%20b.css`])
    expect(cdn.urls(file('/files/other/a.css'))).toEqual([])
    await cdn.purge!(bucket('files'), 'download', [file('/files/my site/index.html'), file('/files/other/a.css'), { path: '/files/my site/css', type: 'directory' }])
    await expect(cdn.purge!(bucket('files'), 'download', [file('/files/other/a.css')])).rejects.toMatchObject({ code: 'not-found' })
    await cdn.purge!(bucket('files'), 'download', [bucket('files')])
    expect(invalidated(id).sort((a, b) => b.length - a.length)).toEqual([['/', '/index.html'], ['/css/*'], ['/*']])
  })

  test('the root object is invalidated without having opened the panel', async () => {
    const id = distribution('files', `{'DefaultRootObject': 'index.html'}`)
    await cdnFor().purge!(bucket('files'), 'download', [file('/files/index.html')])
    expect(invalidated(id)).toEqual([['/', '/index.html']])
  })

  test('respects the rate of invalidations and does not run up costs', async () => {
    const id = distribution('files')
    const cdn = cdnFor()
    const started = Date.now()
    await cdn.purge!(bucket('files'), 'download', Array.from({ length: 200 }, (_, i) => file(`/files/${i}`)))
    expect(Date.now() - started).toBeGreaterThan(1000)
    expect(invalidated(id).map(p => p.length).sort()).toEqual([150, 50])
    await expect(cdn.purge!(bucket('files'), 'download', Array.from({ length: 1001 }, (_, i) => file(`/files/${i}`)))).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('1,001') })
    expect(invalidated(id)).toHaveLength(2)
  })

  test('log settings that were not changed stay as they are', async () => {
    const logging = (bucketName: string, prefix: string) => ({ Enabled: true, IncludeCookies: true, Bucket: bucketName, Prefix: prefix })
    const id = distribution('files', `{'Logging': {'Enabled': True, 'IncludeCookies': True, 'Bucket': 'my.s3-logs.s3.eu-west-1.amazonaws.com', 'Prefix': ''}}`)
    const cdn = cdnFor()
    const d = await cdn.read(bucket('files'), 'download')
    expect(d.logging).toEqual({ enabled: true, target: 'my.s3-logs' })
    const next = await cdn.write(bucket('files'), { ...d, indexDocument: 'a.html' })
    expect(config(id).Logging).toEqual(logging('my.s3-logs.s3.eu-west-1.amazonaws.com', ''))
    await cdn.write(bucket('files'), { ...next, logging: { enabled: true, target: 'elsewhere' } })
    expect(config(id).Logging).toEqual(logging('elsewhere.s3.amazonaws.com', ''))
  })

  test.each([['amazonaws.com.cn', 'cn-north-1'], ['amazonaws.eu', 'eusc-de-east-1']])('does not guess the name of a log bucket in the partition %s', async (dnsSuffix, region) => {
    const logs = `logs.s3.${region}.${dnsSuffix}`
    // See the test of the partitions above for the custom origin and the region of the connection.
    const create = (name: string, logging = '{}') => distribution(name, `dict({'Origins': {'Quantity': 1, 'Items': [{'Id': 'main', 'DomainName': '${name}.s3.${region}.${dnsSuffix}', 'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'https-only'}}]}}, **${logging})`)
    const plain = create('plain')
    const logged = create('logged', `{'Logging': {'Enabled': True, 'IncludeCookies': True, 'Bucket': '${logs}', 'Prefix': 'a/'}}`)
    const context = contextFor()
    const cdn = createCloudFrontCdn({ host: testHost(S3), context, s3: { ...s3Access(context), dnsSuffix, bucketRegion: async () => region } })
    const before = config(plain)
    const d = await cdn.read(bucket('plain'), 'download')
    const refused = (path: string) => ({ code: 'unsupported', title: 'Access logs', message: 'The service is not available', path })
    await expect(cdn.write(bucket('plain'), { ...d, indexDocument: 'x.html', logging: { enabled: true } })).rejects.toMatchObject(refused('/plain'))
    expect(config(plain)).toEqual(before)
    // What was set up elsewhere can be changed and switched off, but not moved.
    const l = await cdn.read(bucket('logged'), 'download')
    expect(l.logging).toEqual({ enabled: true, target: 'logs', prefix: 'a/' })
    await expect(cdn.write(bucket('logged'), { ...l, logging: { ...l.logging!, target: 'other' } })).rejects.toMatchObject(refused('/other'))
    const next = await cdn.write(bucket('logged'), { ...l, logging: { ...l.logging!, prefix: 'b/' } })
    expect(config(logged).Logging).toEqual({ Enabled: true, IncludeCookies: true, Bucket: logs, Prefix: 'b/' })
    await cdn.write(bucket('logged'), { ...next, logging: { enabled: false } })
    expect(config(logged).Logging).toMatchObject({ Enabled: false, Bucket: '', Prefix: '' })
  })

  test('finds the distribution whose creation was not confirmed', async () => {
    let creations = 0
    const proxy = await relay((method, url) => {
      if (method !== 'POST' || ++creations === 1) return url
      return { status: 409, body: '<ErrorResponse><Error><Type>Sender</Type><Code>DistributionAlreadyExists</Code><Message>The caller reference that you are using to create a distribution is associated with another distribution.</Message></Error></ErrorResponse>' }
    }, 'POST')
    try {
      const cdn = cdnFor({ options: { 'connection.retry': '1' } }, proxy.url)
      expect(await cdn.write(bucket('files'), { method: 'download', enabled: true, status: '', cnames: [] })).toMatchObject({ enabled: true, id: expect.any(String) })
      expect(creations).toBe(2)
      expect(boto<number>(`out(len(cf.list_distributions()['DistributionList']['Items']))`)).toBe(1)
    } finally { await proxy.stop() }
  })

  test('signs the requests of a bucket correctly', async () => {
    const aws = await verifyingRelay({ [KEYS.accessKeyId]: KEYS.secretAccessKey })
    try {
      const cdn = cdnFor({}, aws.url)
      const d = await cdn.write(bucket('files'), { method: 'download', enabled: true, status: '', cnames: [] })
      await cdn.write(bucket('files'), { ...d, indexDocument: 'ü & <b>.html' })
      await cdn.purge!(bucket('files'), 'download', [file('/files/a b/ü (1)+*.txt')])
      expect(aws.verified.map(v => v.replace(d.id!, 'ID'))).toEqual([
        'GET /2020-05-31/distribution?MaxItems=100', 'POST /2020-05-31/distribution', 'GET /2020-05-31/distribution/ID', 'PUT /2020-05-31/distribution/ID/config', 'POST /2020-05-31/distribution/ID/invalidation',
      ])
      expect(config(d.id!).DefaultRootObject).toBe('ü & <b>.html')
    } finally { await aws.stop() }
  })

  test('creates, changes, disables and enables the distribution of a bucket', async () => {
    const cdn = cdnFor()
    expect(cdn.methods(bucket('media.example.org'))).toEqual(['download', 'website', 'website-cdn'])
    const none = await cdn.read(bucket('media.example.org'), 'download')
    expect(none).toEqual({ method: 'download', enabled: false, status: 'None', origin: 'media.example.org.s3.eu-central-1.amazonaws.com', cnames: [] })
    // Nothing is created before it is enabled.
    expect((await cdn.write(bucket('media.example.org'), { ...none, indexDocument: 'x.html' })).status).toBe('None')
    const created = await cdn.write(bucket('media.example.org'), { ...none, enabled: true, indexDocument: '/index.html', cnames: ['CDN.example.org ', 'cdn.example.org'], logging: { enabled: true } })
    expect(created).toMatchObject({ enabled: true, indexDocument: 'index.html', cnames: ['cdn.example.org'], logging: { enabled: true, target: 'media.example.org', prefix: 'logs/' }, status: expect.stringMatching(/^(In Progress|Deployed)$/), url: expect.stringMatching(/^https:\/\/\w+\.cloudfront\.net$/) })
    expect(config(created.id!)).toMatchObject({
      Enabled: true, DefaultRootObject: 'index.html', Aliases: { Quantity: 1, Items: ['cdn.example.org'] }, HttpVersion: 'http2and3', IsIPV6Enabled: true, PriceClass: 'PriceClass_All',
      Origins: { Quantity: 1, Items: [{ DomainName: 'media.example.org.s3.eu-central-1.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } }] },
      DefaultCacheBehavior: { TargetOriginId: 'UploadDuck-media.example.org.s3.eu-central-1.amazonaws.com', ViewerProtocolPolicy: 'allow-all', Compress: true, CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6' },
      Logging: { Enabled: true, IncludeCookies: false, Bucket: 'media.example.org.s3.amazonaws.com', Prefix: 'logs/' },
    })
    const off = await cdn.write(bucket('media.example.org'), { ...created, enabled: false, cnames: [], logging: { enabled: false } })
    expect(off).toMatchObject({ id: created.id, enabled: false, cnames: [], logging: { enabled: false } })
    expect(config(created.id!)).toMatchObject({ Enabled: false, Aliases: { Quantity: 0 }, Logging: { Enabled: false, Bucket: '', Prefix: '' } })
    expect(await cdn.read(bucket('other'), 'download')).toMatchObject({ status: 'None' })
  })

  test('an update keeps every setting it does not know', async () => {
    const { id, config: before } = boto<{ id: string; config: Record<string, any> }>(`
behavior = {'TargetOriginId': 'a', 'ViewerProtocolPolicy': 'https-only', 'MinTTL': 7, 'ForwardedValues': {'QueryString': True, 'Cookies': {'Forward': 'all'}}, 'Compress': False}
r = cf.create_distribution(DistributionConfig={
  'CallerReference': 'ref', 'Comment': 'A & B <tag>', 'Enabled': True, 'PriceClass': 'PriceClass_100', 'HttpVersion': 'http1.1',
  'Aliases': {'Quantity': 1, 'Items': ['old.example.org']}, 'DefaultRootObject': 'home.html',
  'Origins': {'Quantity': 2, 'Items': [
    {'Id': 'a', 'DomainName': 'files.s3.amazonaws.com', 'OriginPath': '/pub', 'S3OriginConfig': {'OriginAccessIdentity': ''}, 'OriginAccessControlId': 'E1', 'ConnectionAttempts': 2},
    {'Id': 'b', 'DomainName': 'api.example.org', 'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'https-only'}}]},
  'DefaultCacheBehavior': behavior, 'CacheBehaviors': {'Quantity': 1, 'Items': [dict(behavior, PathPattern='/api/*', TargetOriginId='b')]},
  'CustomErrorResponses': {'Quantity': 1, 'Items': [{'ErrorCode': 404, 'ResponsePagePath': '/404.html', 'ResponseCode': '200', 'ErrorCachingMinTTL': 10}]},
  'ViewerCertificate': {'CloudFrontDefaultCertificate': False, 'ACMCertificateArn': 'arn:aws:acm:us-east-1:1:certificate/x', 'SSLSupportMethod': 'sni-only', 'MinimumProtocolVersion': 'TLSv1.2_2021'},
  'Restrictions': {'GeoRestriction': {'RestrictionType': 'whitelist', 'Quantity': 2, 'Items': ['CH', 'DE']}}, 'WebACLId': 'acl'})['Distribution']
out({'id': r['Id'], 'config': cf.get_distribution_config(Id=r['Id'])['DistributionConfig']})`)
    const cdn = cdnFor()
    const current = await cdn.read(bucket('files'), 'download')
    expect(current).toMatchObject({ id, cnames: ['old.example.org'], indexDocument: 'home.html' })
    await cdn.write(bucket('files'), { ...current, cnames: ['new.example.org'] })
    expect(config(id)).toEqual({ ...before, Aliases: { Quantity: 1, Items: ['new.example.org'] } })
  })

  test('prefers enabled distributions, follows pages and repeats after a concurrent change', async () => {
    const ids = boto<string[]>(`
ids = []
for i, (domain, enabled) in enumerate([('x', True), ('y', True), ('photos', False), ('z', True), ('photos', True)]):
  ids.append(cf.create_distribution(DistributionConfig={'CallerReference': str(i), 'Comment': '', 'Enabled': enabled, 'Origins': {'Quantity': 1, 'Items': [{'Id': 'o', 'DomainName': domain + '.s3.amazonaws.com', 'S3OriginConfig': {'OriginAccessIdentity': ''}}]}, 'DefaultCacheBehavior': {'TargetOriginId': 'o', 'ViewerProtocolPolicy': 'allow-all'}})['Distribution']['Id'])
out(ids)`)
    let pages = 0
    let rejected = 0
    const proxy = await relay((method, url) => {
      if (url.includes('MaxItems=100')) pages++
      if (method === 'PUT' && rejected++ === 0) return { status: 412, body: '<ErrorResponse><Error><Type>Sender</Type><Code>PreconditionFailed</Code><Message>The request failed because it did not meet the preconditions in one or more request-header fields.</Message></Error></ErrorResponse>' }
      return url.replace('MaxItems=100', 'MaxItems=2')
    })
    try {
      const cdn = cdnFor({}, proxy.url)
      const d = await cdn.read(bucket('photos'), 'download')
      expect(d.id).toBe(ids[4])
      expect(pages).toBe(3)
      expect((await cdn.write(bucket('photos'), { ...d, indexDocument: 'a.html' })).indexDocument).toBe('a.html')
      expect(rejected).toBe(2)
    } finally { await proxy.stop() }
  })

  test('invalidates files, folders and the root object', async () => {
    const cdn = cdnFor()
    const d = await cdn.write(bucket('files'), { method: 'download', enabled: true, status: '', cnames: [], indexDocument: 'index.html' })
    await cdn.purge!(bucket('files'), 'download', [file('/files/index.html'), file('/files/a b/ü.txt'), { path: '/files/dir', type: 'directory' }])
    await cdn.purge!(bucket('files'), 'download', [file('/files/x'), bucket('files')])
    const paths = boto<string[][]>(`out([sorted(cf.get_invalidation(DistributionId=sys.argv[2], Id=i['Id'])['Invalidation']['InvalidationBatch']['Paths']['Items']) for i in cf.list_invalidations(DistributionId=sys.argv[2])['InvalidationList']['Items']])`, d.id!)
    // One wildcard per second is allowed, so it is sent separately.
    expect(paths.sort((a, b) => b.length - a.length || b[0]!.length - a[0]!.length)).toEqual([['/', '/a%20b/%C3%BC.txt', '/index.html'], ['/dir/*'], ['/*']])
    await expect(cdn.purge!(bucket('none'), 'download', [file('/none/a')])).rejects.toMatchObject({ code: 'not-found' })
  })

  test('links come from memory', async () => {
    const cdn = cdnFor()
    expect(cdn.urls(file('/files/a b.txt'))).toEqual([])
    const d = await cdn.write(bucket('files'), { method: 'download', enabled: true, status: '', cnames: ['cdn.example.org'] })
    expect(cdn.urls(file('/files/dir/a b.txt'))).toEqual([
      { kind: 'cdn', url: `${d.url}/dir/a%20b.txt`, label: 'CloudFront Download (HTTP) CDN URL' },
      { kind: 'cdn', url: 'https://cdn.example.org/dir/a%20b.txt', label: 'CloudFront Download (HTTP) CDN URL (cdn.example.org)' },
    ])
    expect(cdn.urls(file('/other/a.txt'))).toEqual([])
    await cdn.write(bucket('files'), { ...d, enabled: false })
    expect(cdn.urls(file('/files/a.txt'))).toEqual([])
  })

  test('website configuration and a distribution in front of it', async () => {
    boto(`c('s3').create_bucket(Bucket='site'); out(1)`)
    const cdn = cdnFor()
    const none = await cdn.read(bucket('site'), 'website')
    expect(none).toMatchObject({ enabled: false, status: 'None' })
    const site = await cdn.write(bucket('site'), { ...none, enabled: true, errorDocument: 'error & more.html' })
    expect(site).toMatchObject({ enabled: true, url: 'http://site.s3-website.eu-central-1.amazonaws.com', indexDocument: 'index.html', errorDocument: 'error & more.html' })
    const website = () => boto<Record<string, unknown>>(`r = c('s3').get_bucket_website(Bucket='site'); r.pop('ResponseMetadata'); out(r)`)
    expect(website()).toEqual({ IndexDocument: { Suffix: 'index.html' }, ErrorDocument: { Key: 'error & more.html' } })
    boto(`c('s3').put_bucket_website(Bucket='site', WebsiteConfiguration={'IndexDocument': {'Suffix': 'a.html'}, 'RoutingRules': [{'Condition': {'KeyPrefixEquals': 'docs/'}, 'Redirect': {'ReplaceKeyPrefixWith': 'documents/'}}]}); out(1)`)
    await cdn.write(bucket('site'), { ...site, indexDocument: 'b.html', errorDocument: undefined } as CdnDistribution)
    expect(website()).toEqual({ IndexDocument: { Suffix: 'b.html' }, RoutingRules: [{ Condition: { KeyPrefixEquals: 'docs/' }, Redirect: { ReplaceKeyPrefixWith: 'documents/' } }] })
    const front = await cdn.write(bucket('site'), { method: 'website-cdn', enabled: true, status: '', cnames: [] })
    expect(config(front.id!).Origins.Items[0]).toMatchObject({ DomainName: 'site.s3-website.eu-central-1.amazonaws.com', CustomOriginConfig: { HTTPPort: 80, HTTPSPort: 443, OriginProtocolPolicy: 'http-only' } })
    // Both kinds of distribution are told apart.
    expect((await cdn.read(bucket('site'), 'download')).status).toBe('None')
    expect(cdn.urls(file('/site/x')).map(u => u.label)).toEqual(['Website Configuration (HTTP) URL', 'CloudFront Website Configuration (HTTP) CDN URL'])
    expect(await cdn.write(bucket('site'), { ...site, enabled: false })).toMatchObject({ enabled: false, status: 'None' })
    await expect(cdn.read(bucket('missing'), 'website')).rejects.toMatchObject({ code: 'not-found' })
  })

  test('streaming distributions are gone', async () => {
    await expect(cdnFor().read(bucket('files'), 'streaming')).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('2020') })
  })

  test('custom origin of an SFTP bookmark, signed with a key asked for separately', async () => {
    const user = { id: 'AKIAI44QH8DHBEXAMPLE', secret: 'je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY' }
    const aws = await verifyingRelay({ [user.id]: user.secret })
    const context = contextFor({ answers: [{ username: user.id, password: 'wrong' }, { username: user.id, password: user.secret }] }, aws.url)
    const host = testHost(S3, { protocol: 'sftp', hostname: 'media.cyberduck.ch', webUrl: 'https://www.cyberduck.ch:8443/~dk/', defaultPath: '/usr/home/dk/public' })
    const cdn = createCustomOriginCdn({ host, descriptor: S3, context })
    const volume: PathRef = { path: '/usr/home/dk/public', type: 'directory' }
    expect(cdn.methods(volume)).toEqual(['custom'])
    const none = await cdn.read(volume, 'custom')
    expect(none).toMatchObject({ status: 'None', origin: 'https://www.cyberduck.ch:8443/~dk' })
    expect(context.prompts.map(p => p.fields.username?.label)).toEqual(['Access Key ID', 'Access Key ID'])
    expect(context.prompts[1]!.reason).not.toBe(context.prompts[0]!.reason)
    expect(context.saved).toEqual([{ username: user.id, password: user.secret }])
    expect(host.custom).toEqual({ 'cloudfront.username': user.id })
    const d = await cdn.write(volume, { ...none, enabled: true, cnames: ['cdn.cyberduck.ch'] })
    await expect(cdn.write(volume, { ...d, logging: { enabled: true } })).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(cdn.urls(file('/usr/home/dk/public/img/icon.png')).map(u => u.url)).toEqual([`${d.url}/img/icon.png`, 'https://cdn.cyberduck.ch/img/icon.png'])
    await cdn.purge!(volume, 'custom', [file('/usr/home/dk/public/img/icon.png')])
    expect(new Set(aws.verified.map(v => v.replace(d.id!, 'ID')))).toEqual(new Set([
      'GET /2020-05-31/distribution?MaxItems=100', 'POST /2020-05-31/distribution', 'GET /2020-05-31/distribution/ID', 'POST /2020-05-31/distribution/ID/invalidation',
    ]))
    await aws.stop()
  })

  test('origin ports follow the Web URL and dismissing the prompt cancels', async () => {
    const id = await (async () => {
      const context = contextFor({ credentials: { username: 'AKIA', password: 's' } })
      const cdn = createCustomOriginCdn({ host: testHost(S3, { protocol: 'ftp', hostname: 'ftp.example.org', webUrl: 'http://www.example.org:8080' }), descriptor: S3, context })
      return (await cdn.write({ path: '/', type: 'directory' }, { method: 'custom', enabled: true, status: '', cnames: [] })).id!
    })()
    expect(config(id).Origins.Items[0]).toMatchObject({ DomainName: 'www.example.org', OriginPath: '', CustomOriginConfig: { HTTPPort: 8080, HTTPSPort: 443, OriginProtocolPolicy: 'http-only', OriginSslProtocols: { Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'] } } })
    const cdn = createCustomOriginCdn({ host: testHost(S3), descriptor: S3, context: contextFor() })
    await expect(cdn.read({ path: '/', type: 'directory' }, 'custom')).rejects.toMatchObject({ code: 'login-canceled' })
  })

  test('parallel first requests do not share the abort signal of the first one', async () => {
    const stalled = createServer((_req, res) => { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/xml' }).end('<DistributionList><IsTruncated>false</IsTruncated></DistributionList>') }, 300) })
    await new Promise<void>(done => stalled.listen(0, '127.0.0.1', done))
    try {
      const context = contextFor({ credentials: { username: 'AKIA', password: 's' } }, `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`)
      const cdn = createCustomOriginCdn({ host: testHost(S3, { protocol: 'ftp', hostname: 'ftp.example.org' }), descriptor: S3, context })
      const abort = new AbortController()
      const first = cdn.read({ path: '/', type: 'directory' }, 'custom', { signal: abort.signal })
      const second = cdn.read({ path: '/', type: 'directory' }, 'custom')
      setTimeout(() => abort.abort(), 50)
      await expect(first).rejects.toMatchObject({ code: 'canceled' })
      expect((await second).status).toBe('None')
    } finally { stalled.closeAllConnections(); stalled.close() }
  })

  test('closing ends pending requests', async () => {
    const proxy = await relay(() => ({ status: 200, body: '' }))
    const stalled = createServer(() => { /* never answers */ })
    await new Promise<void>(done => stalled.listen(0, '127.0.0.1', done))
    try {
      const cdn = cdnFor({}, `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`)
      const pending = cdn.read(bucket('files'), 'download')
      setTimeout(() => cdn.close(), 100)
      await expect(pending).rejects.toMatchObject({ code: 'canceled' })
    } finally { await proxy.stop(); stalled.closeAllConnections(); stalled.close() }
  })
})
