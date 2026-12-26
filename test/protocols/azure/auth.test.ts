import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { Host } from '../../../src/core/contracts/host.ts'
import { readAll } from '../../../src/core/util/streams.ts'
import { delegationSas, hmac, parseSas, serviceSas, sharedKey, stringToSign } from '../../../src/protocols/azure/auth.ts'
import { resolveEndpoint } from '../../../src/protocols/azure/client.ts'
import { azureCode, azureError } from '../../../src/protocols/azure/errors.ts'
import { crc64 } from '../../../src/protocols/azure/integrity.ts'
import { parseDefaultMetadata, parsePermissions } from '../../../src/protocols/azure/properties.ts'
import { Splitter } from '../../../src/protocols/azure/transfer.ts'
import { vendor } from './azurite.ts'

describe('Shared Key', () => {
  const date = 'Fri, 26 Jun 2015 23:39:12 GMT'
  const url = (text: string) => new URL(`https://myaccount.blob.core.windows.net${text}`)
  // Examples of https://learn.microsoft.com/rest/api/storageservices/authorize-with-shared-key
  it('builds the documented strings to sign', () => {
    expect(stringToSign({ method: 'GET', url: url('/mycontainer?restype=container&comp=metadata&timeout=20'), headers: { 'x-ms-version': '2015-02-21', 'x-ms-date': date } }, 'myaccount'))
      .toBe(`GET\n\n\n\n\n\n\n\n\n\n\n\nx-ms-date:${date}\nx-ms-version:2015-02-21\n/myaccount/mycontainer\ncomp:metadata\nrestype:container\ntimeout:20`)
    expect(stringToSign({ method: 'PUT', url: url('/mycontainer?restype=container&timeout=30'), headers: { 'x-ms-version': '2015-02-21', 'x-ms-date': date, 'content-length': '0' } }, 'myaccount'))
      .toBe(`PUT\n\n\n\n\n\n\n\n\n\n\n\nx-ms-date:${date}\nx-ms-version:2015-02-21\n/myaccount/mycontainer\nrestype:container\ntimeout:30`)
  })
  it('orders headers and parameters', () => {
    const text = stringToSign({
      method: 'put', url: url('/c/a%20b?include=versions&include=metadata&Comp=list'),
      headers: { 'content-length': '5', 'content-type': 'text/plain', 'content-md5': 'sum', 'x-ms-meta-a1': '1', 'x-ms-meta-a_': ' 2 ', 'X-Ms-Meta-B': '3', date, accept: '*/*' },
    }, 'myaccount')
    expect(text).toBe(`PUT\n\n\n5\nsum\ntext/plain\n${date}\n\n\n\n\n\nx-ms-meta-a_:2\nx-ms-meta-a1:1\nx-ms-meta-b:3\n/myaccount/c/a%20b\ncomp:list\ninclude:metadata,versions`)
    expect(sharedKey({ method: 'GET', url: url('/'), headers: {} }, 'myaccount', Buffer.from('key'))).toMatch(/^SharedKey myaccount:[A-Za-z0-9+/]{43}=$/)
  })
})

describe('shared access signatures', () => {
  const expires = Date.UTC(2030, 0, 2, 3, 4, 5), key = Buffer.from('key')
  const base = { account: 'acc', container: 'music', key: 'a b/ü.mp3', permissions: 'r', expires, https: true }
  it('sign services in the documented format', () => {
    const sig = hmac(key, 'r\n\n2030-01-02T03:04:05Z\n/blob/acc/music/a b/ü.mp3\n\n\nhttps\n2023-11-03\nb\n\n\n\n\n\n\n')
    expect(serviceSas(key, base)).toBe(`sv=2023-11-03&spr=https&se=2030-01-02T03%3A04%3A05Z&sr=b&sp=r&sig=${encodeURIComponent(sig)}`)
    const version = hmac(key, 'r\n\n2030-01-02T03:04:05Z\n/blob/acc/music/a b/ü.mp3\n\n\nhttps\n2023-11-03\nbv\n2024-01-01T00:00:00Z\n\n\n\n\n\n')
    expect(serviceSas(key, { ...base, revision: { parameter: 'versionid', value: '2024-01-01T00:00:00Z' } })).toContain(`sig=${encodeURIComponent(version)}&versionid=2024-01-01T00%3A00%3A00Z`)
  })
  it('sign with user delegation keys in the documented format', () => {
    const delegation = { oid: 'oid', tid: 'tid', start: '2029-12-30T00:00:00Z', expiry: '2030-01-03T00:00:00Z', service: 'b', version: '2023-11-03', value: Buffer.from('secret').toString('base64') }
    const sig = hmac(Buffer.from('secret'), 'r\n\n2030-01-02T03:04:05Z\n/blob/acc/music/a b/ü.mp3\noid\ntid\n2029-12-30T00:00:00Z\n2030-01-03T00:00:00Z\nb\n2023-11-03\n\n\n\n\nhttps\n2023-11-03\nb\n\n\n\n\n\n\n')
    const query = new URLSearchParams(delegationSas(delegation, base))
    expect(query.get('sig')).toBe(sig)
    expect(Object.fromEntries(query)).toMatchObject({ skoid: 'oid', sktid: 'tid', skt: delegation.start, ske: delegation.expiry, sks: 'b', skv: '2023-11-03' })
  })
  it('are recognised in all forms', () => {
    const query = 'sv=2023-11-03&ss=b&srt=sco&sp=rl&se=2030-01-01T00:00:00Z&sig=abc%3D'
    for (const text of [query, `?${query}`, ` https://acc.blob.core.windows.net/?${query}\n`]) {
      expect(parseSas(text)).toEqual({ query, permissions: 'rl', resourceTypes: 'sco', expires: Date.UTC(2030, 0, 1) })
    }
    expect(parseSas('Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==')).toBeUndefined()
  })
})

describe('endpoints', () => {
  const endpoint = (hostname: string, username?: string, port = 443, descriptor = vendor()) => resolveEndpoint({ hostname, port } as Host, descriptor, username)
  it('cover all clouds', () => {
    expect(endpoint('acc.blob.core.windows.net')).toEqual({ account: 'acc', blob: 'https://acc.blob.core.windows.net', dfs: 'https://acc.dfs.core.windows.net' })
    expect(endpoint('Acc.blob.core.chinacloudapi.cn').dfs).toBe('https://acc.dfs.core.chinacloudapi.cn')
    expect(endpoint('acc.dfs.core.usgovcloudapi.net').blob).toBe('https://acc.blob.core.usgovcloudapi.net')
    expect(endpoint('acc-secondary.blob.core.windows.net').account).toBe('acc')
    expect(endpoint('acc.z01.blob.storage.azure.net')).toMatchObject({ account: 'acc', dfs: 'https://acc.z01.dfs.storage.azure.net' })
    expect(endpoint('blob.core.windows.net', 'acc').blob).toBe('https://acc.blob.core.windows.net')
  })
  it('cover custom domains and addresses with the account in the path', () => {
    expect(endpoint('files.example.com', 'acc')).toEqual({ account: 'acc', blob: 'https://files.example.com' })
    expect(endpoint('127.0.0.1', 'acc', 10000, vendor('azurite')).blob).toBe('http://127.0.0.1:10000/acc')
    expect(endpoint('::1', 'acc', 10000, vendor('azurite')).blob).toBe('http://[::1]:10000/acc')
    expect(endpoint('azurite', 'acc', 443).blob).toBe('https://azurite/acc')
    expect(endpoint('proxy.example.com', 'acc', 443, { ...vendor(), context: 'storage/acc/' }).blob).toBe('https://proxy.example.com/storage/acc')
    expect(() => endpoint('files.example.com')).toThrow(/account name is missing/)
  })
})

describe('details', () => {
  it('maps errors of both services', () => {
    const xml = '<?xml version="1.0"?><Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate the request.\nRequestId:1</Message><AuthenticationErrorDetail>The MAC signature \'abc\'</AuthenticationErrorDetail></Error>'
    expect(azureError(403, undefined, xml)).toMatchObject({ code: 'login-failure', message: 'Server failed to authenticate the request. (AuthenticationFailed)' })
    const e = azureError(404, undefined, '{"error":{"code":"PathNotFound","message":"The specified path does not exist.\\nRequestId:1"}}')
    expect(e).toMatchObject({ code: 'not-found', message: 'The specified path does not exist. (PathNotFound)' })
    expect(azureCode(e)).toBe('PathNotFound')
    expect(azureError(503, 'ServerBusy', '', { retryAfter: 5 })).toMatchObject({ code: 'retriable', retryAfter: 5 })
    expect(azureError(412, 'LeaseIdMissing', '')).toMatchObject({ code: 'locked' })
    expect(azureError(400, 'OutOfRangeInput', '<Error><Code>OutOfRangeInput</Code><Message>One of the request inputs is out of range.</Message></Error>')).toMatchObject({ code: 'invalid-filename', message: 'The name does not follow the naming rules of Azure Storage.' })
  })
  it('parses permissions and default metadata', () => {
    expect(['rwxr-x---', 'rw-r--r--+', 'rwxrwxrwt', 'rwxrwxrwT', 'nonsense'].map(parsePermissions)).toEqual([0o750, 0o644, 0o1777, 0o1776, undefined])
    expect(parseDefaultMetadata('Cache-Control=public,max-age=86400 Creator=Cyberduck junk')).toEqual({ 'Cache-Control': 'public,max-age=86400', Creator: 'Cyberduck' })
  })
  it('cuts streams into pieces', async () => {
    const data = Buffer.from('0123456789abcdef'), source = () => Readable.from([data.subarray(0, 3), data.subarray(3, 4), data.subarray(4)], { objectMode: false })
    const splitter = new Splitter(source())
    const first = splitter.piece(5)
    expect((await readAll(first.stream)).toString()).toBe('01234')
    expect(first.crc64()).toBe(crc64(data.subarray(0, 5)))
    expect((await splitter.buffer(4)).toString()).toBe('5678')
    expect((await readAll(splitter.last(7).stream)).toString()).toBe('9abcdef')
    expect(splitter.md5()).toBe(createHash('md5').update(data).digest('hex'))
    await expect(readAll(new Splitter(source()).last(15).stream)).rejects.toThrow(/more data than announced/)
    await expect(readAll(new Splitter(source()).piece(17).stream)).rejects.toThrow(/ended 1 bytes too early/)
  })
  it('encodes checksums least significant byte first', () => {
    // CRC-64/NVME of the catalogue's check string is ae8b14860a799888.
    expect(Buffer.from(crc64(Buffer.from('123456789')), 'base64').toString('hex')).toBe('8898790a86148bae')
  })
})
