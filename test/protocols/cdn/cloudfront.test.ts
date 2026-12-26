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
    expect(invalidationPath('/a b/ü%#?~(1)+@!.txt')).toBe('/a%20b/%C3%BC%25%23%3F%7E(1)+@!.txt')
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
  async function relay(intercept: (method: string, url: string) => { status: number; body: string } | string): Promise<{ url: string; stop(): Promise<void> }> {
    const server = createServer((req, res) => {
      const verdict = intercept(req.method!, req.url!)
      if (typeof verdict !== 'string') { req.resume(); res.writeHead(verdict.status, { 'content-type': 'text/xml' }).end(verdict.body); return }
      const forward = request(moto.url + verdict, { method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode!, r.headers); r.pipe(res) })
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
      const r = spawnSync(PYTHON, ['-c', script], { input: JSON.stringify({ method: req.method, url: `http://${req.headers.host}${req.url}`, headers: req.headers, body: body.toString('utf8'), secrets }), encoding: 'utf8' })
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
    expect(paths.sort((a, b) => a.length - b.length)).toEqual([['/*'], ['/', '/a%20b/%C3%BC.txt', '/dir/*', '/index.html']])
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
