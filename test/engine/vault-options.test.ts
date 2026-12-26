import { afterEach, expect, it } from 'vitest'
import { folder, startEngine } from './support.ts'
import type { Harness } from './support.ts'

let h: Harness
afterEach(() => h.dispose())

it.each(['true', 'false'])('proposes to save vault passwords as chosen in the preferences: %s', async value => {
  h = await startEngine({ prefs: { 'cryptomator.vault.keychain': value } })
  const owner = await h.connect()
  await owner.call('files.mkvault', owner.id, folder('/'), 'v', { passphrase: 'correct' })
  const other = await h.connect()
  other.answer(() => null)
  await other.call('browser.list', other.id, folder('/v'))
  expect(other.prompts).toMatchObject([{ kind: 'text', title: 'Unlock Vault', save: true, saveDefault: value === 'true' }])
})
