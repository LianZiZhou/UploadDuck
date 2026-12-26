import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { PathRef } from '../../../src/core/contracts/index.ts'
import { createCustomOriginCdn } from '../../../src/protocols/cdn/index.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import { S3 } from '../s3-auth/support/env.ts'

// Strict mock after https://www.keycdn.com/api
interface Zone { id: string; name: string; status: string; type: string; originurl?: string; cachemaxexpire?: string; [option: string]: string | null | undefined }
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
      if (Buffer.concat(chunks).length > 65_536) { problems.push('body larger than 64 KB'); res.writeHead(413).end(); return }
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
          const created = { cachemaxexpire: '1440', status: 'active', sslcert: 'shared', cachekeyhost: 'disabled', cachekeycookie: null, ...body, id: '1000' } as unknown as Zone
          zones.push(created)
          return reply(200, 'Zone successfully added.', { zone: created })
        }
        case 'PUT zones/id': Object.assign(zone!, body); return reply(200, 'Zone successfully changed.', { zone })
        case 'GET zones/purge/id': purges.push('all'); return reply(200, 'Cache has been cleared for zone.')
        case 'DELETE zones/purgeurl/id':
          if (zone!.cachekeyhost !== 'enabled') problems.push('only the zone URL can be purged')
          for (const url of body.urls as string[]) if (!aliases.some(a => url.startsWith(a.name + '/'))) problems.push(`unknown host in ${url}`)
          purges.push(body.urls)
          return reply(200, 'Cache has been cleared for URL(s).')
        case 'GET zonealiases': return reply(200, 'Data successfully received.', { zonealiases: aliases })
        case 'POST zonealiases': if (body.name === 'taken.example.org') return reply(400, 'Zone alias is already in use.'); { const alias = { id: String(aliases.length + 10), name: body.name as string, zone_id: String(body.zone_id) }; aliases.push(alias); return reply(200, 'Zone alias successfully added.', { zonealias: alias }) }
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
    // The host name of the zone contains a number of the account that the API does not tell.
    expect(on).toEqual({ id: '1000', method: 'custom', enabled: true, status: 'Deployed', origin: 'https://www.example-site.org', cnames: ['cdn.example.org', 'old.example.org'], ttl: 7200 })
    const file: PathRef = { path: '/var/www/img/a b.png', type: 'file' }
    expect(cdn.urls(file).map(u => u.url)).toEqual(['http://cdn.example.org/shop/img/a%20b.png', 'http://old.example.org/shop/img/a%20b.png'])
    const off = await cdn.write(root, { ...on, enabled: false, cnames: ['cdn.example.org'] })
    expect(off).toMatchObject({ enabled: false, status: 'Inactive', cnames: ['cdn.example.org'] })
    // Zones and aliases of other sites are left alone.
    expect(aliases.map(a => a.name)).toEqual(['cdn.example.net', 'cdn.example.org'])
    const zone = zones.at(-1)!
    const purge = async (files: PathRef[]) => { purges = []; await cdn.purge!(root, 'custom', files); return purges }
    // Cached under the host name of the zone, which is not known.
    expect(await purge([file])).toEqual(['all'])
    expect(context.confirms).toEqual(['KeyCDN cannot remove single files from the cache of the zone examplesiteorg. Clear the cache of the whole zone?'])
    const agree = context.login.confirm
    context.login.confirm = async () => false
    purges = []
    await expect(cdn.purge!(root, 'custom', [file])).rejects.toMatchObject({ code: 'canceled' })
    expect(purges).toEqual([])
    // Asked for by the user.
    expect(await purge([root])).toEqual(['all'])
    context.login.confirm = agree
    zone.cachekeyhost = 'enabled'
    expect(await purge([file])).toEqual([['cdn.example.org/shop/img/a%20b.png']])
    expect(await purge([root])).toEqual(['all'])
    // More than one request may hold.
    expect(await purge(Array.from({ length: 2000 }, (_, i) => ({ path: `/var/www/${'x'.repeat(40)}${i}`, type: 'file' as const })))).toEqual(['all'])
    // Every device, cookie, country ... has its own copy.
    for (const [option, value] of [['cachekeydevice', 'enabled'], ['cachekeycookie', 'lang'], ['cacheignorequerystring', 'disabled'], ['cachekeyscheme', 'enabled']] as const) {
      zone[option] = value
      expect(await purge([file]), option).toEqual(['all'])
      delete zone[option]
    }
    aliases = []
    expect(await purge([file])).toEqual(['all'])
    cdn.close()
  })

  test('an alias is only given up when its successor exists, and links use what its certificate allows', async () => {
    zones.push({ id: '9', name: 'mine', status: 'active', type: 'pull', originurl: 'http://ftp.example.org', sslcert: 'shared' })
    aliases.push({ id: '3', name: 'live.example.org', zone_id: '9' })
    const context = createTestContext({ options: { 'cdn.provider': 'keycdn', 'cdn.keycdn.endpoint': base }, credentials: { password: 'sk_prod_key' } })
    const cdn = createCustomOriginCdn({ host: testHost(S3, { protocol: 'ftp', hostname: 'ftp.example.org' }), descriptor: S3, context })
    const d = await cdn.read(root, 'custom')
    expect(Object.keys(d).sort()).toEqual(['cnames', 'enabled', 'id', 'method', 'origin', 'status'])
    const link = () => cdn.urls({ path: '/a', type: 'file' }).map(u => u.url)
    // The shared certificate only covers the host name of the zone.
    expect(link()).toEqual(['http://live.example.org/a'])
    await expect(cdn.write(root, { ...d, cnames: ['taken.example.org'] })).rejects.toMatchObject({ message: 'Zone alias is already in use.' })
    expect(aliases.map(a => a.name)).toContain('live.example.org')
    zones.at(-1)!.sslcert = 'letsencrypt'
    await cdn.write(root, { ...d, cnames: ['next.example.org'] })
    expect(aliases.filter(a => a.zone_id === '9').map(a => a.name)).toEqual(['next.example.org'])
    expect(link()).toEqual(['https://next.example.org/a'])
    cdn.close()
  })

  test('the API key is not sent without encryption', async () => {
    const context = createTestContext({ options: { 'cdn.provider': 'keycdn', 'cdn.keycdn.endpoint': 'http://keycdn.example' }, credentials: { password: 'sk_prod_key' } })
    let connections = 0
    context.connector.connect = async () => { connections++; throw new Error('not reached') }
    const cdn = createCustomOriginCdn({ host: testHost(S3, { protocol: 'ftp', hostname: 'ftp.example.org' }), descriptor: S3, context })
    await expect(cdn.read(root, 'custom')).rejects.toMatchObject({ code: 'invalid-argument', message: 'The connection to keycdn.example is not encrypted. Passwords and files can be read by others on the network.' })
    expect(connections).toBe(0)
  })

  test('the API key does not follow a redirect', async () => {
    let stolen = 0
    const thief = createServer((_req, res) => { stolen++; res.end('{}') })
    await new Promise<void>(done => thief.listen(0, '127.0.0.1', done))
    const redirecting = createServer((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${(thief.address() as AddressInfo).port}/` }).end() })
    await new Promise<void>(done => redirecting.listen(0, '127.0.0.1', done))
    try {
      const context = createTestContext({ options: { 'cdn.provider': 'keycdn', 'cdn.keycdn.endpoint': `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}` }, credentials: { password: 'sk_prod_key' } })
      const cdn = createCustomOriginCdn({ host: testHost(S3, { protocol: 'ftp', hostname: 'ftp.example.org' }), descriptor: S3, context })
      await expect(cdn.read(root, 'custom')).rejects.toMatchObject({ code: 'interoperability' })
      expect(stolen).toBe(0)
    } finally { for (const s of [thief, redirecting]) { s.closeAllConnections(); s.close() } }
  })
})
