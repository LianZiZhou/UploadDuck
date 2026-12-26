import { expect, it } from 'vitest'
import { BlackPearl } from './blackpearl.ts'
import { connect, put } from './setup.ts'

it('sends the content type of a file with its data', async () => {
  const server = await new BlackPearl().start()
  try {
    server.bucket('b')
    const { session } = await connect(server)
    await put(session, '/b/page.html', '<p>', { contentType: 'text/html' })
    expect(server.log.filter(r => r.method === 'PUT' && r.path === '/b/page.html').map(r => r.headers['content-type'])).toEqual(['text/html'])
    await session.close()
  } finally { await server.stop() }
})
