import type http from 'node:http'
import { expect, it } from 'vitest'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { multistatus, openSession, startFront } from './servers.ts'

it('sends large files without a question when webdav.expect-continue is off', async () => {
  const expected: (string | undefined)[] = []
  const server = await startFront((req: http.IncomingMessage, res) => {
    if (req.method === 'PUT') { expected.push(req.headers.expect); if (req.headers.expect) res.writeContinue() }
    req.on('end', () => {
      if (req.method === 'PROPFIND') multistatus(res, [{ href: req.url!, folder: req.url === '/' }], { dav: '1', allow: 'PUT, PROPFIND' })
      else res.writeHead(req.method === 'PUT' ? 201 : 200, { dav: '1', allow: 'PUT, PROPFIND', 'content-length': 0 }).end()
    }).resume()
  })
  try {
    for (const value of ['true', 'false']) {
      const { session } = await openSession(server.port, { credentials: { anonymous: true }, options: { 'webdav.expect-continue': value } })
      const data = Buffer.alloc(300_000)
      await session.features.write!(file('/a.bin'), bufferStream(data), { size: data.length })
      await session.close()
    }
    expect(expected).toEqual(['100-continue', undefined])
  } finally { await server.stop() }
})
