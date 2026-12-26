import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bufferStream } from '../../src/core/util/streams.ts'
import { file, listAll } from '../support/conformance.ts'
import { smbInterop } from '../protocols/smb/interop.ts'
import { installed } from './install.ts'
import { interop } from './scenarios.ts'
import { startSmb } from './smb.ts'
import { open, using } from './target.ts'
import type { Target } from './target.ts'

describe.skipIf(!installed('smblibrary'))('SMBLibrary', () => {
  interop('SMBLibrary SMB 3.0', () => startSmb(3))
  interop('SMBLibrary SMB 2.1', () => startSmb(2))

  for (const version of [2, 3] as const) {
    describe(`SMB ${version}`, () => {
      let target: Target
      beforeAll(async () => { target = await startSmb(version) }, 60_000)
      afterAll(async () => { await target?.close() })
      smbInterop(async () => (await open(target)).session, '/share')
    })
  }

  describe('specifics', () => {
    let target: Target
    beforeAll(async () => { target = await startSmb(3) }, 60_000)
    afterAll(async () => { await target?.close() })

    it('lists the shares', async () => {
      await using(target, async session => {
        expect((await listAll(session, { path: '/', type: 'directory' })).map(i => i.name).sort()).toEqual(['readonly', 'share'])
      })
    })
    it('reports a share that cannot be written', async () => {
      await using(target, async session => {
        await expect(session.features.write!(file('/readonly/x.txt'), bufferStream('x'), { size: 1 })).rejects.toMatchObject({ code: 'access-denied' })
      })
    })
    it('signs the connection of a server without encryption', async () => {
      // The server only offers large messages; encryption is tested with Samba.
      await using(target, async session => { expect(session.encrypted).toBe(false) })
    })
  })
})
