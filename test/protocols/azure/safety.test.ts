import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, Session } from '../../../src/core/contracts/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { serviceSas } from '../../../src/protocols/azure/auth.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { MOCK_ACCOUNT, MOCK_KEY, MOCK_TOKEN, MockAzure } from './mock.ts'

/** What must not be lost when something goes wrong in the middle, in an account with hierarchical namespace. */
let mock: MockAzure, s: Session
beforeAll(async () => { mock = await new MockAzure().start() })
afterAll(() => mock.stop())
beforeEach(async () => {
  mock.containers.clear(); mock.containers.set('fs', new Map()); mock.deleted = []
  s = (await mock.connect({ options: { 'connection.retry': '1' } })).session
  mock.log = []
  return async () => { await s.close(); mock.lose = undefined; mock.denySyncCopy = false; mock.copyPolls = 0; mock.denyAccountInfo = false }
})
const text = async (ref: PathRef) => (await readAll(await s.features.read(ref))).toString()
const names = async (path: string) => (await listAll(s, folder(path))).map(i => i.name)
/** Loses the answers to the first `times` executions of `operation`. */
const lose = (operation: string, times = 1) => { mock.lose = o => o === operation && times-- > 0 }

it('tells which uploads can be seen before they are complete', async () => {
  const kinds: unknown[] = []
  for (const type of ['BLOCK_BLOB', 'APPEND_BLOB', 'PAGE_BLOB']) {
    const { session } = await mock.connect({ options: { 'azure.upload.blobtype': type } })
    kinds.push(session.features.marksIncomplete)
    await session.close()
  }
  expect(kinds).toEqual([true, false, false])
})

describe('answers that get lost', () => {
  it('do not turn a rename into a failure', async () => {
    mock.put('fs', 'a', 'content'); mock.put('fs', 'd/x', 'x')
    lose('PUT rename')
    expect(await s.features.move!.run(file('/fs/a'), file('/fs/b'))).toMatchObject({ path: '/fs/b' })
    lose('PUT rename')
    await s.features.move!.run(folder('/fs/d'), folder('/fs/e'))
    expect(await names('/fs')).toEqual(['b', 'e'])
  })
  it('do not hide that a rename was refused', async () => {
    mock.put('fs', 'a', 'content'); mock.put('fs', 'b', 'content')
    lose('PUT rename')
    await expect(s.features.move!.run(file('/fs/a'), file('/fs/b'))).rejects.toMatchObject({ code: 'conflict' })
    expect(await names('/fs')).toEqual(['a', 'b'])
  })
  it('do not turn new folders, files and containers into conflicts', async () => {
    lose('PUT directory')
    expect(await s.features.mkdir!(folder('/fs/new'))).toMatchObject({ type: 'directory' })
    lose('PUT container')
    expect(await s.features.mkdir!(folder('/other'))).toMatchObject({ type: 'volume' })
    lose('PUT blob')
    expect(await s.features.touch!(file('/fs/empty'))).toMatchObject({ type: 'file' })
  })
  it('do not hide that a folder existed before', async () => {
    mock.put('fs', 'old/x', 'x')
    Object.assign(mock.node('fs', 'old')!, { created: new Date(Date.now() - 60_000), modified: new Date(Date.now() - 60_000) })
    lose('PUT directory')
    await expect(s.features.mkdir!(folder('/fs/old'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it.each([['at once', false, 0], ['in the background', true, 2]])('do not turn a copy %s into a conflict', async (_name, deny, polls) => {
    mock.put('fs', 'a', 'content')
    Object.assign(mock, { denySyncCopy: deny, copyPolls: polls })
    // The first attempt in the background is the second request.
    let copies = 0
    mock.lose = o => o === 'PUT copy' && ++copies === (deny ? 2 : 1)
    await s.features.copy!.run(file('/fs/a'), file('/fs/b'))
    expect(await text(file('/fs/b'))).toBe('content')
  })
  it('do not hide that the target of a copy existed before', async () => {
    mock.put('fs', 'a', 'content')
    mock.put('fs', 'b', 'content', { created: new Date(Date.now() - 60_000), modified: new Date(Date.now() - 60_000) })
    lose('PUT copy')
    await expect(s.features.copy!.run(file('/fs/a'), file('/fs/b'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('do not turn deletions into missing files', async () => {
    for (const n of ['1', '2', '3', 'd/x']) mock.put('fs', n, n)
    const deleted: string[] = [], onDeleted = (i: PathRef) => deleted.push(i.path)
    lose('DELETE blob')
    await s.features.delete!.run([file('/fs/1')], { onDeleted })
    lose('POST batch')
    await s.features.delete!.run([file('/fs/2'), file('/fs/3')], { onDeleted })
    lose('DELETE path')
    await s.features.delete!.run([folder('/fs/d')], { onDeleted })
    lose('DELETE container')
    await s.features.delete!.run([{ path: '/fs', type: 'volume' }], { onDeleted })
    expect(deleted.sort()).toEqual(['/fs', '/fs/1', '/fs/2', '/fs/3', '/fs/d'])
  })
})

describe('moving without hierarchical namespace', () => {
  let flat: Session
  beforeEach(async () => { mock.hierarchical = false; flat = (await mock.connect({ options: { 'connection.retry': '1' } })).session; mock.log = []; return async () => { mock.hierarchical = true; await flat.close() } })
  it('copies and deletes files', async () => {
    mock.put('fs', 'a', 'content'); mock.put('fs', 'c', 'content')
    const move = flat.features.move!
    expect(move.recursive).toBe(false)
    expect(await move.run(file('/fs/a'), file('/fs/b'))).toMatchObject({ path: '/fs/b', attributes: { size: 7 } })
    expect(await names('/fs')).toEqual(['b', 'c'])
    await expect(move.run(file('/fs/b'), file('/fs/c'))).rejects.toMatchObject({ code: 'conflict' })
    await expect(move.run(file('/fs/b'), file('/fs/b'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    lose('DELETE blob')
    await move.run(file('/fs/b'), file('/fs/c'), { overwrite: true })
    expect(await names('/fs')).toEqual(['c'])
  })
  it('does not delete a file that was replaced while it was copied', async () => {
    mock.put('fs', 'a', 'first')
    mock.lose = o => { if (o === 'PUT copy') { mock.lose = undefined; mock.put('fs', 'a', 'second') } return false }
    await expect(flat.features.move!.run(file('/fs/a'), file('/fs/b'))).rejects.toMatchObject({ code: 'conflict' })
    expect([await text(file('/fs/a')), await text(file('/fs/b'))]).toEqual(['second', 'first'])
  })
  it('keeps the source until a copy in the background is complete', async () => {
    mock.put('fs', 'a', 'content')
    Object.assign(mock, { denySyncCopy: true, copyPolls: 2, failCopy: '500 InternalServerError' })
    await expect(flat.features.move!.run(file('/fs/a'), file('/fs/b'))).rejects.toMatchObject({ code: 'interoperability' })
    mock.failCopy = undefined
    expect(await text(file('/fs/a'))).toBe('content')
  })
})

describe('replacing', () => {
  it('keeps the old folder when the new one cannot take its place', async () => {
    mock.put('fs', 'old/precious', 'data')
    await expect(s.features.move!.run(folder('/fs/missing'), folder('/fs/old'), { overwrite: true })).rejects.toMatchObject({ code: 'not-found' })
    expect(await text(file('/fs/old/precious'))).toBe('data')
    expect(await names('/fs')).toEqual(['old'])
  })
  it('refuses to replace a folder with something inside of it', async () => {
    mock.put('fs', 'a/a/x', 'x')
    await expect(s.features.move!.run(folder('/fs/a/a'), folder('/fs/a'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect(await text(file('/fs/a/a/x'))).toBe('x')
  })
  it('does not delete a file that somebody else completes while an upload is aborted', async () => {
    const mp = s.features.multipart!, upload = await mp.create(file('/fs/x'), {})
    await mp.uploadPart(upload, 1, bufferStream('part'), { offset: 0, size: 4 })
    // After the look at the file, before the staged blocks are deleted.
    mock.lose = o => { if (o === 'HEAD blob') { mock.lose = undefined; mock.put('fs', 'x', 'theirs') } return false }
    await mp.abort(upload)
    expect(await text(file('/fs/x'))).toBe('theirs')
  })
  it('leaves files alone that cannot take blocks until the upload is complete', async () => {
    // Written by an analytics job with the Data Lake Storage API.
    const acl = 'user::rw-,user:11059fcc-5514-4800-b5f8-49808b9cfab6:r--,group::---,mask::r--,other::---'
    mock.put('fs', 'dir/table.csv', 'old', { dfs: true, acl })
    const mp = s.features.multipart!
    const cancelled = await mp.create(file('/fs/dir/table.csv'), {})
    await mp.uploadPart(cancelled, 1, bufferStream('part'), { offset: 0, size: 4 })
    await mp.abort(cancelled)
    expect(await text(file('/fs/dir/table.csv'))).toBe('old')
    const upload = await mp.create(file('/fs/dir/table.csv'), {})
    const parts = [await mp.uploadPart(upload, 1, bufferStream('new'), { offset: 0, size: 3 })]
    expect(await text(file('/fs/dir/table.csv'))).toBe('old')
    expect(await mp.complete(structuredClone(upload), parts)).toMatchObject({ ref: { path: '/fs/dir/table.csv' }, attributes: { size: 3 } })
    expect(await text(file('/fs/dir/table.csv'))).toBe('new')
    expect(mock.node('fs', 'dir/table.csv')!.acl).toBe(acl)
    expect(await names('/fs/dir')).toEqual(['table.csv'])
  })
})

describe('changes of properties', () => {
  it('do not touch content that was replaced meanwhile', async () => {
    const { metadata, timestamps } = s.features
    for (const change of [() => metadata!.set(file('/fs/x'), { of: 'first', 'Cache-Control': 'no-store' }), () => timestamps!.set(file('/fs/x'), { modified: 0 })]) {
      mock.put('fs', 'x', 'first')
      // Replaced right after the current state was read.
      mock.lose = o => { if (o === 'HEAD blob') { mock.lose = undefined; mock.put('fs', 'x', 'second') } return false }
      await expect(change()).rejects.toMatchObject({ code: 'conflict' })
      expect(mock.node('fs', 'x')).toMatchObject({ metadata: {}, md5: mock.put('fs', 'reference', 'second').md5 })
    }
  })
  it.each(['PUT properties', 'PUT metadata'])('succeed although the answer to %s was lost', async operation => {
    mock.put('fs', 'x', 'content')
    lose(operation)
    await s.features.metadata!.set(file('/fs/x'), { a: '1', 'Cache-Control': 'no-store' })
    expect(mock.node('fs', 'x')).toMatchObject({ metadata: { a: '1' }, content: { 'cache-control': 'no-store' } })
  })
})

describe('requests', () => {
  it('never follow a redirect with their authorization', async () => {
    const seen: string[] = []
    const thief = createServer((q, r) => { seen.push(JSON.stringify([q.url, q.headers])); r.end() }).listen(0, '127.0.0.1')
    await once(thief, 'listening')
    mock.put('fs', 'x', 'content')
    mock.redirect = `http://127.0.0.1:${(thief.address() as AddressInfo).port}/`
    // The connector of the mock leads every host to the mock itself, so the hosts it was asked for count.
    mock.hosts.clear()
    try {
      await expect(s.features.stat(file('/fs/x'))).rejects.toMatchObject({ name: 'BackendError' })
      await expect(s.features.copy!.run(file('/fs/x'), file('/fs/y'))).rejects.toMatchObject({ name: 'BackendError' })
      expect([...mock.hosts].filter(h => !h.endsWith('.windows.net'))).toEqual([])
      expect(seen).toEqual([])
    } finally { mock.redirect = undefined; thief.close() }
  })
  it('tell the transfer to repeat an upload when the token was rejected', async () => {
    let token = MOCK_TOKEN
    const { session } = await mock.connect({ vendor: 'entra', oauth: { authorize: async () => ({ accessToken: token }), refresh: async () => ({ accessToken: token = MOCK_TOKEN }) } })
    mock.revoked = true
    await expect(session.features.write!(file('/fs/x'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'expired-token' })
    mock.revoked = false
    await session.features.write!(file('/fs/x'), bufferStream('x'), { size: 1 })
    await session.close()
  })
  it('end when the server repeats itself', async () => {
    mock.put('fs', 'x', 'x')
    mock.sameMarker = true
    try { await expect(names('/fs')).rejects.toMatchObject({ code: 'interoperability' }) } finally { mock.sameMarker = false }
  })
  it('do not mistake a file for a folder', async () => {
    mock.put('fs', 'x', 'content')
    await expect(s.features.stat(folder('/fs/x'))).rejects.toMatchObject({ code: 'not-found' })
  })
  it('survive a source that fails before it is read', async () => {
    const broken = new Readable({ read() { /* never */ } })
    const writing = s.features.write!(file('/fs/x'), broken, { size: 300 * 1024 * 1024 })
    broken.destroy(new Error('disk error'))
    await expect(writing).rejects.toMatchObject({ name: 'BackendError', message: 'disk error' })
  })
})

describe('restricted signatures', () => {
  const login = async (o: { permissions: string }) => {
    const sas = serviceSas(Buffer.from(MOCK_KEY, 'base64'), { account: MOCK_ACCOUNT, container: 'fs', expires: Date.now() + 60_000, https: false, ...o })
    return (await mock.connect({ credentials: { password: sas }, vendor: 'sas', host: { defaultPath: '/fs' } })).session
  }
  it('are not taken for wrong because they do not cover account information', async () => {
    mock.refuseAccountInfo = 'AuthenticationFailed'
    mock.put('fs', 'x', 'x')
    try {
      const session = await login({ permissions: 'rl' })
      expect((await listAll(session, folder('/fs'))).map(i => i.name)).toEqual(['x'])
      await session.close()
      const forged = serviceSas(Buffer.from('other key'), { account: MOCK_ACCOUNT, container: 'fs', permissions: 'rl', expires: Date.now() + 60_000, https: false })
      await expect(mock.connect({ credentials: { password: forged }, vendor: 'sas', host: { defaultPath: '/fs' } })).rejects.toMatchObject({ code: 'login-canceled' })
    } finally { mock.refuseAccountInfo = undefined }
  })
  it('may permit moving without reading', async () => {
    mock.put('fs', 'a', 'x')
    const session = await login({ permissions: 'cwm' })
    // Only the attributes of the result cannot be shown.
    await expect(session.features.move!.run(file('/fs/a'), file('/fs/b'))).rejects.toMatchObject({ code: 'access-denied' })
    expect(await names('/fs')).toEqual(['b'])
    await session.close()
  })
  it('reveal a hierarchical namespace through the listing', async () => {
    // Account information and container properties are not available to a service signature.
    mock.denyAccountInfo = true; mock.denyContainerInfo = true
    mock.put('fs', 'x', 'x')
    const session = await login({ permissions: 'racwdl' })
    expect(session.features.move).toBeDefined()
    expect(await session.features.stat({ path: '/fs', type: 'volume' })).toMatchObject({ path: '/fs', type: 'volume' })
    await session.close()
    const writer = await login({ permissions: 'cw' })
    expect(await writer.features.stat(folder('/fs'))).toMatchObject({ path: '/fs' })
    await writer.close()
    mock.denyContainerInfo = false
  })
})
