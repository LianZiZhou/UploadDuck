import { afterAll, beforeAll, describe } from 'vitest'
import { startSmb } from '../../interop/smb.ts'
import { open } from '../../interop/target.ts'
import type { Target } from '../../interop/target.ts'
import { smbInterop } from './interop.ts'
for (const v of [2, 3] as const) describe('SMBLibrary ' + v, () => {
  let t: Target
  beforeAll(async () => { t = await startSmb(v) }, 60000)
  afterAll(async () => { await t.close() })
  smbInterop(async () => (await open(t)).session, '/share')
})
