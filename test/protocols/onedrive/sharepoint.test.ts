import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteItem, Session } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/onedrive/index.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { GraphMock } from './mock.ts'
import { connect } from './support.ts'

const names = (items: RemoteItem[]) => items.map(i => i.name).sort()

describe('SharePoint', () => {
  const mock = new GraphMock()
  let session: Session
  const { root: documents } = mock.addDrive('Documents')
  const { root: archive } = mock.addDrive('Archive')
  beforeAll(async () => {
    await mock.start()
    const origin = 'https://contoso.sharepoint.com'
    mock.rootSite = mock.site('root', origin, 'c0')
    mock.rootSite.drives.push(mock.addDrive('Home'))
    const marketing = mock.site('marketing', `${origin}/sites/marketing`, 'c1')
    marketing.drives.push(documents.drive, archive.drive)
    const events = mock.site('events', `${origin}/sites/marketing/events`, 'c1')
    const spring = mock.site('spring', `${origin}/sites/marketing/events/spring`, 'c1')
    spring.drives.push(mock.addDrive('Plans'))
    events.sites.push(spring)
    marketing.sites.push(events)
    const twin = (path: string) => { const s = mock.site('team', `${origin}${path}`); s.drives.push(mock.addDrive(path)); return s }
    mock.sites.push(marketing, twin('/sites/team'), twin('/teams/team'), { ...mock.site('hidden', `${origin}/sites/hidden`), hidden: true, drives: [mock.addDrive('Secret')] },
      { ...mock.site('megan', `${origin}/personal/megan`), isPersonalSite: true })
    const group = (displayName: string, groupTypes: string[]) => ({ id: `id-${displayName}`, displayName, groupTypes, drives: [mock.addDrive(`${displayName} files`)] })
    mock.groups.push(group('R/D', ['Unified']), group('Security', []))
    ;({ session } = await connect(mock, 'sharepoint', { options: { 'sharepoint.groups.enable': 'true' } }))
  })
  afterAll(async () => { await session.close(); await mock.stop() })
  beforeEach(() => { mock.log.length = 0 })

  it('shows the documented folders', async () => {
    expect((await listAll(session, folder('/'))).map(i => [i.name, i.type])).toEqual([['Default', 'volume'], ['Groups', 'volume'], ['Sites', 'volume']])
    expect(names(await listAll(session, folder('/Default')))).toEqual(['Drives', 'Sites'])
    expect(names(await listAll(session, folder('/Default/Drives')))).toEqual(['Home'])
  })
  it('lists subsites below their parent only, and separates equal names', async () => {
    const sites = await listAll(session, folder('/Sites'))
    expect(names(sites)).toEqual(['marketing', 'root', 'team (contoso.sharepoint.com∕sites∕team)', 'team (contoso.sharepoint.com∕teams∕team)'])
    expect(sites.find(s => s.name === 'marketing')!.attributes).toMatchObject({ displayName: 'marketing title', link: 'https://contoso.sharepoint.com/sites/marketing' })
    expect(names(await listAll(session, folder('/Sites/marketing/Sites')))).toEqual(['events'])
    expect(names(await listAll(session, folder('/Sites/marketing/Sites/events/Sites/spring/Drives')))).toEqual(['Plans'])
  })
  it('lists the libraries of Microsoft 365 groups', async () => {
    const [group, ...others] = await listAll(session, folder('/Groups'))
    expect(others).toEqual([])
    expect(group!.name).toBe('R∕D')
    expect(names(await listAll(session, group!))).toEqual(['R∕D files'])
  })
  it('offers groups only when asked to, because the permission needs the consent of an administrator', async () => {
    const scopes: string[][] = []
    const oauth = { authorize: async (_h: unknown, _d: unknown, config: { scopes: string[] }) => { scopes.push(config.scopes); return { accessToken: mock.token } } }
    const plain = await connect(mock, 'sharepoint', { oauth })
    expect(names(await listAll(plain.session, folder('/')))).toEqual(['Default', 'Sites'])
    for (const p of ['/Groups', '/Groups/R∕D', '/Groups/R∕D/R∕D files']) await expect(plain.session.features.stat(folder(p))).rejects.toMatchObject({ code: 'not-found' })
    expect(mock.requests(/memberOf|\/groups\//)).toEqual([])
    const all = await connect(mock, 'sharepoint', { oauth, options: { 'sharepoint.groups.enable': 'true' } })
    expect(names(await listAll(all.session, folder('/')))).toEqual(['Default', 'Groups', 'Sites'])
    expect(scopes.map(s => s.includes('GroupMember.Read.All'))).toEqual([false, true])
    expect(protocol.descriptors.flatMap(d => d.oauth!.scopes)).not.toContain('GroupMember.Read.All')
    await plain.session.close(); await all.session.close()
  })
  it.each(['limited', 'refused'] as const)('asks again for the permission when the stored login does not include it (%s)', async access => {
    const forced: (boolean | undefined)[] = []
    mock.groupAccess = access
    const oauth = { authorize: async (_h: unknown, _d: unknown, _c: unknown, o?: { force?: boolean }) => { forced.push(o?.force); if (o?.force) mock.groupAccess = 'full'; return { accessToken: mock.token } } }
    const { session: again } = await connect(mock, 'sharepoint', { oauth, options: { 'sharepoint.groups.enable': 'true' } })
    expect(forced).toEqual([undefined, true])
    expect(names(await listAll(again, folder('/Groups')))).toEqual(['R∕D'])
    await again.close()
  })
  it('does not open the browser again for every connection when the permission is never granted', async () => {
    mock.groupAccess = 'limited'
    let forced = 0
    const oauth = { authorize: async (_h: unknown, _d: unknown, _c: unknown, o?: { force?: boolean }) => { if (o?.force) forced++; return { accessToken: mock.token } } }
    for (let i = 0; i < 3; i++) await (await connect(mock, 'sharepoint', { oauth, options: { 'sharepoint.groups.enable': 'true' } }, 'pool')).session.close()
    mock.groupAccess = 'full'
    expect(forced).toBe(1)
  })
  it('explains who has to approve the permission for groups, and that the login has to be repeated', async () => {
    const options = { 'sharepoint.groups.enable': 'true' }
    const explained = { message: expect.stringMatching(/GroupMember\.Read\.All.*administrator.*log in again.*sharepoint\.groups\.enable/is) as string }
    // The provider refuses the login that asks for the permission.
    const refused = { authorize: async () => { throw new BackendError('login-failure', 'Access was denied', { status: 'access_denied' }) } }
    await expect(connect(mock, 'sharepoint', { oauth: refused, options })).rejects.toMatchObject({ code: 'login-failure', ...explained })
    await expect(connect(mock, 'sharepoint', { oauth: refused })).rejects.toMatchObject({ message: 'Access was denied' })
    // The login succeeds without granting it. Everything else has to remain usable.
    for (const access of ['limited', 'refused'] as const) {
      mock.groupAccess = access
      const { session: limited } = await connect(mock, 'sharepoint', { options })
      await expect(listAll(limited, folder('/Groups'))).rejects.toMatchObject({ code: 'access-denied', path: '/Groups', ...explained })
      expect(names(await listAll(limited, folder('/Default/Drives')))).toEqual(['Home'])
      await limited.close()
    }
    mock.groupAccess = 'full'
  })
  it('connects without access to the root site', async () => {
    mock.intercept = r => r.path.startsWith('/v1.0/sites/root') ? { status: 403, body: { error: { code: 'accessDenied', message: 'Access denied' } } } : undefined
    const { session: limited } = await connect(mock, 'sharepoint')
    mock.intercept = undefined
    expect(names(await listAll(limited, folder('/Sites/marketing/Drives')))).toEqual(['Archive', 'Documents'])
    await limited.close()
  })
  it('reports a library that is listed but cannot be opened', async () => {
    const { session: fresh } = await connect(mock, 'sharepoint')
    mock.intercept = r => r.path.includes(`/drives/${archive.drive.id}/`) ? { status: 404, body: { error: { code: 'itemNotFound', message: 'gone' } } } : undefined
    mock.log.length = 0
    const path = '/Sites/marketing/Drives/Archive'
    await expect(listAll(fresh, folder(path))).rejects.toMatchObject({ code: 'not-found' })
    await expect(fresh.features.stat(folder(path))).rejects.toMatchObject({ code: 'not-found' })
    await expect(fresh.features.stat(file(`${path}/a.txt`))).rejects.toMatchObject({ code: 'not-found' })
    mock.intercept = undefined
    expect(mock.log.length).toBeLessThan(30)
    await fresh.close()
  }, 5000)
  it('opens deep paths in a new session', async () => {
    mock.add(mock.add(documents, 'a'), 'b.txt', 'b')
    const { session: fresh } = await connect(mock, 'sharepoint')
    const { features: f } = fresh
    const path = '/Sites/marketing/Drives/Documents/a/b.txt'
    expect((await readAll(await f.read(file(path)))).toString()).toBe('b')
    for (const p of ['/Sites/marketing', '/Sites/marketing/Drives', '/Sites/marketing/Drives/Documents', '/Sites']) expect(await f.stat(folder(p))).toMatchObject({ path: p, type: 'volume' })
    await expect(f.stat(folder('/Sites/nope'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(f.stat(folder('/Sites/marketing/Drives/Nope'))).rejects.toMatchObject({ code: 'not-found' })
    await fresh.close()
  })
  it('copies between libraries, but leaves moves between them to the caller', async () => {
    const { copy, move } = session.features
    mock.add(documents, 'c.txt', 'c')
    const from = file('/Sites/marketing/Drives/Documents/c.txt'), to = file('/Sites/marketing/Drives/Archive/c.txt')
    expect(move!.supported(from, to)).toBe(false)
    expect(copy!.supported(from, to)).toBe(true)
    expect(await copy!.run(from, to)).toMatchObject({ path: to.path })
    expect(mock.find(archive.drive, 'c.txt')!.data.toString()).toBe('c')
  })
  it('accepts that libraries change Office documents', async () => {
    mock.tamper = data => Buffer.concat([data, Buffer.from('properties')])
    const path = '/Sites/marketing/Drives/Documents/x.docx', { write, multipart, stat } = session.features
    const results = [await write!(file(path), bufferStream('doc'), { size: 3 }), await write!(file(path), bufferStream('doc'), { size: 3, modified: 1000 })]
    const upload = await multipart!.create(file(path), { size: 3 })
    results.push(await multipart!.complete(upload, [await multipart!.uploadPart(upload, 1, bufferStream('doc'), { offset: 0, size: 3 })]))
    mock.tamper = undefined
    // The transfer engine takes another size or checksum than that of the local file for a damaged upload.
    for (const { attributes } of results) {
      expect(attributes.size).toBeUndefined()
      expect(attributes.checksum).toBeUndefined()
    }
    expect((await stat(file(path))).attributes.size).toBe(13)
    expect((await write!(file(path), bufferStream('doc'), { size: 3 })).attributes).toMatchObject({ size: 3, checksum: { algorithm: 'quickxor' } })
  })
  it('searches all libraries of a site and knows quotas of libraries only', async () => {
    const { search, quota } = session.features
    mock.add(documents, 'needle 1', ''); mock.add(archive, 'needle 2', '')
    const found: string[] = []
    for await (const items of search!(folder('/Sites/marketing'), 'needle')) found.push(...items.map(i => i.path))
    expect(found.sort()).toEqual(['/Sites/marketing/Drives/Archive/needle 2', '/Sites/marketing/Drives/Documents/needle 1'])
    await expect((async () => { for await (const _ of search!(folder('/Sites'), 'x')) { /* none */ } })()).rejects.toMatchObject({ code: 'unsupported' })
    expect(await quota!({ path: folder('/Sites/marketing/Drives/Documents') })).toMatchObject({ used: 0 })
    await expect(quota!()).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('refuses changes to sites and libraries', async () => {
    const { mkdir, delete: remove, move } = session.features
    for (const p of ['/New', '/Sites/new', '/Sites/marketing/Drives/New']) await expect(mkdir!(folder(p))).rejects.toMatchObject({ code: 'unsupported' })
    await expect(remove!.run([folder('/Sites/marketing/Drives/Documents')])).rejects.toMatchObject({ code: 'unsupported' })
    expect(move!.supported(folder('/Sites/marketing'), folder('/Sites/sales'))).toBe(false)
  })
  it('connects to a single site by its address', async () => {
    const { session: site } = await connect(mock, 'sharepoint-site')
    expect(names(await listAll(site, folder('/Drives')))).toEqual(['Home'])
    // The search does not find this one.
    expect(names(await listAll(site, folder('/sites/hidden')))).toEqual(['Drives', 'Sites'])
    await site.features.mkdir!(folder('/sites/hidden/Drives/Secret/dir'))
    expect((await site.features.stat(folder('/sites/hidden/Drives/Secret/dir'))).type).toBe('directory')
    expect(names(await listAll(site, folder('/sites/marketing/Sites/events/Sites')))).toEqual(['spring'])
    await expect(listAll(site, folder('/sites/none'))).rejects.toMatchObject({ code: 'not-found' })
    await site.close()
  })
})
