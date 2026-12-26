/** Operates the share dialog in Electron with the mock bridge. */
import { beforeAll, describe, expect, it } from 'vitest'
import { buildHarness, onPage } from './page.ts'

beforeAll(buildHarness)

describe.concurrent('share dialog', () => {
  it('creates a protected link for a chosen recipient and copies it', async () => {
    const result = await onPage('share', 'share-link', async () => {
      ui.handlers['files.shareRecipients'] = async () => [{ id: 'u1', label: 'alice@example.net' }, { id: 'u2', label: 'bob@example.net' }]
      ui.handlers['files.share'] = async (_b, _i, o: { expires: number }) => ({ kind: 'share', url: 'https://example.net/s/1', label: 'Share link', expires: o.expires })
      await ui.wait(300)
      const combo = document.querySelector<HTMLElement>('[role=combobox]')!
      combo.focus()
      await ui.key('End', combo)
      await ui.check('Password:')
      const incomplete = ui.enabled('Create Link')
      const password = document.querySelector<HTMLInputElement>('input[type=password]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(password, 's3cret')
      password.dispatchEvent(new Event('input', { bubbles: true }))
      await ui.check('Expires after:')
      await ui.press('Create Link')
      await ui.wait(100)
      const text = ui.text(), secretLeft = [...document.querySelectorAll('input')].some(i => i.value === 's3cret')
      await ui.press('Copy and Close')
      return { incomplete, text, secretLeft, options: ui.called('files.share')[0]![2] as { expires: number }, now: Date.now(), copied: ui.called('clipboard.writeText'), closed: ui.called('closed').length }
    })
    expect(result).toMatchObject({ incomplete: false, secretLeft: false, options: { direction: 'download', password: 's3cret', recipient: 'u2' }, copied: [['https://example.net/s/1']], closed: 1 })
    expect(Math.round((result.options.expires - result.now) / 86_400_000)).toBe(7)
    expect(result.text).toContain('The link expires on')
  })
  it('offers an expiry only as far as the provider supports it', async () => {
    const never = await onPage('share', 'share-never', async () => { await ui.press('Create Link'); await ui.wait(100); return { text: ui.text(), options: ui.called('files.share')[0]![2] } }, { params: { tab: 'days-0' } })
    expect(never.text).not.toContain('Expires after')
    expect(never.options).toEqual({ direction: 'download' })
    const week = (name: string, tab: string) => onPage('share', name, async () => {
      await ui.check('Expires after:')
      const box = document.querySelector<HTMLInputElement>('[role=spinbutton]')!
      const proposed = box.value
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, '3650')
      box.dispatchEvent(new Event('input', { bubbles: true }))
      await ui.leave(box)
      await ui.press('Create Link')
      await ui.wait(100)
      return { proposed, days: Math.round(((ui.called('files.share')[0]![2] as { expires: number }).expires - Date.now()) / 86_400_000) }
    }, { params: { tab } })
    expect(await week('share-week', 'days-7')).toEqual({ proposed: '7', days: 7 })
    expect(await week('share-short', 'days-3')).toEqual({ proposed: '3', days: 3 })
  }, 60_000)
  it('translates the fixed choices of a provider', async () => {
    const text = await onPage('share', 'share-translated', async () => {
      ui.translate({ 'Team members with the link': 'Teammitglieder mit dem Link' })
      ui.handlers['files.shareRecipients'] = async () => [{ id: 'team', label: 'Team members with the link' }]
      await ui.wait(300)
      const combo = document.querySelector<HTMLElement>('[role=combobox]')!
      combo.focus()
      await ui.key('End', combo)
      return combo.textContent
    })
    expect(text).toContain('Teammitglieder mit dem Link')
  })
  it('keeps the settings when the server refuses', async () => {
    const result = await onPage('share', 'share-refused', async () => {
      ui.handlers['files.share'] = async () => { throw Object.assign(new Error('Public links are disabled'), { name: 'BackendError', code: 'access-denied', title: 'Access denied' }) }
      await ui.check('Expires after:')
      await ui.press('Create Link')
      await ui.wait(100)
      const text = ui.text()
      await ui.press('OK')
      return { text, limited: ui.box('Expires after:').checked, again: ui.enabled('Create Link') }
    })
    expect(result.text).toContain('Public links are disabled')
    expect(result).toMatchObject({ limited: true, again: true })
  })
  it('searches recipients where the server cannot list them', async () => {
    const result = await onPage('share', 'share-search', async () => {
      const answers: Record<string, { id: string; label: string }[]> = { ali: [{ id: 'old', label: 'Alina' }], alice: [{ id: 'u1', label: 'Alice' }, { id: 'u2', label: 'Alice B.' }] }
      ui.handlers['files.shareRecipients'] = async (_b, _i, query: string) => { await ui.wait(query === 'ali' ? 700 : 20); return answers[query] ?? [] }
      await ui.wait(100)
      const atStart = ui.called('files.shareRecipients').length
      await ui.type('Share with:', 'al', { commit: false })
      await ui.wait(400)
      const tooShort = ui.called('files.shareRecipients').length
      await ui.type('Share with:', 'ali', { commit: false })
      await ui.wait(350)
      // The slow answer to the first search must not replace the newer one.
      await ui.type('Share with:', 'alic', { commit: false })
      await ui.type('Share with:', 'alice', { commit: false })
      await ui.wait(900)
      const names = () => [...document.querySelectorAll('[role=dialog] [role=row][data-row]')].map(r => r.textContent)
      const found = names()
      const unchosen = ui.enabled('Create Link')
      const row = document.querySelectorAll('[role=dialog] [role=row][data-row]')[1]!
      for (const type of ['mousedown', 'mouseup']) row.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }))
      await ui.wait()
      await ui.press('Create Link')
      await ui.wait(100)
      return { atStart, tooShort, queries: ui.called('files.shareRecipients').map(c => c[2]), found, unchosen, recipient: (ui.called('files.share')[0]![2] as { recipient?: string }).recipient }
    }, { params: { tab: 'search' } })
    expect(result).toEqual({ atStart: 0, tooShort: 0, queries: ['ali', 'alice'], found: ['Alice', 'Alice B.'], unchosen: false, recipient: 'u2' })
  })
})
