import { beforeAll, describe, expect, test } from 'vitest'
import { buildUi, hasDisplay, inWindow } from './page.ts'

/** Real windows in Electron with the mock bridge. Every test starts a fresh page. */
describe.skipIf(!hasDisplay)('panel windows', () => {
  beforeAll(buildUi, 90_000)

  describe('transfers', () => {
    test('commands act on the selection', () => {
      const r = inWindow<Record<string, unknown>>('transfers', `
        const rows = () => all('.transfer-row').map(e => textOf(e.querySelector('.transfer-name')))
        const enabled = () => all('.transfers-toolbar button').filter(b => !b.disabled).map(textOf).filter(Boolean)
        const result = { rows: rows(), none: enabled() }
        await click(all('.transfer-row')[0])
        result.failed = enabled()
        result.details = textOf(document.querySelector('.transfer-details'))
        await doubleClick(all('.transfer-row')[0])
        await click(all('.transfer-row')[3], { ctrlKey: true })
        result.both = enabled()
        await click(find('button', 'Stop'))
        await key('Delete')
        result.after = rows()
        await click(find('button', 'Clean Up'))
        await wait(200)
        result.cleaned = rows()
        return { ...result, restart: did('transfers.restart'), stop: did('transfers.stop'), remove: did('transfers.remove') }
      `)
      expect(r).toMatchObject({
        rows: ['backup.zip', 'css', 'setup.exe', 'images'], none: ['Clean Up', 'Log'], failed: ['Resume', 'Reload', 'Remove', 'Clean Up', 'Open', 'Show', 'Log'],
        both: ['Resume', 'Reload', 'Stop', 'Remove', 'Clean Up', 'Log'], restart: [['t4', 'resume']], stop: [[['t1']]], remove: [[['t4']]], cleaned: ['setup.exe', 'images'],
      })
      expect(r.details).toContain('sftp://webmaster@www.example.net/home/webmaster/public_html/images')
      expect(r.details).toContain('Insufficient disk space: 552 Quota exceeded')
    })

    test('keyboard shortcuts, search and select all', () => {
      const r = inWindow<Record<string, unknown>>('transfers', `
        await key('f', { ctrlKey: true }, document.body)
        const input = document.activeElement
        const focused = input.tagName
        await type(input, 'css')
        const found = all('.transfer-row').length
        const status = textOf(document.querySelector('.k-status'))
        await key('Delete', {}, input)
        await key('Escape', {}, input)
        const cleared = input.value
        document.querySelector('.transfers-list [tabindex="0"]').focus()
        await key('a', { ctrlKey: true })
        await key('.', { ctrlKey: true })
        await key('R', { ctrlKey: true, shiftKey: true })
        await key('l', { ctrlKey: true })
        return { focused, found, status, cleared, removed: did('transfers.remove'), stop: did('transfers.stop'), reload: did('transfers.restart'), log: !!document.querySelector('.transfer-log') }
      `)
      expect(r).toEqual({ focused: 'INPUT', found: 1, status: expect.stringContaining('1 of 4 transfers'), cleared: '', removed: [], stop: [[['t2', 't1']]], reload: [['t4', 'reload'], ['t3', 'reload']], log: true })
    })

    test('bandwidth and number of parallel connections', () => {
      const r = inWindow<Record<string, unknown>>('transfers', `
        const combo = document.querySelector('.transfers-controls .k-combo')
        await rightClick(all('.transfer-row')[2])
        await key('Escape')
        await click(combo.querySelector('.k-combo-value'))
        const items = all('.k-option').map(textOf)
        await click(find('.k-option', '1 MB/sec'))
        await type(document.querySelector('.transfers-controls [role=spinbutton]'), '3')
        return { items: items.slice(0, 2), bandwidth: did('transfers.setBandwidth'), prefs: did('prefs.set') }
      `)
      expect(r).toEqual({ items: ['Unlimited Bandwidth', '5 KB/sec'], bandwidth: [['t2', 1_048_576]], prefs: [['queue.maxtransfers', '3'], ['queue.connections.limit', '3']] })
    })

    test('a missing file is reported instead of opened', () => {
      const r = inWindow<Record<string, unknown>>('transfers', `
        overrides['fs.stat'] = () => ({ exists: false, directory: false, size: 0, modified: 0 })
        await click(all('.transfer-row')[0])
        await click(find('button', 'Open'))
        await wait(100)
        return { message: textOf(document.querySelector('.k-dialog-body')), opened: did('shell.openPath') }
      `)
      expect(r.message).toContain('does not exist any more')
      expect(r.opened).toEqual([])
    })

    test('asks about existing files', () => {
      const r = inWindow<Record<string, unknown>>('transfers', `
        const [transfer] = await duck.engine.call('transfers.list')
        duck.engine.emit('prompt', { id: 'p1', kind: 'exists', transfer, items: [{ id: 'i1', name: 'photo-01.jpg', folder: false, create: false, remote: { size: 1 }, local: { size: 2 } }] })
        await wait(200)
        const text = textOf(document.querySelector('.k-dialog'))
        await key('Delete', {}, document.body)
        await key('Escape', {}, document.querySelector('.k-dialog'))
        await wait(100)
        return { text, removed: did('transfers.remove').length, answer: did('prompt.respond') }
      `, { size: '900x560' })
      expect(r).toEqual({ text: expect.stringContaining('photo-01.jpg'), removed: 0, answer: [['p1', { action: 'cancel', excluded: [] }]] })
    })

    test('files dragged from a browser window are queued', () => {
      const r = inWindow<unknown[]>('transfers', `
        const host = (await duck.engine.call('transfers.list'))[0].host
        const data = new DataTransfer()
        data.setData('application/x-uploadduck-items', JSON.stringify({ browserId: 'b', host, items: [{ path: '/a/b.txt', type: 'file', name: 'b.txt', attributes: { size: 1 } }] }))
        const target = all('.transfer-row')[1]
        const b = target.getBoundingClientRect()
        for (const type of ['dragenter', 'dragover', 'drop']) { target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: b.left + 5, clientY: b.top + 5 })); await wait(30) }
        await wait(100)
        return did('transfers.add').map(([x]) => ({ kind: x.kind, hostname: x.host.hostname, roots: x.roots }))
      `)
      expect(r).toEqual([{ kind: 'download', hostname: 'www.example.net', roots: [{ remote: { path: '/a/b.txt', type: 'file' } }] }])
    })

    test('stays responsive with 1000 transfers and constant updates', () => {
      const r = inWindow<{ status: string; rows: number; worst: number; rounds: number; text: string }>('transfers', `
        const [base] = await duck.engine.call('transfers.list')
        const emit = round => { for (let i = 0; i < 1000; i++) duck.engine.emit('transfer.changed', { ...base, id: 'n' + i, name: 'file-' + i, transferred: round * 1000, createdAt: i }) }
        emit(0)
        await wait(300)
        let worst = 0, rounds = 0, last = performance.now()
        const end = last + 2000
        while (performance.now() < end) {
          emit(++rounds)
          await wait(20)
          const now = performance.now()
          worst = Math.max(worst, now - last)
          last = now
        }
        await wait(200)
        return { status: textOf(document.querySelector('.k-status')), rows: all('.transfer-row').length, worst, rounds, text: textOf(all('.transfer-numbers')[0]) }
      `, { shot: 'transfers-1000' })
      expect(r.status).toContain('1,004 transfers')
      expect(r.rows).toBeLessThan(40)
      // Computers of GitHub are slow and busy.
      expect(r.rounds).toBeGreaterThan(process.env.CI ? 5 : 30)
      expect(r.worst).toBeLessThan(process.env.CI ? 1500 : 250)
      expect(r.text).toContain(' of ')
    })
  })

  describe('preferences', () => {
    test('all pages open', () => {
      const r = inWindow<Record<string, number>>('preferences', `
        const result = {}
        const pages = all('.pref-pages .k-row').length ? all('.pref-pages .k-row') : all('.pref-pages [role=option], .pref-pages [role=row]')
        for (const page of pages) { await click(page); result[textOf(document.querySelector('.pref-title h1'))] = all('.pref-body *').length }
        return result
      `, { size: '740x600' })
      expect(Object.keys(r)).toEqual(['General', 'Browser', 'Transfers', 'Editor', 'FTP', 'SFTP', 'S3', 'Google Cloud Storage', 'Bandwidth', 'Connection', 'Cryptomator', 'Profiles', 'OAuth Clients', 'Language', 'Update', 'Advanced'])
      for (const [page, elements] of Object.entries(r)) expect(elements, page).toBeGreaterThan(10)
    })

    test('changes apply at once and can be reset', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const restore = () => find('button', 'Restore Defaults').disabled
        const box = find('label', 'Confirm disconnect').querySelector('input')
        const before = restore()
        box.click(); await wait(60)
        await type(field('Notifications:'), '7')
        const changed = { checked: box.checked, restore: restore() }
        await click(find('button', 'Restore Defaults'))
        await click(find('.k-dialog button', 'Reset'))
        return { before, changed, checked: box.checked, notifications: field('Notifications:').value, restore: restore(), prefs: did('prefs.set') }
      `, { size: '740x600' })
      expect(r).toEqual({
        before: true, changed: { checked: true, restore: false }, checked: false, notifications: '30', restore: true,
        prefs: [['browser.confirm.disconnect', 'true'], ['rendezvous.notification.limit', '7'], ['browser.confirm.disconnect', null], ['rendezvous.notification.limit', null]],
      })
    })

    test('text is saved when the box is left, and only if it is valid', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const skip = field('Skip:')
        await type(skip, '(abc')
        const error = textOf(document.querySelector('[role=alert]'))
        await leave()
        const kept = skip.value
        await type(skip, '.*')
        const typing = did('prefs.set').length
        await type(skip, 'a\\nbc')
        await type(field('File name:'), 'abc')
        return { error, kept, typing, errors: all('[role=alert]').length, prefs: did('prefs.set'), verdict: document.body.textContent.includes('Download: skipped. Upload: transferred.') }
      `, { size: '740x600', params: { tab: 'transfers/filter' } })
      expect(r).toEqual({ error: 'Invalid regular expression: Unterminated group', kept: '(abc', typing: 0, errors: 0, prefs: [['queue.download.skip.regex', 'abc']], verdict: true })
    })

    test('shows only what has an effect on this system', () => {
      const r = inWindow<Record<string, string[]>>('preferences', `
        const result = {}
        const labels = () => all('.pref-page label.k-check, .pref-page .k-group-label').map(textOf)
        const open = async name => { await click(find('.pref-pages .k-row', name)) }
        const startup = async () => { const box = field('Connect to bookmark:'); return [labels().includes('Open new browser window on startup'), box.closest('.k-combo').classList.contains('k-disabled')].join() }
        await duck.engine.call('prefs.set', 'browser.open.untitled', 'false')
        for (const platform of ['win32', 'darwin', 'linux']) {
          document.documentElement.dataset.platform = platform
          await open('Browser')
          const browser = await startup()
          await open('Transfers')
          const mark = labels().includes('Mark files as downloaded from the internet')
          await click(find('[role=tab]', 'Permissions'))
          const permissions = labels().filter(l => l === 'Downloads' || l === 'Uploads').join()
          await click(find('[role=tab]', 'Timestamps'))
          result[platform] = [browser, mark, permissions, textOf(document.querySelector('.pref-page .pref-hint'))]
        }
        return result
      `, { size: '740x600' })
      const hint = 'Changing the modification date slows down uploads of many files with FTP.'
      expect(r).toEqual({ win32: ['false,false', true, 'Uploads', hint], darwin: ['true,true', true, 'Downloads,Uploads', hint], linux: ['false,false', false, 'Downloads,Uploads', hint] })
    })

    test('permissions: names what uploads really keep, and opening the page changes nothing', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const result = {}
        for (const platform of ['win32', 'linux']) {
          document.documentElement.dataset.platform = platform
          await click(find('.pref-pages .k-row', 'Browser'))
          await click(find('.pref-pages .k-row', 'Transfers'))
          await click(find('[role=tab]', 'Permissions'))
          const group = all('.pref-page .k-group').find(g => textOf(g.querySelector('.k-group-label')) === 'Uploads')
          result[platform] = all('input[type=radio]', group).map(i => textOf(i.closest('label')) + (i.checked ? ' *' : ''))
        }
        return { ...result, written: did('prefs.set') }
      `, { size: '740x600' })
      expect(r).toEqual({ win32: ['Same as on the server *', 'Use default permissions'], linux: ['Same as the local file or folder *', 'Use default permissions'], written: [] })
    })

    test('permissions: octal digits and check boxes follow each other', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        find('label', 'Use default permissions').querySelector('input').click(); await wait(60)
        const octal = all('.pref-mode input:not([type=checkbox])')[0]
        const boxes = () => all('.pref-mode')[0].querySelectorAll('input[type=checkbox]')
        boxes()[4].click(); await wait(60)
        const typed = octal.value
        await type(octal, '600')
        await leave()
        return { typed, checked: [...boxes()].map(b => b.checked), prefs: did('prefs.set') }
      `, { size: '740x600', params: { tab: 'transfers/permissions' } })
      expect(r).toEqual({
        typed: '664', checked: [true, true, false, false, false, false, false, false, false],
        prefs: [['queue.upload.permissions.default', 'true'], ['queue.upload.permissions.file.default', '664'], ['queue.upload.permissions.file.default', '600']],
      })
    })

    test('unencrypted passwords need a confirmation', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const box = find('label', 'Save passwords unencrypted if there is no credential store').querySelector('input')
        box.click(); await wait(100)
        await click(find('.k-dialog button', 'Cancel'))
        const canceled = did('prefs.set').length
        box.click(); await wait(100)
        await click(find('.k-dialog button', 'Save Unencrypted'))
        return { canceled, prefs: did('prefs.set'), warning: !!document.querySelector('.pref-warning') }
      `, { size: '740x600', params: { tab: 'connection' } })
      expect(r).toEqual({ canceled: 0, prefs: [['connection.login.plaintext', 'true']], warning: true })
    })

    test('profiles: search, check boxes, Space and online list', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const names = () => all('.pref-list .k-check').map(textOf)
        const online = did('profiles.list').filter(([o]) => o?.online).length
        await type(all('.pref-body input')[0], 'amazon')
        const found = names()
        document.querySelector('.pref-list .k-check input').click(); await wait(60)
        await type(all('.pref-body input')[0], '')
        await click(find('.pref-list *', 'api.dropboxapi.com'))
        await key(' ')
        await type(field('Online list:'), 'https://profiles.example.net/all.tar.gz')
        await leave()
        await wait(100)
        return { online, found, set: did('profiles.setEnabled'), later: did('profiles.list').filter(([o]) => o?.online).length }
      `, { size: '740x600', params: { tab: 'profiles' } })
      expect(r).toEqual({ online: 0, found: ['Amazon S3'], set: [['s3', false], ['dropbox', false]], later: 1 })
    })

    test('closing with the keyboard saves the text being typed', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        await type(field('Default user name:'), 'alice')
        const typing = did('prefs.set').length
        await key('Escape')
        return { typing, prefs: did('prefs.set'), closed: did('window.control') }
      `, { size: '740x600', params: { tab: 'connection' } })
      expect(r).toEqual({ typing: 0, prefs: [['connection.login.name', 'alice']], closed: [['close']] })
    })

    test('OAuth: what is copied can be registered, and saved clients stay editable', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const make = (id, vendor, description, redirectUri, clientId) => ({ id, vendor, name: description, description, schemes: [id], category: 'drive', oauth: { authorizationUrl: '', tokenUrl: '', scopes: [], redirectUri, clientId } })
        await duck.engine.call('prefs.set', 'azure-entra.oauth.clientid', 'mine')
        overrides['protocols.list'] = () => [make('azure', 'entra', 'Entra', 'http://localhost:0/callback', 'mine'), make('googledrive', undefined, 'Google', 'http://127.0.0.1:0/callback'), make('onedrive', 'team', 'Team', 'http://localhost:0/callback', 'from-profile')]
        await click(find('.pref-pages *', 'OAuth Clients'))
        await until('.pref-oauth .k-field')
        const state = () => ({ value: field('Client ID:').value, disabled: field('Client ID:').disabled, redirect: all('.pref-oauth .k-field').length > 2 })
        const entra = state()
        await click(find('.pref-oauth button', 'Copy'))
        await click(find('.pref-list *', 'Google'))
        const google = state()
        await click(find('.pref-list *', 'Team'))
        return { entra, google, team: state(), copied: did('clipboard.writeText') }
      `, { size: '740x600' })
      expect(r).toEqual({
        entra: { value: 'mine', disabled: false, redirect: true }, google: { value: '', disabled: false, redirect: false }, team: { value: '', disabled: true, redirect: true },
        copied: [['http://localhost/callback']],
      })
    })

    test('OAuth client of a provider', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        await type(field('Client ID:'), 'my-client')
        await key('Enter')
        const list = textOf(document.querySelector('.pref-list'))
        await click(find('button', 'Open Registration Page'))
        return { list, prefs: did('prefs.set'), opened: did('shell.openExternal') }
      `, { size: '740x600', params: { tab: 'oauth' } })
      expect(r).toEqual({ list: expect.stringContaining('Your own'), prefs: [['dropbox.oauth.clientid', 'my-client']], opened: [['https://www.dropbox.com/developers/apps']] })
    })

    test('advanced: search, toggle, edit with validation, new key, reset', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        const search = all('.pref-body input')[0]
        const cell = text => find('.pref-list *', text)
        await type(search, 'browser.showHidden')
        await doubleClick(cell('browser.showHidden'))
        await type(search, 'connection.timeout')
        await doubleClick(cell('connection.timeout.seconds'))
        const input = await until('.k-dialog input', 1)
        await type(input, 'x')
        const refused = find('.k-dialog button', 'OK').disabled
        await type(input, '45')
        await click(find('.k-dialog button', 'OK'))
        await click(find('button', 'New...'))
        await type(await until('.k-dialog input'), 'my.hidden.option')
        await type(all('.k-dialog input')[1], 'yes')
        await click(find('.k-dialog button', 'OK'))
        await type(search, '')
        find('label', 'Modified only').querySelector('input').click(); await wait(100)
        const modified = all('.pref-list b').map(textOf)
        await click(cell('browser.showHidden'))
        await key('Delete')
        return { refused, modified, prefs: did('prefs.set') }
      `, { size: '740x600', params: { tab: 'advanced' } })
      expect(r).toEqual({
        refused: true, modified: ['browser.showHidden', 'connection.timeout.seconds', 'my.hidden.option'],
        prefs: [['browser.showHidden', 'true'], ['connection.timeout.seconds', '45'], ['my.hidden.option', 'yes'], ['browser.showHidden', null]],
      })
    })

    test('language and restart', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        overrides['app.relaunch'] = () => {}
        await click(field('User interface:'))
        const items = all('.k-option').map(textOf)
        await click(find('.k-option', 'Deutsch'))
        await click(find('button', 'Restart Now'))
        await wait(100)
        const question = textOf(document.querySelector('.k-dialog-body'))
        await click(find('.k-dialog button', 'Restart'))
        return { items, prefs: did('prefs.set'), question, relaunch: did('app.relaunch').length }
      `, { size: '740x600', params: { tab: 'language' } })
      expect(r).toEqual({ items: ['Default', 'Deutsch', 'English', 'Français', '中文（中国）', '日本語'], prefs: [['application.language', 'de']], question: expect.stringContaining('Transfers are still running'), relaunch: 1 })
    })

    test('update check', () => {
      const r = inWindow<Record<string, unknown>>('preferences', `
        await click(find('button', 'Check Now'))
        const none = textOf(document.querySelector('[role=status]'))
        overrides['updates.check'] = () => ({ available: true, version: '9.9.9', notes: 'Faster' })
        overrides['updates.install'] = () => {}
        await click(find('button', 'Check Now'))
        const found = textOf(document.querySelector('[role=status]'))
        const check = overrides['updates.check']
        overrides['updates.check'] = () => ({ available: true, version: '9.9.9', page: 'https://example.net/v9.9.9' })
        await click(find('button', 'Check Now'))
        await click(find('button', 'Download'))
        const opened = did('shell.openExternal')
        overrides['updates.check'] = check
        await click(find('button', 'Check Now'))
        await click(find('button', 'Install and Restart'))
        return { none, found, opened, installed: did('updates.install').length }
      `, { size: '740x600', params: { tab: 'update' } })
      expect(r).toEqual({ none: 'UploadDuck is up to date.', found: 'Version 9.9.9 is available.', opened: [['https://example.net/v9.9.9']], installed: 1 })
    })
  })

  test('activity: stop one task, then all', () => {
    const r = inWindow<Record<string, unknown>>('activity', `
      const titles = () => all('.activity-title').map(textOf)
      const before = titles()
      await click(all('.activity-row button')[0])
      await wait(250)
      const one = titles()
      await click(find('.activity-buttons button', 'Stop All'))
      await wait(250)
      return { before, one, after: titles(), canceled: did('activities.cancel'), status: textOf(document.querySelector('.k-status')) }
    `, { size: '480x320' })
    expect(r).toEqual({ before: ['Listing directory images', 'Disconnect ftp.example.org'], one: ['Disconnect ftp.example.org'], after: [], canceled: [['a1'], ['a2']], status: '0 running0 waiting' })
  })

  test('about: licences, credits and Escape', () => {
    const r = inWindow<Record<string, unknown>>('about', `
      const license = () => document.querySelector('.about-license textarea').value
      const first = license()
      await click(find('.about-packages *', 'argparse'))
      const second = license()
      await click(find('[role=tab]', 'Credits'))
      const credits = textOf(document.querySelector('.about-text'))
      await key('Escape')
      return { first: first.includes('GNU AFFERO GENERAL PUBLIC LICENSE'), second: second.includes('PYTHON SOFTWARE FOUNDATION'), credits, closed: did('window.control') }
    `, { size: '480x470', params: { tab: 'licenses' } })
    expect(r).toEqual({ first: true, second: true, credits: expect.stringContaining('neither affiliated with nor endorsed by'), closed: [['close']] })
  })
})
