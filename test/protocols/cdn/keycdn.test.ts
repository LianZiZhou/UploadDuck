import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { PathRef } from '../../../src/core/contracts/index.ts'
import { createCustomOriginCdn } from '../../../src/protocols/cdn/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { S3 } from '../s3-auth/support/env.ts'

// Strict mock after https://www.keycdn.com/api
interface Zone { id: string; name: string; status: string; type: string; originurl?: string; cachemaxexpire?: string }
const FIELDS = new Set(['name', 'type', 'status', 'originurl', 'cachemaxexpire'])

describe('KeyCDN', () => {
  let zones: Zone[]
  let aliases: { id: string; name: string; zone_id: string }[]
  let purges: unknown[]
  let problems: string[]
  let base = ''
  let stop: () => Promise<void>
  beforeEach(async () => {
    zones = [{ id: '7', name: 'push', status: 'active', type: 'push' }, { id: '8', name: 'other', status: 'active', type: 'pull', originurl: 'https://example.net' }]
    aliases = [{ id: '1', name: 'cdn.example.net', zone_id: '8' }]
    purges = []; problems = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any> : {}
      const reply = (status: number, description: string, data?: object) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ status: status === 200 ? 'success' : 'error', description, ...(data && { data }) })) }
      if (req.headers.authorization !== 'Basic ' + Buffer.from('sk_prod_key:').toString('base64')) return reply(401, 'Authentication failed.')
      if (chunks.length && !req.headers['content-type']?.startsWith('application/json')) problems.push('content type')
      const [, resource, action, id] = /^\/(zones|zonealiases)(?:\/(purge|purgeurl))?(?:\/(\d+))?\.json$/.exec(req.url!) ?? []
      const zone = zones.find(z => z.id === id)
      if (resource === 'zones') for (const k of Object.keys(body)) if (!action && !FIELDS.has(k)) problems.push(`unknown parameter ${k}`)
      switch (`${req.method} ${resource}${action ? '/' + action : ''}${id ? '/id' : ''}`) {
        case 'GET zones': return reply(200, 'Data successfully received.', { zones })
        case 'POST zones': {
          if (!/^[a-z0-9]{1,20}$/i.test(body.name) || body.type !== 'pull' || !/^https?:\/\/[^/]+$/.test(body.originurl)) return reply(400, 'Invalid zone')
          const created = { cachemaxexpire: '1440', status: 'active', ...body, id: '1000' } as Zone
          zones.push(created)
          return reply(200, 'Zone successfully added.', { zone: created })
        }
        case 'PUT zones/id': Object.assign(zone!, body); return reply(200, 'Zone successfully changed.', { zone })
        case 'GET zones/purge/id': purges.push('all'); return reply(200, 'Cache has been cleared for zone.')
        case 'DELETE zones/purgeurl/id': purges.push(body.urls); return reply(200, 'Cache has been cleared for URL(s).')
        case 'GET zonealiases': return reply(200, 'Data successfully received.', { zonealiases: aliases })
        case 'POST zonealiases': { const alias = { id: String(aliases.length + 10), name: body.name as string, zone_id: String(body.zone_id) }; aliases.push(alias); return reply(200, 'Zone alias successfully added.', { zonealias: alias }) }
        case 'DELETE zonealiases/id': aliases = aliases.filter(a => a.id !== id); return reply(200, 'Zone alias successfully deleted.')
        default: problems.push(`${req.method} ${req.url}`); return reply(404, 'Not found')
      }
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    stop = () => new Promise(done => { server.close(() => done()); server.closeAllConnections() })
  })
  afterEach(async () => { await stop(); expect(problems).toEqual([]) })
  const root: PathRef = { path: '/var/www', type: 'directory' }

  test('zone of an FTP bookmark', async () => {
    const context = createTestContext({ options: { 'cdn.provider': 'keycdn', 'cdn.keycdn.endpoint': base }, answers: [{ password: 'wrong' }, { password: 'sk_prod_key' }] })
    const cdn = createCustomOriginCdn({ host: testHost(S3, { protocol: 'ftp', hostname: 'ftp.example.org', webUrl: 'https://www.example-site.org/shop/', defaultPath: '/var/www/' }), descriptor: S3, context })
    expect(cdn.name).toBe('KeyCDN')
    const none = await cdn.read(root, 'custom')
    expect(none).toEqual({ method: 'custom', enabled: false, status: 'None', origin: 'https://www.example-site.org', cnames: [] })
    expect(context.prompts.map(p => p.reason)).toEqual(['Enter the API key of your KeyCDN account.', 'Authentication failed.'])
    const on = await cdn.write(root, { ...none, enabled: true, cnames: ['cdn.example.org', 'old.example.org'], ttl: 7200 })
    expect(on).toEqual({ id: '1000', method: 'custom', enabled: true, status: 'Deployed', origin: 'https://www.example-site.org', url: 'https://examplesiteorg-3e8.kxcdn.com', cnames: ['cdn.example.org', 'old.example.org'], ttl: 7200 })
    const file: PathRef = { path: '/var/www/img/a b.png', type: 'file' }
    expect(cdn.urls(file).map(u => u.url)).toEqual(['https://examplesiteorg-3e8.kxcdn.com/shop/img/a%20b.png', 'https://cdn.example.org/shop/img/a%20b.png', 'https://old.example.org/shop/img/a%20b.png'])
    const off = await cdn.write(root, { ...on, enabled: false, cnames: ['cdn.example.org'] })
    expect(off).toMatchObject({ enabled: false, status: 'Inactive', cnames: ['cdn.example.org'] })
    // Zones and aliases of other sites are left alone.
    expect(aliases.map(a => a.name)).toEqual(['cdn.example.net', 'cdn.example.org'])
    await cdn.purge!(root, 'custom', [file])
    await cdn.purge!(root, 'custom', [root])
    expect(purges).toEqual([['examplesiteorg-3e8.kxcdn.com/shop/img/a%20b.png', 'cdn.example.org/shop/img/a%20b.png'], 'all'])
    cdn.close()
  })
})
