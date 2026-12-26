import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import type { PathRef, Session } from '../../../src/core/contracts/index.ts'
import { connect } from './azurite.ts'

/** Requests that change something must never address anything else than what was selected. The server only records them. */
let server: http.Server, session: Session, changes: string[], listing = ''
beforeAll(async () => {
  server = http.createServer((q, r) => {
    q.resume()
    if (q.method === 'GET') { r.writeHead(200, { 'content-type': 'application/xml' }).end(q.url!.includes('comp=list') ? listing : '<x/>'); return }
    if (q.method === 'HEAD') { r.writeHead(404, { 'x-ms-error-code': 'BlobNotFound' }).end(); return }
    changes.push(`${q.method} ${q.url}`)
    r.writeHead(202).end()
  }).listen(0, '127.0.0.1')
  await new Promise(r => server.once('listening', r))
  session = (await connect({ port: (server.address() as AddressInfo).port, https: false, stop: async () => undefined })).session
})
afterAll(async () => { await session.close(); server.close() })
beforeEach(() => { changes = [] })

it('leaves a new container alone when its deleted predecessor is selected', async () => {
  const deleted: PathRef = { path: '/data', type: 'volume', versionId: '01D60F8BB59A4652' }
  await expect(session.features.delete!.run([deleted])).rejects.toMatchObject({ code: 'unsupported' })
  expect(changes).toEqual([])
})
it('does not let names of files lead out of the folder that is deleted', async () => {
  const names = ['d/ok', 'd/../../other/precious', 'd/%2e%2e/x', 'd/./y']
  listing = `<EnumerationResults><Blobs>${names.map(n => `<Blob><Name>${n}</Name><Properties><Content-Length>1</Content-Length><Content-Type>a/b</Content-Type></Properties></Blob>`).join('')}</Blobs><NextMarker/></EnumerationResults>`
  await expect(session.features.delete!.run([{ path: '/data/d', type: 'directory' }])).rejects.toMatchObject({ code: 'invalid-filename' })
  // Percent signs of a name are escaped, so `%2e%2e` is an ordinary name.
  for (const change of changes) expect(change).toMatch(/^(POST \/devstoreaccount1\/data\?restype=container&comp=batch|DELETE \/devstoreaccount1\/data\/d\/(ok|%252e%252e\/x))$/)
})
it('does not take a part of a container name for something else', async () => {
  for (const name of ['data#old', 'data?x', 'data%20', '..', 'a b']) {
    await session.features.delete!.run([{ path: `/${name}`, type: 'volume' }]).catch(() => undefined)
    await session.features.delete!.run([{ path: `/${name}/f`, type: 'file' }]).catch(() => undefined)
  }
  for (const change of changes) expect(change).not.toMatch(/^DELETE \/devstoreaccount1(\/data)?(\/f)?(\?|$)/)
})
