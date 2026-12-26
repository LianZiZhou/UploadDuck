import { expect, it } from 'vitest'
import { file, folder } from '../../support/conformance.ts'
import { startCloud } from './server.ts'
import { connected, get, put } from './support.ts'
import { hasPython } from './wsgidav.ts'

it.runIf(hasPython)('Nextcloud copies folders with their contents', async () => {
  const cloud = await startCloud({ kind: 'nextcloud' })
  try {
    const s = await connected(cloud)
    await s.features.mkdir!(folder('/tree')); await s.features.mkdir!(folder('/tree/sub')); await put(s, '/tree/sub/x.txt', 'x')
    cloud.take()
    await s.features.copy!.run(folder('/tree'), folder('/tree copy'))
    expect(cloud.log.filter(r => r.method === 'COPY')).toHaveLength(1)
    expect(await get(s, file('/tree copy/sub/x.txt'))).toBe('x')
    expect(await get(s, file('/tree/sub/x.txt'))).toBe('x')
    await s.close()
  } finally { await cloud.close() }
})
