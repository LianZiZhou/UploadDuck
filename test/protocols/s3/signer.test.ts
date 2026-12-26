import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { readAll } from '../../../src/core/util/streams.ts'
import {
  AWS4, ChunkedEncoder, chunkedLength, presignV2, presignV4, signRequest, signV2, signV4, STREAMING_SIGNED, STREAMING_SIGNED_TRAILER, UNSIGNED_PAYLOAD,
} from '../../../src/protocols/s3/signer.ts'
import { checksumOf, hexToBase64 } from '../../../src/protocols/s3/checksum.ts'

interface SuiteCase {
  context: { credentials: { access_key_id: string; secret_access_key: string; token?: string }; expiration_in_seconds: number; normalize: boolean; omit_session_token?: boolean; region: string; service: string; sign_body: boolean; timestamp: string }
  request: string; headerCanonical: string; headerStringToSign: string; headerSignature: string; queryCanonical: string; querySignature: string
}
// https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4 (Apache License 2.0)
const suite = JSON.parse(readFileSync(new URL('./fixtures/sigv4-suite.json', import.meta.url), 'utf8')) as Record<string, SuiteCase>
const EXAMPLE = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
const none = new Set(['authorization'])

function parse(text: string) {
  const [head = '', body = ''] = text.replace(/\r\n/g, '\n').split(/\n\n(.*)/s)
  const [first = '', ...lines] = head.replace(/\n[ \t]+/g, ' ').split('\n').filter(Boolean)
  const [, method = '', target = ''] = /^(\S+) (.*) HTTP\/1\.1$/.exec(first) ?? []
  const headers: Record<string, string[]> = {}
  for (const line of lines) { const i = line.indexOf(':'); (headers[line.slice(0, i).toLowerCase()] ??= []).push(line.slice(i + 1)) }
  return { method, target, headers, body }
}

describe('Signature Version 4', () => {
  for (const [name, c] of Object.entries(suite)) {
    const { method, target, headers, body } = parse(c.request)
    const url = new URL('https://example.amazonaws.com' + target.replace(/ /g, '%20'))
    // The WHATWG URL parser always removes dot segments, so these requests cannot occur here.
    const possible = c.context.normalize || !/\/\.\.?(\/|$)/.test(target)
    const { credentials: k } = c.context
    const options = {
      credentials: { accessKeyId: k.access_key_id, secretAccessKey: k.secret_access_key, ...(k.token && !c.context.omit_session_token && { sessionToken: k.token }) },
      region: c.context.region, service: c.context.service, date: new Date(c.context.timestamp), unsignedHeaders: none, contentHashHeader: c.context.sign_body, encodePathTwice: false,
    }
    // The suite encodes the raw path once; real requests of services other than S3 encode the already encoded path again.
    if (c.context.normalize) url.pathname = url.pathname.replace(/\/{2,}/g, '/')
    it.skipIf(!possible)(`header: ${name}`, () => {
      const signed = signV4({ method, url, headers, body }, options)
      expect(signed.canonicalRequest).toBe(c.headerCanonical)
      expect(signed.stringToSign).toBe(c.headerStringToSign)
      expect(signed.seed.signature).toBe(c.headerSignature)
    })
    it.skipIf(!possible)(`query: ${name}`, () => {
      expect(presignV4({ method, url, headers, body }, { ...options, expires: c.context.expiration_in_seconds }).searchParams.get('X-Amz-Signature')).toBe(c.querySignature)
    })
  }

  const s3 = { credentials: EXAMPLE, region: 'us-east-1', service: 's3', date: new Date('2013-05-24T00:00:00Z') }
  it('signs the examples of the S3 developer guide', () => {
    const sign = (method: string, path: string, headers: Record<string, string> = {}, payloadHash?: string) =>
      signV4({ method, url: new URL('https://examplebucket.s3.amazonaws.com' + path), headers }, { ...s3, ...(payloadHash && { payloadHash }) }).seed.signature
    expect(sign('GET', '/test.txt', { range: 'bytes=0-9' })).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
    expect(sign('PUT', '/test%24file.text', { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072'))
      .toBe('98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd')
    expect(sign('GET', '/?lifecycle')).toBe('fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543')
    expect(sign('GET', '/?max-keys=2&prefix=J')).toBe('34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
  })
  it('pre-signs the example of the S3 developer guide', () => {
    const url = presignV4({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt') }, { ...s3, expires: 86400 })
    expect(url.searchParams.get('X-Amz-Signature')).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404')
    expect(url.search).toContain('X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request')
  })

  const url = new URL('https://s3.amazonaws.com/examplebucket/chunkObject.txt')
  const data = Buffer.alloc(66560, 'a')
  const send = async (encoder: ChunkedEncoder) => {
    // Uneven writes must not influence the chunks.
    for (let i = 0; i < data.length; i += 9999) encoder.write(data.subarray(i, i + 9999))
    encoder.end()
    return (await readAll(encoder)).toString('latin1')
  }
  it('signs chunks like the example of the S3 developer guide', async () => {
    const length = chunkedLength(data.length, { signed: true })
    expect(length).toBe(66824)
    const { seed } = signV4({ method: 'PUT', url, headers: { 'content-encoding': 'aws-chunked', 'content-length': String(length), 'x-amz-decoded-content-length': '66560', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' } }, { ...s3, payloadHash: STREAMING_SIGNED, unsignedHeaders: none })
    expect(seed.signature).toBe('4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9')
    const sent = await send(new ChunkedEncoder({ seed }))
    expect(sent.length).toBe(length)
    expect(sent.replace(/a{1000,}/g, '<data>')).toBe('10000;chunk-signature=ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648\r\n<data>\r\n'
      + '400;chunk-signature=0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497\r\n<data>\r\n0;chunk-signature=b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9\r\n\r\n')
  })
  it('signs trailing checksums like the example of the S3 developer guide', async () => {
    const name = 'x-amz-checksum-crc32c'
    const { seed } = signV4({ method: 'PUT', url, headers: { 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': '66560', 'x-amz-storage-class': 'REDUCED_REDUNDANCY', 'x-amz-trailer': name } }, { ...s3, payloadHash: STREAMING_SIGNED_TRAILER })
    expect(seed.signature).toBe('106e2a8a18243abcf37539882f36619c00e2dfc72633413f02d3b74544bfeb8e')
    const value = hexToBase64(checksumOf('crc32c', data).hash)
    expect(value).toBe('sOO8/Q==')
    const sent = await send(new ChunkedEncoder({ seed, trailer: { name, value: () => value } }))
    expect(sent.length).toBe(chunkedLength(data.length, { signed: true, trailer: { name, valueLength: 8 } }))
    expect(sent.replace(/a{1000,}/g, '<data>')).toBe('10000;chunk-signature=b474d8862b1487a5145d686f57f013e54db672cee1c953b3010fb58501ef5aa2\r\n<data>\r\n'
      + '400;chunk-signature=1c1344b170168f8e65b41376b44b20fe354e373826ccbbe2c1d40a8cae51e5c7\r\n<data>\r\n0;chunk-signature=2ca2aba2005185cf7159c6277faf83795951dd77a3a99e6e65d5c9f85863f992\r\n'
      + 'x-amz-checksum-crc32c:sOO8/Q==\r\nx-amz-trailer-signature:d81f82fc3505edab99d459891051a732e8730629a2e4a59689829ca17fe2e435\r\n\r\n')
  })
  it('frames unsigned chunks with the announced length', async () => {
    for (const size of [0, 1, 65535, 65536, 65537, 200_000]) {
      const trailer = { name: 'x-amz-checksum-crc32', value: () => 'AAAAAA==' }
      const encoder = new ChunkedEncoder({ trailer })
      encoder.end(Buffer.alloc(size, 1))
      expect((await readAll(encoder)).length).toBe(chunkedLength(size, { signed: false, trailer: { name: trailer.name, valueLength: 8 } }))
    }
  })

  it('encodes the path twice for services other than S3 and hides nothing in the signed headers', () => {
    const request = { method: 'POST', url: new URL('https://x.us-east-1.amazonaws.com/a%20b//c'), headers: { 'user-agent': 'test', 'content-type': 'text/plain' } as Record<string, string | string[]>, body: 'x' }
    const signed = signRequest(request, { credentials: { ...EXAMPLE, sessionToken: 'token' }, region: 'us-east-1', service: 'sts' })
    expect(signed.canonicalRequest).toContain('\n/a%2520b/c\n')
    expect(request.headers.authorization).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,')
    expect(request.headers['x-amz-content-sha256']).toBeUndefined()
    expect(signV4({ ...request, headers: {} }, { credentials: EXAMPLE, region: 'us-east-1', service: 's3', payloadHash: UNSIGNED_PAYLOAD }).headers['x-amz-content-sha256']).toBe(UNSIGNED_PAYLOAD)
    expect(AWS4.algorithm).toBe('AWS4-HMAC-SHA256')
  })
})

describe('Signature Version 2', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/developerguide/RESTAuthentication.html
  const host = 'https://awsexamplebucket1.s3.us-west-1.amazonaws.com'
  const signature = (method: string, url: string, headers: Record<string, string | string[]>, bucket?: string) => signV2({ method, url: new URL(url), headers }, { credentials: EXAMPLE, ...(bucket && { bucket }) }).authorization
  it('signs the published examples', () => {
    const b = 'awsexamplebucket1'
    expect(signature('GET', host + '/photos/puppy.jpg', { date: 'Tue, 27 Mar 2007 19:36:42 +0000' }, b)).toBe('AWS AKIAIOSFODNN7EXAMPLE:qgk2+6Sv9/oM7G3qLEjTH1a1l1g=')
    expect(signature('PUT', host + '/photos/puppy.jpg', { 'Content-Type': 'image/jpeg', 'Content-Length': '94328', Date: 'Tue, 27 Mar 2007 21:15:45 +0000' }, b)).toBe('AWS AKIAIOSFODNN7EXAMPLE:iqRzw+ileNPu1fhspnRs8nOjjIA=')
    expect(signature('GET', host + '/?prefix=photos&max-keys=50&marker=puppy', { date: 'Tue, 27 Mar 2007 19:42:41 +0000' }, b)).toBe('AWS AKIAIOSFODNN7EXAMPLE:m0WP8eCtspQl5Ahe6L1SozdX9YA=')
    expect(signature('GET', host + '/?acl', { date: 'Tue, 27 Mar 2007 19:44:46 +0000' }, b)).toBe('AWS AKIAIOSFODNN7EXAMPLE:82ZHiFIjc+WbcwFKGUVEQspPn+0=')
    expect(signature('GET', 'https://s3.us-west-1.amazonaws.com/', { date: 'Wed, 28 Mar 2007 01:29:59 +0000' })).toBe('AWS AKIAIOSFODNN7EXAMPLE:qGdzdERIC03wnaRNKh6OqZehG9s=')
    expect(signature('GET', 'https://s3.us-west-1.amazonaws.com/dictionary/fran%C3%A7ais/pr%c3%a9f%c3%a8re', { date: 'Wed, 28 Mar 2007 01:49:49 +0000' })).toBe('AWS AKIAIOSFODNN7EXAMPLE:DNEZGsoieTZ92F3bUfSPQcbGmlM=')
    expect(signature('PUT', 'http://static.example.com:8080/db-backup.dat.gz', {
      date: 'Tue, 27 Mar 2007 21:06:08 +0000', 'x-amz-acl': 'public-read', 'content-type': 'application/x-download', 'Content-MD5': '4gJE4saaMU4BqNR0kLY+lw==',
      'X-Amz-Meta-ReviewedBy': ['joe@example.com', 'jane@example.com'], 'X-Amz-Meta-FileChecksum': '0x02661779', 'X-Amz-Meta-ChecksumAlgorithm': 'crc32', 'Content-Encoding': 'gzip',
    }, 'static.example.com')).toBe('AWS AKIAIOSFODNN7EXAMPLE:jtBQa0Aq+DkULFI8qrpwIjGEx0E=')
  })
  it('pre-signs the published example', () => {
    // From an older edition of the page. The signature in the current one was not updated when its bucket was renamed.
    const old = presignV2({ method: 'GET', url: new URL('https://johnsmith.s3.amazonaws.com/photos/puppy.jpg') }, { credentials: EXAMPLE, bucket: 'johnsmith', date: new Date((1175139620 - 60) * 1000), expires: 60 })
    expect(old.search).toBe('?AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE&Expires=1175139620&Signature=NpgCjnDzrM%2BWFzoENXmpNDUsSn8%3D')
    // Computed with HmacV1QueryAuth of botocore.
    const url = presignV2({ method: 'GET', url: new URL(host + '/photos/puppy.jpg') }, { credentials: EXAMPLE, bucket: 'awsexamplebucket1', date: new Date((1141889120 - 60) * 1000), expires: 60 })
    expect(url.searchParams.get('Signature')).toBe('mi+pm7K7iCx46UlaDc8X8pxyzFc=')
  })
  it('replaces path and checksum line for stores that differ', () => {
    // Vector of the DS3 SDK.
    const signed = signV2({ method: 'PUT', url: new URL('http://localhost/'), headers: { date: 'Tue, 31 Jul 2018 17:23:50 +0000' } }, { credentials: { accessKeyId: 'access', secretAccessKey: 'key' }, path: 'abc/1%2B2%2B3/e%20f%20g/a%C3%80%CB%A0%CF%A0%E0%AB%90%E0%BC%BA%E1%8E%80' })
    expect(signed.authorization).toBe('AWS access:gmW4yg/tw02UYleIqGn5ebvKbr8=')
  })
})
