import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { PathRef } from '../../../src/core/contracts/index.ts'
import { HttpClient } from '../../../src/core/net/http.ts'
import { cloudFilesCdn } from '../../../src/protocols/cdn/rackspace.ts'
import { createTestContext } from '../../support/context.ts'

// Strict mock of the CDN management service after the Cloud Files 1.0 API reference ("CDN API reference").
interface Container { cdn?: { enabled: boolean; ttl: number; logs: boolean }; meta: Record<string, string>; objects: string[] }

describe('Rackspace Cloud Files CDN', () => {
  let containers: Record<string, Container>
  let purged: string[]
  let calls: string[]
  let problems: string[]
  let purgeQuota: number
  let stop: () => Promise<void>
  let base = ''
  beforeEach(async () => {
    containers = { 'my files': { meta: {}, objects: ['a b.txt', 'dir/ü.png', 'dir/sub/c.png'] } }
    purged = []; calls = []; problems = []; purgeQuota = 25
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      const [, service, version, account, name = '', ...rest] = url.pathname.split('/').map(decodeURIComponent)
      const end = (status: number, headers: Record<string, string> = {}, body = '') => { res.writeHead(status, headers).end(body) }
      calls.push(`${req.method} ${service}`)
      if (req.headers['x-auth-token'] !== 'token') return end(401)
      if (version !== 'v1' || account !== 'MossoCloudFS_1') problems.push(`path ${url.pathname}`)
      const container = containers[name]
      if (!container) return end(404)
      const object = rest.join('/')
      if (service === 'storage') {
        if (req.method === 'HEAD') return end(204, Object.fromEntries(Object.entries(container.meta).map(([k, v]) => [`X-Container-Meta-${k}`, v])))
        if (req.method === 'POST') {
          for (const [k, v] of Object.entries(req.headers)) {
            if (k.startsWith('x-container-meta-')) container.meta[k.slice(17)] = String(v)
            if (k.startsWith('x-remove-container-meta-')) delete container.meta[k.slice(24)]
          }
          return end(204)
        }
        if (req.method === 'GET' && url.searchParams.get('format') === 'json') {
          const names = container.objects.filter(o => o.startsWith(url.searchParams.get('prefix') ?? '')).slice(0, Number(url.searchParams.get('limit')))
          return end(200, { 'content-type': 'application/json' }, JSON.stringify(names.map(n => ({ name: n }))))
        }
        // A DELETE sent here by mistake would destroy the file.
        problems.push(`${req.method} on storage`)
        return end(405)
      }
      if (req.method === 'DELETE') {
        if (!object) { problems.push('container purge'); return end(400) }
        if (purgeQuota-- <= 0) return end(498)
        purged.push(object)
        return end(204)
      }
      if (object) problems.push(`${req.method} on object`)
      if (req.method === 'PUT' || req.method === 'POST') {
        if (req.method === 'POST' && !container.cdn) return end(404)
        for (const h of ['x-cdn-enabled', 'x-log-retention']) if (!/^(True|False)$/.test(String(req.headers[h]))) problems.push(`${h}: ${req.headers[h]}`)
        const ttl = req.headers['x-ttl'] === undefined ? container.cdn?.ttl ?? 259_200 : Number(req.headers['x-ttl'])
        if (!(ttl >= 900 && ttl <= 31_536_000)) return end(400)
        const created = !container.cdn
        container.cdn = { enabled: req.headers['x-cdn-enabled'] === 'True', logs: req.headers['x-log-retention'] === 'True', ttl }
        return end(created ? 201 : 202)
      }
      if (req.method !== 'HEAD') { problems.push(String(req.method)); return end(405) }
      if (!container.cdn) return end(404)
      end(204, { 'X-Cdn-Enabled': container.cdn.enabled ? 'True' : 'False', 'X-Ttl': String(container.cdn.ttl), 'X-Log-Retention': container.cdn.logs ? 'True' : 'False', 'X-Cdn-Uri': 'http://081e.r49.cf0.rackcdn.com', 'X-Cdn-Ssl-Uri': 'https://83c4.ssl.cf0.rackcdn.com' })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    stop = () => new Promise(done => { server.close(() => done()); server.closeAllConnections() })
  })
  afterEach(async () => { await stop(); expect(problems).toEqual([]) })

  const volume: PathRef = { path: '/my files', type: 'volume' }
  function create(storage = true) {
    const client = new HttpClient({ context: createTestContext(), headers: { 'x-auth-token': 'token' } })
    return cloudFilesCdn({ client, managementUrl: async () => `${base}/cdn/v1/MossoCloudFS_1`, ...(storage && { storageUrl: async () => `${base}/storage/v1/MossoCloudFS_1` }) })
  }

  test('publishes, changes and withdraws a container', async () => {
    const cdn = create()
    expect(cdn.methods(volume)).toEqual(['download'])
    const none = await cdn.read(volume, 'download')
    expect(none).toEqual({ method: 'download', enabled: false, status: 'None', cnames: [] })
    expect(await cdn.write(volume, none)).toEqual(none)
    expect(calls).not.toContain('PUT cdn')
    const on = await cdn.write(volume, { ...none, enabled: true, ttl: 60, indexDocument: 'index.html', errorDocument: 'error.html', logging: { enabled: true } })
    expect(on).toEqual({
      method: 'download', enabled: true, status: 'CDN Enabled', cnames: [], url: 'https://83c4.ssl.cf0.rackcdn.com', ttl: 900,
      indexDocument: 'index.html', errorDocument: 'error.html', logging: { enabled: true, target: '.CDN_ACCESS_LOGS' },
    })
    expect(containers['my files']!.meta).toEqual({ 'web-index': 'index.html', 'web-error': 'error.html' })
    const { errorDocument: _, ...rest } = on
    const off = await cdn.write(volume, { ...rest, enabled: false })
    expect(off).toMatchObject({ enabled: false, status: 'CDN Disabled', ttl: 900, logging: { enabled: true } })
    expect(containers['my files']!.meta).toEqual({ 'web-index': 'index.html' })
    expect(calls.filter(c => /PUT|POST cdn/.test(c))).toEqual(['PUT cdn', 'POST cdn'])
  })

  test('links of published containers only', async () => {
    const cdn = create()
    const file: PathRef = { path: '/my files/dir/ü.png', type: 'file' }
    expect(cdn.urls(file)).toEqual([])
    await cdn.write(volume, { method: 'download', enabled: true, status: '', cnames: [] })
    expect(cdn.urls(file).map(u => u.url)).toEqual(['http://081e.r49.cf0.rackcdn.com/dir/%C3%BC.png', 'https://83c4.ssl.cf0.rackcdn.com/dir/%C3%BC.png'])
    cdn.close()
    expect(cdn.urls(file)).toEqual([])
  })

  test('purges files and small folders within the daily limit', async () => {
    const cdn = create()
    await cdn.purge!(volume, 'download', [{ path: '/my files/a b.txt', type: 'file' }, { path: '/my files/dir', type: 'directory' }, { path: '/my files/dir/ü.png', type: 'file' }])
    expect(purged).toEqual(['a b.txt', 'dir/ü.png', 'dir/sub/c.png'])
    purgeQuota = 0
    await expect(cdn.purge!(volume, 'download', [{ path: '/my files/a b.txt', type: 'file' }])).rejects.toMatchObject({ code: 'quota-exceeded' })
    // Too large folders are refused before anything is purged.
    purged = []
    purgeQuota = 25
    containers['my files']!.objects = Array.from({ length: 40 }, (_, i) => `f${i}`)
    await expect(cdn.purge!(volume, 'download', [volume])).rejects.toMatchObject({ code: 'quota-exceeded' })
    expect(purged).toEqual([])
    await expect(create(false).purge!(volume, 'download', [volume])).rejects.toMatchObject({ code: 'unsupported' })
  })
})
