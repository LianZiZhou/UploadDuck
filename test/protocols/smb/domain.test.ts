import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream } from '../../../src/core/util/streams.ts'
import { file } from '../../support/conformance.ts'
import { client, credentials, text } from './servers/harness.ts'
import { unavailable } from './servers/python.ts'
import { Smb3Server } from './servers/smb3.ts'
import type { Smb3Config } from './servers/smb3.ts'

describe.skipIf(unavailable)('smb', () => {
  let server: Smb3Server, office: Smb3Server
  beforeAll(async () => {
    server = await Smb3Server.start()
    office = await Smb3Server.start({ guest: false, domain: 'OFFICE' } as Smb3Config)
  })
  afterAll(async () => { await server?.stop(); await office?.stop() })
  const { open } = client(() => server)

  it('logs in to WORKGROUP unless the user or smb.domain.default name another domain', async () => {
    await (await open()).session.close()
    await expect(open({ credentials: { ...credentials, save: false } }, '/data', office.port)).rejects.toMatchObject({ code: expect.stringMatching(/^login-/) as string })
    await (await open({ options: { 'smb.domain.default': 'OFFICE' } }, '/data', office.port)).session.close()
  })
  it('leaves moves and copies between shares to the application', async () => {
    const { session } = await open({}, '')
    const { features: f } = session, from = file('/data/between.txt'), to = file('/secret/between.txt')
    await f.write!(from, bufferStream('x'), { size: 1 })
    await expect(f.move!.run(from, to)).rejects.toMatchObject({ code: 'unsupported' })
    expect(await text(session, from)).toBe('x')
    await f.delete!.run([from])
    await session.close()
  })
})
