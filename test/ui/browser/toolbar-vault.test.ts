import { expect, it } from 'vitest'
import { available, DEFAULT_TOOLBAR, insert, parseToolbar } from '../../../src/ui/windows/browser/toolbar-config.ts'

it('offers buttons to unlock and lock vaults', () => {
  for (const id of ['file.unlockVault', 'file.lockVault']) {
    expect(available(DEFAULT_TOOLBAR)).toContain(id)
    expect(parseToolbar(insert(DEFAULT_TOOLBAR, id).join(','))).toContain(id)
  }
})
