/** Operates the info window in Electron with the mock bridge. */
import { beforeAll, describe, expect, it } from 'vitest'
import { buildHarness, onPage } from './page.ts'

beforeAll(buildHarness)
const HOME = '/home/webmaster/public_html'
const file = { path: `${HOME}/index.html`, type: 'file' }
const folder = { path: `${HOME}/images`, type: 'directory' }
const params = (tab: string, ...items: unknown[]) => ({ params: { browserId: 'mock', items: items.length ? items : [file], tab } })

describe.concurrent('info window', () => {
  it('shows and changes general properties', async () => {
    const result = await onPage('info', 'general', async () => {
      await ui.wait(200)
      const text = ui.text()
      const tabs = ui.tabs()
      await ui.type('Modified:', '2026-02-03 04:05:06')
      await ui.type('Owner:', 'root')
      const name = document.querySelector<HTMLInputElement>('[role=tabpanel] input')!
      name.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'start.html')
      name.dispatchEvent(new Event('input', { bubbles: true }))
      await ui.wait()
      name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await ui.wait(200)
      await ui.leave(name)
      return { text, tabs, time: ui.called('info.setTimestamp'), owner: ui.called('info.setOwner'), rename: ui.called('files.rename'), last: ui.called('info.read').at(-1), title: ui.called('window.setTitle').at(-1) }
    }, params('general'))
    for (const text of ['HTML Document', '13.9 KB (14,231 bytes)', 'rw-r--r-- (644)', 'MD5']) expect(result.text).toContain(text)
    // Tabs in several rows are not in document order.
    expect(result.tabs.sort()).toEqual(['General', 'Permissions', 'ACL', 'Metadata', 'Versions', 'SFTP', 'Distribution (CDN)'].sort())
    expect(result.time).toEqual([['mock', [file], new Date(2026, 1, 3, 4, 5, 6).getTime()]])
    expect(result.owner).toEqual([['mock', [file], 'root']])
    expect(result.rename).toEqual([['mock', file, 'start.html']])
    expect(result.last).toEqual(['mock', [{ path: `${HOME}/start.html`, type: 'file' }], 'general'])
    expect(result.title).toEqual(['Info - start.html'])
  }, 60_000)
  it('summarises a selection, calculates sizes and follows the browser', async () => {
    const result = await onPage('info', 'multiple', async () => {
      await ui.wait(200)
      const before = ui.text()
      await ui.press('Calculate')
      const calculated = ui.text()
      ui.emitShell('window.params', { browserId: 'mock', items: [{ path: '/home/webmaster/public_html/robots.txt', type: 'file' }] })
      await ui.wait(150)
      const next = ui.text()
      ui.emit('browser.closed', { browser: 'mock' })
      await ui.wait(100)
      return { before, calculated, next, closed: ui.text() }
    }, params('general', file, folder))
    expect(result.before).toContain('HTML Document, Folder')
    expect(result.before).toContain('(Multiple values)')
    expect(result.calculated).toContain('4.9 MB (5,120,400 bytes), 24 files')
    expect(result.next).toContain('64 bytes')
    expect(result.next).not.toContain('24 files')
    expect(result.closed).toContain('Not connected')
  }, 60_000)
  it('changes owner and group of everything in a folder on request', async () => {
    const result = await onPage('info', 'owner-recursive', async () => {
      await ui.wait(200)
      await ui.press('Apply owner and group recursively')
      await ui.wait(100)
      const folder = ui.called('info.setOwner')
      ui.emitShell('window.params', { browserId: 'mock', items: [{ path: '/home/webmaster/public_html/robots.txt', type: 'file' }] })
      await ui.wait(150)
      return { folder, file: ui.text().includes('recursively') }
    }, params('general', folder))
    expect(result).toEqual({ folder: [['mock', [folder], 'webmaster', 'users', true]], file: false })
  }, 60_000)
  it('stays with a new selection when the answer to a rename arrives late', async () => {
    const result = await onPage('info', 'late-rename', async () => {
      ui.handlers['files.rename'] = async () => { await ui.wait(300); return { path: '/home/webmaster/public_html/start.html', type: 'file', name: 'start.html', attributes: {} } }
      await ui.wait(200)
      const name = document.querySelector<HTMLInputElement>('[role=tabpanel] input')!
      name.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'start.html')
      name.dispatchEvent(new Event('input', { bubbles: true }))
      await ui.wait()
      name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await ui.wait()
      ui.emitShell('window.params', { browserId: 'mock', items: [{ path: '/home/webmaster/public_html/robots.txt', type: 'file' }] })
      await ui.wait(500)
      return ui.called('window.setTitle').at(-1)
    }, params('general'))
    expect(result).toEqual(['Info - robots.txt'])
  }, 60_000)
  it('translates names of regions and addresses that come from the engine', async () => {
    const result = await onPage('info', 'translated', async () => {
      ui.translate({ 'EU (Frankfurt)': 'EU (Francoforte)', 'Signed for {0}': 'Unterschrieben für {0}' })
      const read = (location: string) => async (_b: string, refs: object[]) => ({ items: refs.map(r => ({ ...r, name: 'a', attributes: {} })), location, urls: [{ kind: 'signed', url: 'https://x/', label: 'Signed for 1 day' }] })
      const show = async (location: string, name: string) => { ui.handlers['info.read'] = read(location) as never; ui.emitShell('window.params', { browserId: 'mock', items: [{ path: '/home/' + name, type: 'file' }] }); await ui.wait(200); return ui.text() }
      const known = await show('eu-central-1', 'a')
      const tip = document.querySelector('[role=tabpanel] a')!.getAttribute('data-tip')
      return { known, tip, unknown: await show('mars-1', 'b') }
    }, params('s3'))
    expect(result.known).toContain('EU (Francoforte)')
    expect(result.tip).toBe('Unterschrieben für 1 day\nhttps://x/')
    // An identifier is no text.
    expect(result.unknown).toContain('mars-1')
  }, 60_000)
  it('does not claim several values for one file', async () => {
    const result = await onPage('info', 'storage-none', async () => {
      const options = [{ algorithm: 'none', label: 'None' }, { algorithm: 'AES256', label: 'SSE-S3 (AES-256)' }]
      const answer = (classes: object) => async (_b: string, refs: object[]) => ({ items: refs.map(r => ({ ...r, name: 'a', attributes: {} })), storageClass: { options: [{ id: 'STANDARD', label: 'STANDARD' }], ...classes }, encryption: { options } })
      const show = async (...names: string[]) => { ui.emitShell('window.params', { browserId: 'mock', items: names.map(n => ({ path: '/home/' + n, type: 'file' })) }); await ui.wait(200); return [ui.value('Storage Class:'), ui.value('Encryption:')] }
      ui.handlers['info.read'] = answer({}) as never
      return { one: await show('a'), two: await show('a', 'b') }
    }, params('s3'))
    expect(result).toEqual({ one: ['Unknown', 'None'], two: ['(Multiple values)', '(Multiple values)'] })
  }, 60_000)
  it('asks before all files of a folder are rewritten', async () => {
    const result = await onPage('info', 'storage-folder', async () => {
      await ui.wait(200)
      const box = (label: string) => [...document.querySelectorAll<HTMLElement>('.k-field')].find(f => f.textContent!.startsWith(label))!.querySelector<HTMLElement>('[role=combobox]')!
      const choose = async (label: string) => { box(label).focus(); await ui.key('End', box(label)); await ui.wait(100) }
      const fallback = () => document.querySelector('[role=dialog] button[data-default]')?.textContent
      await choose('Storage Class:')
      const question = [ui.text().includes('all files in the selected folders'), fallback()]
      await ui.press('Cancel')
      const refused = [ui.called('info.setStorageClass').length, box('Storage Class:').textContent]
      await choose('Encryption:')
      await ui.press('Change All Files')
      await ui.wait(100)
      return { question, refused, encryption: ui.called('info.setEncryption') }
    }, params('s3', folder))
    expect(result.question).toEqual([true, 'Cancel'])
    expect(result.refused).toEqual([0, 'STANDARD'])
    expect(result.encryption).toEqual([['mock', [folder], { algorithm: 'aws:kms' }]])
  }, 60_000)
  it('offers all signed addresses and starts with the documented validity', async () => {
    const result = await onPage('info', 'signed', async () => {
      const original = window.duck.engine.call
      const day = 86_400_000
      ui.handlers['info.read'] = async (_b, refs) => ({ items: refs.map((r: { path: string; type: string }) => ({ ...r, name: 'index.html', attributes: {} })), urls: [[1 / 24, '1 hour'], [1, '24 hours'], [7, '7 days']].map(([d, text]) => ({ kind: 'signed', url: `https://x/?${text}`, label: `Pre-Signed URL (expires in ${text})`, expires: Date.now() + (d as number) * day })) })
      void original
      ui.emit('browser.reload', { browser: 'mock', directories: ['/home/webmaster/public_html'] })
      await ui.wait(300)
      const link = () => document.querySelector('[role=tabpanel] a')!.getAttribute('href')
      const first = link()
      const combo = document.querySelector<HTMLElement>('[role=tabpanel] [role=combobox]')!
      combo.focus()
      await ui.key('End', combo)
      return { first, last: link() }
    }, params('s3'))
    expect(result).toEqual({ first: 'https://x/?24 hours', last: 'https://x/?7 days' })
  }, 60_000)
  it('shows the address for users that the access control list names', async () => {
    const text = await onPage('info', 'authenticated', async () => {
      ui.handlers['files.urls'] = async () => [{ kind: 'authenticated', url: 'https://storage.cloud.google.com/b/index.html', label: 'Authenticated URL' }]
      await ui.wait(200)
      await ui.press('ACL')
      await ui.wait(200)
      return ui.text()
    }, params('general'))
    expect(text).toContain('https://storage.cloud.google.com/b/index.html')
  }, 60_000)
  it('changes only the touched permission bits', async () => {
    const calls = await onPage('info', 'permissions', async () => {
      await ui.wait(200)
      const octal = ui.value('Octal:')
      const boxes = () => [...document.querySelectorAll<HTMLInputElement>('[role=tabpanel] input[type=checkbox]')]
      const mixed = boxes().filter(b => b.indeterminate).length
      boxes()[5]!.click() // group write
      await ui.wait(150)
      await ui.type('Octal:', '750')
      await ui.wait(150)
      await ui.press('Apply changes recursively')
      await ui.wait(100)
      await ui.type('Octal:', '9')
      return { octal, mixed, set: ui.called('info.setPermissions'), error: ui.text().includes('Enter three or four digits') }
    }, params('permissions', file, folder))
    expect(calls.octal).toBe('---')
    expect(calls.mixed).toBe(3)
    expect(calls.set[0]).toEqual(['mock', [file, folder], 0o020, { recursive: false, mask: 0o020 }])
    expect(calls.set[1]).toEqual(['mock', [file, folder], 0o750, { recursive: false, mask: 0o7777 }])
    expect(calls.set[2]![3]).toMatchObject({ recursive: true })
    expect(calls.error).toBe(true)
  }, 60_000)
  it('edits access control and metadata', async () => {
    const result = await onPage('info', 'metadata', async () => {
      await ui.wait(200)
      await ui.type('Value:', 'text/plain')
      await ui.wait(100)
      await ui.press('Add...')
      await ui.press('Content-Encoding')
      await ui.wait(150)
      await ui.press('ACL')
      await ui.wait(150)
      await ui.press('Add...')
      await ui.press('Amazon Customer Email Address')
      const pending = ui.called('info.setAcl').length
      await ui.type('Grantee:', 'bob@example.net')
      await ui.wait(150)
      return { metadata: ui.called('info.setMetadata'), pending, acl: ui.called('info.setAcl') }
    }, params('metadata'))
    expect(result.metadata[0]).toEqual(['mock', [file], { 'Content-Type': 'text/plain', 'Cache-Control': 'public,max-age=3600' }, false])
    expect(result.metadata[1]![2]).toMatchObject({ 'Content-Encoding': 'gzip' })
    expect(result.pending).toBe(0)
    expect(result.acl).toHaveLength(1)
    const { entries } = result.acl[0]![2] as { entries: unknown[] }
    expect(entries).toHaveLength(3)
    expect(entries[2]).toEqual({ kind: 'email', identifier: 'bob@example.net', role: 'READ' })
  }, 60_000)
  it('manages versions', async () => {
    const result = await onPage('info', 'versions', async () => {
      await ui.wait(200)
      const idle = ui.enabled('Revert')
      const rows = () => [...document.querySelectorAll<HTMLElement>('[role=tabpanel] [role=row], [role=tabpanel] [role=option]')].filter(r => r.textContent!.includes('KB'))
      const pick = async (n: number) => { for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) rows()[n]!.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, button: 0 })); await ui.wait() }
      await pick(0)
      await ui.press('Open')
      await ui.press('Revert')
      await ui.wait(150)
      await pick(1)
      await ui.press('Delete')
      const question = ui.text()
      const buttons = [...document.querySelectorAll<HTMLElement>('[role=dialog] button, [role=alertdialog] button')].filter(b => b.textContent === 'Delete')
      buttons[0]!.click()
      await ui.wait(150)
      return { idle, count: rows().length, question, opened: ui.called('shell.openPath'), reverted: ui.called('files.revert'), deleted: ui.called('files.delete') }
    }, params('versions'))
    expect(result).toMatchObject({ idle: false, count: 3, opened: [['C:\\Temp\\index.html']] })
    expect(result.question).toContain('This cannot be undone.')
    expect(result.reverted).toEqual([['mock', { ...file, versionId: 'v3' }]])
    expect(result.deleted).toEqual([['mock', [{ ...file, versionId: 'v2' }]]])
  }, 60_000)
  it('configures storage', async () => {
    const result = await onPage('info', 'storage', async () => {
      await ui.wait(200)
      const text = ui.text()
      await ui.check('Bucket Versioning')
      await ui.wait(100)
      await ui.check('Transfer Acceleration')
      await ui.wait(100)
      await ui.check('Write access logs to selected bucket')
      await ui.wait(100)
      await ui.check('Delete files after')
      await ui.wait(900)
      await ui.press('Delete Files Automatically')
      await ui.wait(100)
      return { text, versioning: ui.called('info.setVersioning'), acceleration: ui.called('info.setTransferAcceleration'), logging: ui.called('info.setLogging'), lifecycle: ui.called('info.setLifecycle') }
    }, { ...params('s3'), size: '480x680' })
    const volume = { path: '/', type: 'volume' }
    expect(result.text).toContain('US East (Northern Virginia)')
    expect(result.versioning).toEqual([['mock', volume, { enabled: false, mfaDelete: false }]])
    expect(result.acceleration).toEqual([['mock', volume, true]])
    expect(result.logging).toEqual([['mock', volume, { enabled: true, target: 'logs-bucket' }]])
    expect(result.lifecycle).toEqual([['mock', volume, { transitionDays: 30, transitionClass: 'GLACIER', expirationDays: 365 }]])
  }, 60_000)
  it('says that logging concerns the whole account, which has no prefix', async () => {
    const result = await onPage('info', 'account-logging', async () => {
      await ui.wait(200)
      const bucket = ui.text()
      ui.handlers['info.read'] = async (_b, refs) => ({ items: refs.map((r: object) => ({ ...r, name: 'f', attributes: {} })), logging: { value: { enabled: false, target: '$logs' }, targets: ['$logs'], account: true } })
      ui.emitShell('window.params', { browserId: 'mock', items: [{ path: '/container/f', type: 'file' }] })
      await ui.wait(200)
      const account = ui.text()
      await ui.check('Write access logs to selected bucket')
      await ui.wait(100)
      return { bucket, account, sent: ui.called('info.setLogging').map(c => c[2]) }
    }, { ...params('s3'), size: '480x680' })
    expect(result.bucket).toContain('Log prefix:')
    expect(result.bucket).not.toContain('whole storage account')
    expect(result.account).toContain('This setting applies to the whole storage account.')
    expect(result.account).not.toContain('Log prefix:')
    expect(result.sent).toEqual([{ enabled: true, target: '$logs' }])
  }, 60_000)
  it('asks before a rule deletes files, and never sends it unasked', async () => {
    const result = await onPage('info', 'lifecycle', async () => {
      await ui.wait(200)
      const days = () => [...document.querySelectorAll<HTMLInputElement>('[role=spinbutton]')].at(-1)!
      const type = async (text: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(days(), text); days().dispatchEvent(new Event('input', { bubbles: true })); await ui.wait(30) }
      const sent = () => ui.called('info.setLifecycle').map(c => (c[2] as { expirationDays?: number }).expirationDays)
      await ui.check('Delete files after')
      await type('9')
      await type('90')
      await ui.wait(900)
      const question = [ui.text().includes('older than 90 days'), document.querySelector('[role=dialog] button[data-default]')!.textContent]
      await ui.press('Cancel')
      const declined = [sent(), ui.box('Delete files after').checked]
      await ui.check('Delete files after')
      // Leaving the page at once must not start the rule either.
      await ui.press('General')
      await ui.wait(200)
      const left = sent()
      return { question, declined, left }
    }, { ...params('s3'), size: '480x680' })
    expect(result).toEqual({ question: [true, 'Cancel'], declined: [[], false], left: [] })
  }, 60_000)
  it('sends the last change of a closing window although an earlier one is on its way', async () => {
    const sent = await onPage('info', 'closing', async () => {
      ui.handlers['info.setLifecycle'] = () => new Promise(() => {})
      await ui.wait(200)
      const days = () => document.querySelectorAll<HTMLInputElement>('[role=spinbutton]')[0]!
      const type = async (text: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(days(), text); days().dispatchEvent(new Event('input', { bubbles: true })); await ui.wait(30) }
      await type('40')
      await ui.wait(900)
      await type('50')
      window.dispatchEvent(new Event('beforeunload'))
      await Promise.resolve()
      return ui.called('info.setLifecycle').map(c => (c[2] as { transitionDays?: number }).transitionDays)
    }, { ...params('s3'), size: '480x680' })
    expect(sent).toEqual([40, 50])
  }, 60_000)
  it('keeps what is typed while an earlier change is still being saved', async () => {
    const result = await onPage('info', 'metadata-typing', async () => {
      const stored: Record<string, string> = { 'Content-Type': 'text/html', 'Cache-Control': 'public' }
      ui.handlers['info.read'] = async (_b, refs) => ({ items: refs.map((r: object) => ({ ...r, name: 'index.html', attributes: {} })), metadata: { value: { ...stored }, suggestions: [] } })
      ui.handlers['info.setMetadata'] = async (_b, _i, metadata) => { await ui.wait(250); for (const k of Object.keys(stored)) delete stored[k]; Object.assign(stored, metadata) }
      ui.emit('browser.reload', { browser: 'mock', directories: ['/home/webmaster/public_html'] })
      await ui.wait(250)
      await ui.type('Value:', 'text/plain')
      const row = [...document.querySelectorAll<HTMLElement>('[role=tabpanel] [role=row][data-row]')][1]!
      for (const type of ['mousedown', 'mouseup', 'click']) row.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }))
      await ui.wait()
      await ui.type('Value:', 'max-age=5', { commit: false })
      await ui.wait(500)
      const kept = ui.value('Value:')
      await ui.type('Value:', 'max-age=5')
      await ui.wait(500)
      return { kept, stored }
    }, params('metadata'))
    expect(result).toEqual({ kept: 'max-age=5', stored: { 'Content-Type': 'text/plain', 'Cache-Control': 'max-age=5' } })
  }, 60_000)
  it('switches the delivery method', async () => {
    const result = await onPage('info', 'website', async () => {
      ui.handlers['info.readCdn'] = async (_b: unknown, _i: unknown, method: string) => ({ method, enabled: true, status: 'Deployed', cnames: [], indexDocument: 'start.html' })
      await ui.wait(200)
      const combo = document.querySelector<HTMLElement>('[role=tabpanel] [role=combobox]')!
      combo.focus()
      await ui.key('End', combo)
      await ui.wait(100)
      const cdn = ui.labels()
      await ui.key('ArrowUp', combo)
      await ui.wait(100)
      const labels = ui.labels()
      await ui.type('Error File:', 'oops.html')
      await ui.wait(100)
      return { cdn, labels, read: ui.called('info.readCdn').map(c => c[2]), set: ui.called('info.setCdn').map(c => c[2]), index: ui.value('Index File:'), error: ui.value('Error File:') }
    }, params('cdn'))
    expect(result.read).toEqual(['website-cdn', 'website'])
    expect(result.cdn).toEqual(expect.arrayContaining(['CNAMEs:', 'Index File:', 'Error File:', 'Invalidation:']))
    expect(result.labels).toEqual(['Delivery Method:', 'Status:', 'Index File:', 'Error File:'])
    expect(result.set).toEqual([{ method: 'website', enabled: true, status: 'Deployed', cnames: [], indexDocument: 'start.html', errorDocument: 'oops.html' }])
    expect(result).toMatchObject({ index: 'start.html', error: 'oops.html' })
  }, 60_000)
  it('shows why a tab cannot be read and tries again', async () => {
    const result = await onPage('info', 'failure', async () => {
      ui.handlers['info.read'] = async () => { throw Object.assign(new Error('Forbidden'), { name: 'BackendError', code: 'access-denied', title: 'Access denied', status: 403 }) }
      await ui.wait(150)
      await ui.press('Metadata')
      await ui.wait(100)
      const failed = ui.text()
      delete ui.handlers['info.read']
      await ui.press('Try Again')
      await ui.wait(100)
      return { failed, after: ui.text() }
    }, params('general'))
    for (const text of ['Access denied', 'Forbidden', 'Status: 403']) expect(result.failed).toContain(text)
    expect(result.after).toContain('Cache-Control')
  }, 60_000)
  it('configures the distribution and recovers from failures', async () => {
    const result = await onPage('info', 'cdn', async () => {
      await ui.wait(200)
      const text = ui.text()
      await ui.type('CNAMEs:', 'a.example.net, b.example.net')
      await ui.wait(100)
      await ui.press('Invalidate')
      await ui.wait(100)
      const purged = ui.text().includes('Invalidation requested')
      ui.handlers['info.setCdn'] = async () => { throw Object.assign(new Error('Denied'), { name: 'BackendError', code: 'access-denied', title: 'Access denied' }) }
      await ui.check('Enable Amazon CloudFront distribution')
      await ui.wait(150)
      const failed = ui.text().includes('Access denied')
      await ui.press('OK')
      return { text, purged, failed, enabled: ui.box('Enable Amazon CloudFront distribution').checked, set: ui.called('info.setCdn'), purge: ui.called('info.purgeCdn') }
    }, { ...params('cdn'), size: '480x620' })
    for (const text of ['Deployed', 'bucket.s3.amazonaws.com', 'https://d111111abcdef8.cloudfront.net']) expect(result.text).toContain(text)
    expect(result.set[0]![2]).toMatchObject({ method: 'download', cnames: ['a.example.net', 'b.example.net'] })
    expect(result.purge).toEqual([['mock', [file], 'download']])
    expect(result).toMatchObject({ purged: true, failed: true, enabled: true })
  }, 60_000)
})
