import { expect, it } from 'vitest'
import { createPreferences, createAppPaths } from '../../../src/core/preferences/index.ts'
import { createProfileRegistry } from '../../../src/core/profiles/index.ts'
import { protocol } from '../../../src/protocols/s3/index.ts'
import { resolve } from 'node:path'
import { createTestContext, testHost } from '../../support/context.ts'
import { startMock } from '../../protocols/webdav/servers.ts'

it('S3 (HTTP) connects without encryption', async () => {
  const paths = createAppPaths({ support: resolve('.tmp/parity/http-profile') })
  const registry = createProfileRegistry({ paths, preferences: createPreferences(paths, { env: {} }) })
  await registry.load()
  const descriptor = registry.find('s3', 's3-http')!
  expect(descriptor).toMatchObject({ secure: false, defaultPort: 80 })
  const server = await startMock((_, res) => { res.setHeader('content-type', 'application/xml'); res.end('<ListAllMyBucketsResult><Buckets></Buckets></ListAllMyBucketsResult>') })
  try {
    const session = protocol.createSession(testHost(descriptor, { hostname: '127.0.0.1', port: server.port }), descriptor, createTestContext({ credentials: { username: 'id', password: 'key' } }))
    await session.connect()
    expect(server.requests[0]).toMatchObject({ method: 'GET', headers: { authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=id\//) } })
    await session.close()
  } finally { await server.stop() }
})
