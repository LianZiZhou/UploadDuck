import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createVaultService } from '../../../src/core/cryptomator/index.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { protocol } from '../../../src/protocols/local/index.ts'
import { fromNativePath } from '../../../src/protocols/local/paths.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { createTestContext, testHost } from '../../support/context.ts'

mkdirSync('.tmp/parity', { recursive: true })
const root = mkdtempSync(resolve('.tmp/parity/local-vault-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

it('a vault on the local disk is created, filled and opened again', async () => {
  const [descriptor] = protocol.descriptors
  const connect = async () => { const s = protocol.createSession(testHost(descriptor!), descriptor!, createTestContext()); await s.connect(); return s }
  const vault = fromNativePath(join(root, 'vault'))
  const session = await connect(), service = createVaultService()
  await service.create(session, folder(vault), 'correct')
  await service.wrap(session).features.write!(file(`${vault}/secret.txt`), bufferStream('clear text'), { size: 10 })
  await session.close()
  const stored = readdirSync(join(root, 'vault'), { recursive: true, encoding: 'utf8' }).filter(f => statSync(join(root, 'vault', f)).isFile())
  expect(stored).toContain('vault.cryptomator')
  expect(stored.some(f => f.includes('secret') || readFileSync(join(root, 'vault', f)).includes('clear text'))).toBe(false)

  const other = await connect(), again = createVaultService()
  await again.unlock(other, folder(vault), 'correct')
  const { features } = again.wrap(other)
  expect((await listAll(again.wrap(other), folder(vault))).map(i => i.name)).toEqual(['secret.txt'])
  expect((await readAll(await features.read(file(`${vault}/secret.txt`)))).toString()).toBe('clear text')
  await other.close()
})
