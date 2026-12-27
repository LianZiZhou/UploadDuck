import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProtocolDescriptor, Session } from '../../../src/core/contracts/index.ts'
import { createConnector } from '../../../src/core/net/connector.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/deepbox/index.ts'
import { conformance, file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'
import type { TestContext, TestContextOptions } from '../../support/context.ts'
import { MockDeepBox } from './mock.ts'
import type { Box, Node } from './mock.ts'
import { checkStalledDownload, checkStalledUpload, StalledServer } from '../storegate/stalls.ts'

const DOCS = '/Section/Box/Documents'
const INBOX = '/Section/Box/Inbox'
const TRASH = '/Section/Box/Trash'
const descriptor: ProtocolDescriptor = { ...protocol.descriptors[0]!, secure: false }

async function open(server: MockDeepBox, options: TestContextOptions = {}): Promise<{ session: Session; context: TestContext }> {
  const context = createTestContext(options)
  const session = protocol.createSession(testHost(descriptor, { port: server.port }), descriptor, context)
  await session.connect()
  return { session, context }
}
const text = async (stream: Readable | Promise<Readable>) => (await readAll(await stream)).toString()

const shared = new MockDeepBox()
shared.addBox(shared.addDeepBox('Section'), 'Box')
conformance('deepbox', {
  root: DOCS,
  connect: async () => (await open(await shared.start())).session,
  teardown: async () => { await shared.stop(); expect(shared.violations).toEqual([]) },
})

describe('deepbox', () => {
  let server: MockDeepBox
  let section: string
  let box: Box
  let s: Session
  let context: TestContext
  const put = (path: string, data: string | Buffer, options = {}) => { const b = Buffer.from(data as string); return s.features.write!(file(path), bufferStream(b), { size: b.length, ...options }) }
  const inDocuments = (name: string): Node | undefined => server.named(box.roots.files.nodeId, name)[0]
  const add = (name: string, data = name, extra: Partial<Node> = {}) => server.add(box.roots.files.nodeId, name, false, { data: Buffer.from(data), ...extra })
  const deny = (node: Node, ...rights: string[]) => { for (const right of rights) node.policy[right] = false }
  beforeEach(async () => {
    server = await new MockDeepBox().start()
    section = server.addDeepBox('Section')
    box = server.addBox(section, 'Box');
    ({ session: s, context } = await open(server))
  })
  afterEach(async () => { await s.close(); await server.stop(); expect(server.violations).toEqual([]) })

  describe('hierarchy', () => {
    it('shows DeepBoxes, boxes and base folders', async () => {
      server.addBox(section, 'Restricted', { canListQueue: false, canListFilesRoot: true, canAddFilesRoot: false, canAccessTrash: false })
      expect((await listAll(s, folder('/'))).map(i => [i.path, i.type, i.fileId])).toEqual([['/Section', 'volume', section]])
      expect((await listAll(s, folder('/Section'))).map(i => [i.path, i.type])).toEqual([['/Section/Box', 'directory'], ['/Section/Restricted', 'directory']])
      expect((await listAll(s, folder('/Section/Box'))).map(i => [i.path, i.attributes.writable])).toEqual([[INBOX, true], [DOCS, true], [TRASH, false]])
      expect((await listAll(s, folder('/Section/Restricted'))).map(i => [i.name, i.attributes.writable])).toEqual([['Documents', false]])
      await expect(listAll(s, folder('/Section/Restricted/Inbox'))).rejects.toMatchObject({ code: 'not-found' })
      for (const p of ['/', '/Section', '/Section/Box', DOCS]) expect(await s.features.stat(folder(p))).toMatchObject({ path: p })
      for (const p of ['/x', '/Section/x', '/Section/Box/x', `${DOCS}/x`]) await expect(s.features.stat(folder(p))).rejects.toMatchObject({ code: 'not-found' })
    })

    it('tells DeepBoxes with the same name apart', async () => {
      const ids = [server.addDeepBox('Twin'), server.addDeepBox('Twin')]
      const second = server.addBox(ids[1]!, 'B')
      const names = ids.map(id => `Twin [${id.slice(0, 8)}]`)
      expect((await listAll(s, folder('/'))).map(i => i.name)).toEqual(['Section', ...names])
      await put(`/${names[1]}/B/Documents/a.txt`, 'a')
      expect(server.children(second.roots.files.nodeId)).toHaveLength(1)
    })

    it.each([300, 100])('reads long folders in pages of %i', async limit => {
      server.maxLimit = limit
      for (let i = 0; i < 650; i++) add(`f${String(i).padStart(3, '0')}`)
      const chunks: number[] = []
      for await (const c of s.features.list(folder(DOCS))) chunks.push(c.length)
      expect(chunks).toEqual(limit === 300 ? [300, 300, 50] : [100, 100, 100, 100, 100, 100, 50])
    })

    it('shows names with slashes and keeps them', async () => {
      const node = add('1/2.txt', 'x')
      const [item] = await listAll(s, folder(DOCS))
      expect(item).toMatchObject({ name: '1\u22152.txt', attributes: { displayName: '1/2.txt' } })
      expect(await text(s.features.read(file(item!.path)))).toBe('x')
      await put(item!.path, 'y')
      expect(node).toMatchObject({ name: '1/2.txt', data: Buffer.from('y') })
    })

    it('maps the policy to attributes', async () => {
      deny(add('a.txt'), 'canRevision', 'canDownload', 'canDirectDownload')
      server.add(box.roots.files.nodeId, 'd', true, { hidden: true })
      const [a, d] = await listAll(s, folder(DOCS))
      expect(a!.attributes).toMatchObject({ readable: false, writable: false, owner: 'Alice', size: 5 })
      expect(d!.attributes).toMatchObject({ readable: true, writable: true, hidden: true })
    })
  })

  describe('uploads', () => {
    it('go to Documents, folders and the inbox', async () => {
      const d = await s.features.mkdir!(folder(`${DOCS}/d`))
      for (const p of [DOCS, d.path, INBOX]) await put(`${p}/a.txt`, p, { contentType: 'text/plain' })
      expect(server.requests('addContent', 'addContent_1', 'addQueue').map(c => [c.id, c.form!.contentType, c.form!.data.toString()])).toEqual([['addContent', 'text/plain', DOCS], ['addContent_1', 'text/plain', d.path], ['addQueue', 'text/plain', INBOX]])
      expect(await text(s.features.read(file(`${INBOX}/a.txt`)))).toBe(INBOX)
    })

    it('replace the content of an existing file instead of adding another one', async () => {
      const first = await put(`${DOCS}/a.txt`, 'one')
      const second = await put(`${DOCS}/a.txt`, 'two!')
      expect(second).toMatchObject({ ref: { fileId: first.ref.fileId }, attributes: { size: 4 } })
      expect(server.requests('replaceCurrentRevision')[0]!.form).toMatchObject({ field: 'file', filename: 'a.txt' })
      expect(server.children(box.roots.files.nodeId)).toHaveLength(1)
    })

    it('create the file again when the known one is gone', async () => {
      const { ref } = await put(`${DOCS}/a.txt`, 'one')
      server.nodes.delete(ref.fileId!)
      expect((await put(`${DOCS}/a.txt`, 'two', {})).ref.fileId).not.toBe(ref.fileId)
      const other = await s.features.write!({ ...ref, path: `${DOCS}/b.txt` }, bufferStream('b'), { size: 1, exists: true })
      expect(server.nodes.get(other.ref.fileId!)!.name).toBe('b.txt')
    })

    it('never write into a file that was moved to the trash', async () => {
      const { ref } = await put(`${DOCS}/a.txt`, 'one')
      const node = server.nodes.get(ref.fileId!)!
      Object.assign(node, { parent: box.roots.trash.nodeId, deletedFrom: node.parent })
      await put(`${DOCS}/a.txt`, 'two')
      await s.features.write!({ ...ref, path: `${DOCS}/a.txt` }, bufferStream('three'), { size: 5 })
      expect(node.data.toString()).toBe('one')
      expect(server.named(box.roots.files.nodeId, 'a.txt').map(n => n.data.toString())).toEqual(['three'])
    })

    it('keep dates if allowed', async () => {
      const modified = Date.UTC(2021, 1, 2, 3, 4, 5), created = Date.UTC(2020, 1, 1)
      expect((await put(`${DOCS}/a.txt`, 'a', { modified, created })).attributes).toMatchObject({ modified, created })
      expect(inDocuments('a.txt')).toMatchObject({ modified: new Date(modified).toISOString(), created: new Date(created).toISOString() })
      deny(inDocuments('a.txt')!, 'canWriteSystemMetadata')
      expect((await put(`${DOCS}/a.txt`, 'b', { modified: 1000 })).attributes.modified).toBeGreaterThan(modified)
      expect(server.requests('updateNode')).toHaveLength(1)
    })

    it('take names that forms cannot represent', async () => {
      await put(`${DOCS}/say "hi".txt`, 'a')
      expect(server.requests('addContent')[0]!.form!.filename).toBe('say %22hi%22.txt')
      expect(inDocuments('say "hi".txt')).toBeDefined()
      expect(await text(s.features.read(file(`${DOCS}/say "hi".txt`)))).toBe('a')
    })

    it('stream content of unknown length', async () => {
      const data = randomBytes(3_000_000)
      await s.features.write!(file(`${DOCS}/u.bin`), bufferStream(data), {})
      expect(inDocuments('u.bin')!.data.equals(data)).toBe(true)
      expect(server.requests('addContent')[0]!.headers).toMatchObject({ 'transfer-encoding': 'chunked' })
    })

    it.each([3, 9])('fail when the source does not have the announced size (%i)', async size => {
      await expect(s.features.write!(file(`${DOCS}/a.txt`), bufferStream('abcdef'), { size })).rejects.toMatchObject({ code: 'interoperability', path: `${DOCS}/a.txt` })
      expect(inDocuments('a.txt')).toBeUndefined()
    })

    it('can be cancelled', async () => {
      const controller = new AbortController()
      const source = Readable.from((async function* () { yield Buffer.alloc(100); controller.abort(); await new Promise(r => setTimeout(r, 50)); yield Buffer.alloc(100) })(), { objectMode: false })
      await expect(s.features.write!(file(`${DOCS}/a.txt`), source, { size: 200, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      expect(source.destroyed).toBe(true)
      expect(inDocuments('a.txt')).toBeUndefined()
    })

    it('can be cancelled while the source does not deliver', async () => {
      await checkStalledUpload(randomBytes(1000), (source, signal) => s.features.write!(file(`${DOCS}/a.bin`), source, { size: 5000, signal }))
      await checkStalledUpload(randomBytes(1000), (source, signal) => s.features.write!(file(`${DOCS}/a.bin`), source, { signal }))
      expect(inDocuments('a.bin')).toBeUndefined()
    })

    it('respect limits and base folders without asking the server', async () => {
      const calls = server.calls.length
      await expect(s.features.write!(file(`${DOCS}/a.bin`), bufferStream(''), { size: 2 ** 31 + 1 })).rejects.toMatchObject({ code: 'invalid-argument' })
      for (const p of ['/a', '/Section/a', '/Section/Box/a', `${TRASH}/a`]) await expect(put(p, 'x')).rejects.toMatchObject({ code: 'unsupported' })
      expect(server.calls.length).toBe(calls)
    })

    it('read a long folder only once', async () => {
      for (let i = 0; i < 700; i++) add(`f${i}`)
      for (let i = 0; i < 20; i++) await put(`${DOCS}/new${i}`, 'x')
      expect(server.requests('listFiles')).toHaveLength(3)
    })

    it('find a folder that was replaced meanwhile', async () => {
      const old = await s.features.mkdir!(folder(`${DOCS}/d`))
      server.nodes.delete(old.fileId!)
      const next = server.add(box.roots.files.nodeId, 'd', true)
      await s.features.stat(folder(`${DOCS}/d`))
      await put(`${DOCS}/d/a.txt`, 'a')
      expect(server.children(next.nodeId)).toHaveLength(1)
    })
  })

  describe('downloads', () => {
    it('cut the range out of a complete answer', async () => {
      add('r.txt', '0123456789')
      server.ignoreRange = true
      expect(await text(s.features.read(file(`${DOCS}/r.txt`), { offset: 2, length: 3 }))).toBe('234')
      server.ignoreRange = false
      expect(await text(s.features.read(file(`${DOCS}/r.txt`), { offset: 10 }))).toBe('')
    })

    it('close the connection when the server stops in the middle', async () => {
      add('a.bin')
      const stalled = await new StalledServer().start()
      try {
        server.storageOrigin = stalled.origin
        await checkStalledDownload(s.features, `${DOCS}/a.bin`, stalled)
      } finally { await stalled.stop() }
    })

    it('are prepared when direct downloads are not allowed', async () => {
      deny(add('a.txt', 'abc'), 'canDirectDownload')
      expect(await text(s.features.read(file(`${DOCS}/a.txt`)))).toBe('abc')
      expect(server.requests('requestDownload', 'downloadStatus').map(c => c.id)).toEqual(['requestDownload', 'downloadStatus', 'downloadStatus'])
    })

    it('are refused for infected files', async () => {
      const [a, b] = [add('a.txt'), add('b.txt')]
      deny(b, 'canDirectDownload')
      server.infected = new Set([a.nodeId, b.nodeId])
      for (const n of ['a.txt', 'b.txt']) await expect(s.features.read(file(`${DOCS}/${n}`))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('virus') as string })
    })

    it('end when the server holds the address back', async () => {
      deny(add('a.txt'), 'canDirectDownload')
      server.issue = { level: 'error', messageId: 'avScan.failed', info: 'The scan failed' }
      await expect(s.features.read(file(`${DOCS}/a.txt`))).rejects.toMatchObject({ code: 'access-denied', message: expect.stringContaining('The scan failed') as string })
      expect(server.requests('downloadStatus').length).toBeLessThan(4)
    })

    it('are refused without permission', async () => {
      deny(add('a.txt'), 'canDirectDownload', 'canDownload')
      await expect(s.features.read(file(`${DOCS}/a.txt`))).rejects.toMatchObject({ code: 'access-denied', path: `${DOCS}/a.txt` })
    })

    it('keep their address out of the transcript', async () => {
      add('a.txt')
      await text(s.features.read(file(`${DOCS}/a.txt`)))
      const log = context.lines.map(l => l.line).join('\n')
      for (const secret of [...server.signed.keys(), 'test-token']) expect(log).not.toContain(secret)
      expect(log).toContain('GET /******** HTTP/1.1')
    })
  })

  describe('deletion', () => {
    it('moves items to the trash, and removes them for good there', async () => {
      const [a, b] = [add('a.txt'), add('b.txt')]
      await s.features.delete!.trash!([file(`${DOCS}/a.txt`)])
      await s.features.delete!.run([file(`${DOCS}/b.txt`)])
      expect(server.nodes.has(b.nodeId)).toBe(false)
      const [trashed] = await listAll(s, folder(TRASH))
      expect(trashed).toMatchObject({ path: `${TRASH}/a.txt`, fileId: a.nodeId, attributes: { trashed: true } })
      await expect(s.features.stat({ ...trashed!, path: `${DOCS}/a.txt` })).rejects.toMatchObject({ code: 'not-found' })
      await s.features.delete!.trash!([trashed!])
      expect(server.nodes.has(a.nodeId)).toBe(false)
    })

    it('needs the right for the kind of deletion', async () => {
      const node = add('a.txt')
      deny(node, 'canPurge')
      await expect(s.features.delete!.run([file(`${DOCS}/a.txt`)])).rejects.toMatchObject({ code: 'access-denied', path: `${DOCS}/a.txt` })
      expect(server.requests('deletePurgeNode')).toHaveLength(0)
      await s.features.delete!.trash!([file(`${DOCS}/a.txt`)])
      expect(node.deletedFrom).toBeDefined()
    })

    it('does not guess between files with the same name', async () => {
      const [a, b] = [add('a.txt', '1'), add('a.txt', '2')]
      for (const act of [() => s.features.delete!.run([file(`${DOCS}/a.txt`)]), () => put(`${DOCS}/a.txt`, 'x'), () => s.features.move!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`))]) {
        await expect(act()).rejects.toMatchObject({ code: 'conflict' })
      }
      expect((await s.features.stat(file(`${DOCS}/a.txt`))).fileId).toBe(a.nodeId)
      await s.features.delete!.run([{ ...file(`${DOCS}/a.txt`), fileId: b.nodeId }])
      expect(server.children(box.roots.files.nodeId)).toEqual([a])
      expect((await put(`${DOCS}/a.txt`, 'x')).ref.fileId).toBe(a.nodeId)
    })

    it('leaves boxes and base folders alone', async () => {
      const calls = server.calls.length
      for (const p of ['/Section', '/Section/Box', DOCS, TRASH]) {
        await expect(s.features.delete!.run([folder(p)])).rejects.toMatchObject({ code: 'unsupported' })
        await expect(s.features.move!.run(folder(p), folder(`${DOCS}/x`))).rejects.toMatchObject({ code: 'unsupported' })
      }
      for (const p of ['/x', '/Section/x', '/Section/Box/x', `${INBOX}/x`]) await expect(s.features.mkdir!(folder(p))).rejects.toMatchObject({ code: 'unsupported' })
      expect(server.calls.length).toBe(calls)
    })
  })

  describe('moving and copying', () => {
    it('files a document from the inbox under a new name', async () => {
      const { ref } = await put(`${INBOX}/scan.pdf`, 'x')
      const d = await s.features.mkdir!(folder(`${DOCS}/d`))
      expect(await s.features.move!.run(ref, file(`${d.path}/invoice.pdf`))).toMatchObject({ path: `${d.path}/invoice.pdf`, fileId: ref.fileId })
      expect(await listAll(s, folder(INBOX))).toEqual([])
      await s.features.move!.run(file(`${d.path}/invoice.pdf`), file(`${DOCS}/invoice.pdf`))
      expect(inDocuments('invoice.pdf')?.nodeId).toBe(ref.fileId)
    })

    it('restores items from the trash', async () => {
      const node = add('a.txt')
      await s.features.delete!.trash!([file(`${DOCS}/a.txt`)])
      deny(node, 'canRevert')
      await expect(s.features.move!.run(file(`${TRASH}/a.txt`), file(`${DOCS}/a.txt`))).rejects.toMatchObject({ code: 'access-denied' })
      node.policy.canRevert = true
      await s.features.move!.run(file(`${TRASH}/a.txt`), file(`${DOCS}/a.txt`))
      expect(node.deletedFrom).toBeUndefined()
      expect(await text(s.features.read(file(`${DOCS}/a.txt`)))).toBe('a.txt')
    })

    it('puts replaced files into the trash and back when the change fails', async () => {
      const [a, b] = [add('a.txt'), add('b.txt')]
      await expect(s.features.move!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`))).rejects.toMatchObject({ code: 'conflict', path: `${DOCS}/b.txt` })
      server.before = call => call.id === 'updateNode' ? 403 : undefined
      await expect(s.features.move!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
      expect(server.children(box.roots.files.nodeId)).toEqual([a, b])
      server.before = undefined
      await s.features.move!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`), { overwrite: true })
      expect(server.children(box.roots.files.nodeId)).toEqual([a])
      expect(server.children(box.roots.trash.nodeId)).toEqual([b])
    })

    it('brings a replaced file back when nobody knows whether it went to the trash', async () => {
      const [a, b] = [add('a.txt'), add('b.txt')]
      server.drop = call => call.id === 'deletePurgeNode'
      await expect(s.features.move!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`), { overwrite: true })).rejects.toMatchObject({ code: 'connection-lost' })
      expect(server.children(box.roots.files.nodeId)).toEqual([a, b])
    })

    it('checks the rights first', async () => {
      const other = server.addBox(section, 'Other')
      const node = add('a.txt')
      deny(node, 'canRename', 'canMoveOutOfBox')
      await expect(s.features.move!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`))).rejects.toMatchObject({ code: 'access-denied' })
      await expect(s.features.move!.run(file(`${DOCS}/a.txt`), file('/Section/Other/Documents/a.txt'))).rejects.toMatchObject({ code: 'access-denied' })
      expect(server.requests('moveNode', 'updateNode')).toHaveLength(0)
      node.policy.canMoveOutOfBox = true
      await s.features.move!.run(file(`${DOCS}/a.txt`), file('/Section/Other/Documents/a.txt'))
      expect(server.children(other.roots.files.nodeId)).toEqual([node])
    })

    it('knows what the service cannot do', async () => {
      const { move, copy } = s.features
      expect(move!.supported(folder(`${DOCS}/d`), folder('/Section/Other/Documents/d'))).toBe(true)
      expect(move!.supported(folder(`${DOCS}/d`), folder('/Else/Box/Documents/d'))).toBe(false)
      expect(move!.supported(file(`${DOCS}/a`), file('/Else/Box/Documents/a'))).toBe(true)
      expect(copy!.supported(folder(`${DOCS}/d`), folder(`${DOCS}/e`))).toBe(false)
      expect(copy!.recursive).toBe(false)
    })

    it('copies into the same folder under a new name only', async () => {
      add('a.txt', 'abc')
      await expect(s.features.copy!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/a.txt`), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
      expect((await s.features.copy!.run(file(`${DOCS}/a.txt`), file(`${DOCS}/b.txt`))).path).toBe(`${DOCS}/b.txt`)
      expect(server.children(box.roots.files.nodeId).map(n => n.name)).toEqual(['a.txt', 'b.txt'])
    })
  })

  describe('when others change folders', () => {
    let d: Node
    const toTrash = (node: Node) => { Object.assign(node, { deletedFrom: node.parent, parent: box.roots.trash.nodeId }) }
    beforeEach(async () => {
      d = server.nodes.get((await s.features.mkdir!(folder(`${DOCS}/d`))).fileId!)!
      await put(`${DOCS}/d/a.txt`, 'old')
      await s.features.mkdir!(folder(`${DOCS}/d/sub`))
      await put(`${DOCS}/d/sub/b.txt`, 'old')
    })
    it('stores nothing in a folder that has another name now', async () => {
      d.name = 'renamed'
      await expect(put(`${DOCS}/d/a.txt`, 'x')).rejects.toMatchObject({ code: 'not-found' })
      await expect(put(`${DOCS}/d/sub/b.txt`, 'x')).rejects.toMatchObject({ code: 'not-found' })
      await expect(s.features.mkdir!(folder(`${DOCS}/d/new`))).rejects.toMatchObject({ code: 'not-found' })
      await expect(listAll(s, folder(`${DOCS}/d`))).rejects.toMatchObject({ code: 'not-found' })
      const next = server.add(box.roots.files.nodeId, 'd', true)
      await put(`${DOCS}/d/a.txt`, 'new')
      expect(server.children(next.nodeId).map(n => n.data.toString())).toEqual(['new'])
      expect(server.children(d.nodeId).map(n => n.name)).toEqual(['a.txt', 'sub'])
      expect(server.named(d.nodeId, 'a.txt')[0]!.data.toString()).toBe('old')
    })
    it('stores nothing in a folder that is in the trash', async () => {
      toTrash(d)
      for (const path of [`${DOCS}/d/new.txt`, `${DOCS}/d/a.txt`, `${DOCS}/d/sub/new.txt`]) await expect(put(path, 'x')).rejects.toMatchObject({ code: 'not-found' })
      expect([...server.nodes.values()].filter(n => n.data.toString() === 'x')).toEqual([])
    })
    it('does not touch a file that was moved elsewhere', async () => {
      const item = await s.features.stat(file(`${DOCS}/d/a.txt`))
      const node = server.nodes.get(item.fileId!)!
      node.parent = server.add(box.roots.files.nodeId, 'other', true).nodeId
      for (const ref of [item, file(item.path)]) await expect(s.features.delete!.run([ref])).rejects.toMatchObject({ code: 'not-found' })
      await s.features.write!(item, bufferStream('new'), { size: 3, exists: true })
      expect(node.data.toString()).toBe('old')
      expect(server.named(d.nodeId, 'a.txt').map(n => n.data.toString())).toEqual(['new'])
    })
    it('finds a folder that is newer than the known listing', async () => {
      await listAll(s, folder(DOCS))
      const next = server.add(box.roots.files.nodeId, 'new', true)
      await put(`${DOCS}/new/a.txt`, 'a')
      expect(server.children(next.nodeId)).toHaveLength(1)
    })
  })

  it('uses listings when the details of a file are not accessible', async () => {
    const node = add('a.txt')
    deny(node, 'canReadNodeInfo')
    expect(await s.features.stat(file(`${DOCS}/a.txt`))).toMatchObject({ fileId: node.nodeId })
    await s.features.delete!.trash!([file(`${DOCS}/a.txt`)])
    await expect(s.features.stat(file(`${DOCS}/a.txt`))).rejects.toMatchObject({ code: 'not-found' })
  })

  it('notices changes made by others', async () => {
    const node = add('a.txt')
    const item = await s.features.stat(file(`${DOCS}/a.txt`))
    node.name = 'b.txt'
    await expect(s.features.stat(file(`${DOCS}/a.txt`))).rejects.toMatchObject({ code: 'not-found' })
    await expect(s.features.stat(item)).rejects.toMatchObject({ code: 'not-found' })
    expect((await s.features.stat(file(`${DOCS}/b.txt`))).fileId).toBe(node.nodeId)
  })

  it('creates links for downloads and uploads', async () => {
    add('a.txt', 'abc')
    await s.features.mkdir!(folder(`${DOCS}/d`))
    const { download, upload, maxDays } = s.features.share!
    // Download links always last 30 minutes.
    expect(maxDays).toEqual({ download: 0 })
    const link = await download!.create(file(`${DOCS}/a.txt`))
    expect(link.kind).toBe('signed')
    expect(link.expires! - Date.now()).toBeGreaterThan(29 * 60_000)
    expect(await (await fetch(link.url)).text()).toBe('abc')
    const expires = Date.UTC(2040, 0, 1)
    expect(await upload!.create(folder(`${DOCS}/d`), { expires })).toMatchObject({ kind: 'share', url: `https://drop.deepbox.test/${inDocuments('d')!.nodeId}`, expires })
    expect(await upload!.create(folder(INBOX))).toMatchObject({ url: `https://drop.deepbox.test/${box.roots.queue.nodeId}` })
    expect([DOCS, TRASH, '/Section/Box'].map(p => upload!.supported(folder(p)))).toEqual([false, false, false])
  })

  it('links to the web application', async () => {
    expect(await s.features.urls!(await s.features.stat(folder(DOCS)))).toEqual([])
    const connector = createConnector({ trust: { verify: async () => true }, timeout: 5000 })
    const production = { ...descriptor, secure: true }
    const ctx = createTestContext({ connector: { ...connector, connect: ({ signal }) => connector.connect({ host: '127.0.0.1', port: server.port, ...(signal && { signal }) }) } })
    const session = protocol.createSession(testHost(production, { hostname: 'api.deepbox.swiss' }), production, ctx)
    await session.connect()
    const node = add('a.txt')
    const d = server.add(box.roots.files.nodeId, 'd', true)
    const web = async (path: string) => (await session.features.urls!(await session.features.stat(file(path)))).map(u => u.url)
    const base = `https://app.deepbox.swiss/types/${section}/boxes/${box.id}`
    expect(await web(`${DOCS}/a.txt`)).toEqual([`https://app.deepbox.swiss/node/${node.nodeId}/preview`])
    expect(await web(`${DOCS}/d`)).toEqual([`${base}/files/${d.nodeId}`])
    expect(await web(INBOX)).toEqual([`${base}/inbox`])
    expect(await web('/Section/Box')).toEqual([base])
    expect(await web('/Section')).toEqual([])
    // The test server names an address without encryption.
    await expect(session.features.read(file(`${DOCS}/a.txt`))).rejects.toMatchObject({ code: 'interoperability' })
    await session.close()
  })

  it('renews the access token', async () => {
    await s.close();
    ({ session: s } = await open(server, { oauth: { refresh: async () => ({ accessToken: 'second' }) } }))
    server.tokens = new Set(['second'])
    expect(await listAll(s, folder('/'))).toHaveLength(1)
  })

  it('reports the reason of the server', async () => {
    server.before = () => 409
    await expect(listAll(s, folder(DOCS))).rejects.toMatchObject({ code: 'conflict', message: 'Status 409', status: 409, path: DOCS })
    server.before = () => 422
    await expect(listAll(s, folder(DOCS))).rejects.toMatchObject({ code: 'access-denied' })
    server.before = () => 429
    await expect(listAll(s, folder(DOCS))).rejects.toMatchObject({ code: 'retriable' })
  })
})
