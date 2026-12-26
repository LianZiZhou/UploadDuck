/** Operates the prompt dialogs in Electron with the mock bridge. */
import { beforeAll, describe, expect, it } from 'vitest'
import { buildHarness, onPage } from './page.ts'

beforeAll(buildHarness)

describe.concurrent('prompts', () => {
  it('logs in with user name and password', async () => {
    const result = await onPage('prompts', 'login', async () => {
      await ui.prompt({
        id: 'p1', kind: 'login', host: { uuid: 'u', protocol: 'sftp', hostname: 'www.example.net', port: 22, username: 'webmaster', nickname: 'Web' },
        descriptor: { id: 'sftp', name: 'SFTP', category: 'server' }, prompt: { title: 'Login www.example.net', reason: 'Permission denied, please try again.', fields: { username: { label: 'Username:' }, password: { label: 'Password:', secret: true }, identity: true, certificate: true, anonymous: true, save: true } },
      })
      const shown = { text: ui.text(), user: ui.value('Username:'), focused: (document.activeElement as HTMLInputElement).type, saved: ui.box('Save Password').checked }
      await ui.type('Password:', 'secret')
      await ui.type('SSH Private Key:', 'C:\\key')
      await ui.press('Login')
      return { shown, answers: ui.called('prompt.respond'), left: ui.text() }
    })
    expect(result.shown).toMatchObject({ user: 'webmaster', focused: 'password', saved: true })
    expect(result.shown.text).toContain('Permission denied, please try again.')
    expect(result.answers).toEqual([['p1', { username: 'webmaster', password: 'secret', identityFile: 'C:\\key', save: true }]])
    expect(result.left).not.toContain('Permission denied')
  })
  it('offers choices, anonymous login and canceling', async () => {
    const answers = await onPage('prompts', 'login-variants', async () => {
      const host = { uuid: 'u', protocol: 'ftp', hostname: 'ftp.example.net', port: 21 }
      const login = (id: string, fields: unknown) => ui.prompt({ id, kind: 'login', host, descriptor: { id: 'ftp', name: 'FTP' }, prompt: { title: 'Login', reason: '', fields } })
      await login('choice', { username: { label: 'Account:', value: 'b', choices: [{ id: 'a', label: 'First' }, { id: 'b', label: 'Second' }] } })
      const text = ui.value('Account:')
      await ui.press('Login')
      await login('anonymous', { username: { label: 'Username:' }, password: { label: 'Password:' }, anonymous: true })
      const empty = ui.enabled('Login')
      await ui.check('Anonymous Login')
      await ui.press('Login')
      await login('canceled', { password: { label: 'Password:' } })
      await ui.key('Escape')
      return { text, empty, answers: ui.called('prompt.respond') }
    })
    expect(answers).toEqual({ text: 'Second', empty: false, answers: [['choice', { username: 'b' }], ['anonymous', { username: 'anonymous', anonymous: true }], ['canceled', null]] })
  })
  it('asks for confirmation and text', async () => {
    const result = await onPage('prompts', 'confirm-text', async () => {
      const confirm = { kind: 'confirm', title: 'Unsecured FTP connection', message: 'Text', ok: 'Continue', cancel: 'Disconnect' }
      await ui.prompt({ id: 'c1', ...confirm, suppressKey: 'connection.unsecure.ftp' })
      await ui.check('Do not show again')
      await ui.press('Continue')
      await ui.prompt({ id: 'c2', ...confirm })
      const suppressible = ui.text().includes('Do not show again')
      await ui.press('Disconnect')
      const text = { kind: 'text', title: 'Vault', message: 'Passphrase for the vault' }
      await ui.prompt({ id: 't1', ...text, secret: true, save: true, confirmSecret: true })
      await ui.type('Passphrase:', 'abc')
      await ui.type('Confirm Passphrase:', 'abd')
      const mismatch = [ui.enabled('OK'), ui.text().includes('do not match')]
      await ui.type('Confirm Passphrase:', 'abc')
      await ui.check('Save Password')
      await ui.press('OK')
      await ui.prompt({ id: 't2', ...text, optional: true })
      await ui.press('Skip')
      await ui.prompt({ id: 't3', ...text })
      await ui.press('Cancel')
      return { suppressible, mismatch, answers: ui.called('prompt.respond') }
    })
    expect(result.suppressible).toBe(false)
    expect(result.mismatch).toEqual([false, true])
    expect(result.answers).toEqual([['c1', { ok: true, suppress: true }], ['c2', { ok: false }], ['t1', { value: 'abc', save: true }], ['t2', { value: '' }], ['t3', null]])
  })
  it('closes the questions of an engine process that has ended', async () => {
    const result = await onPage('prompts', 'engine-restarted', async () => {
      const question = (id: string, title: string) => ({ id, kind: 'confirm', title, message: 'Text', ok: 'OK', cancel: 'Cancel' })
      await ui.prompt(question('p1', 'Old question'))
      // The new process counts from the beginning.
      ui.handlers['prompt.pending'] = async () => [question('p1', 'New question')] as never
      ui.emit('engine.restarted', null)
      await ui.wait(150)
      const text = ui.text()
      const before = ui.called('prompt.respond')
      await ui.wait(500)
      await ui.press('OK')
      return { text, before, after: ui.called('prompt.respond') }
    })
    expect(result.text).toContain('New question')
    expect(result.text).not.toContain('Old question')
    expect(result).toMatchObject({ before: [], after: [['p1', { ok: true }]] })
  })
  it('warns when another certificate was accepted before', async () => {
    const result = await onPage('prompts', 'certificate-changed', async () => {
      const certificate = { subject: 'CN=a', issuer: 'CN=b', validFrom: 0, validTo: Date.now() + 1e9, serialNumber: '01', sha1: 'aa', sha256: 'bb', altNames: [], pem: '' }
      await ui.prompt({ id: 'c', kind: 'certificate', hostname: 'www.example.net', reason: 'www.example.net shows another certificate than the one you have accepted.\nThe certificate was issued for another name. You might be connecting to a server that is pretending to be www.example.net.', chain: [certificate], changed: true })
      const text = ui.text(), fallback = document.querySelector('button[data-default]')!.textContent
      await ui.wait(500)
      await ui.key('Enter')
      return { text, fallback, answers: ui.called('prompt.respond') }
    })
    expect(result.text).toContain('A different certificate was accepted for this server before.')
    expect(result).toMatchObject({ fallback: 'Disconnect', answers: [['c', { accept: false, always: false }]] })
  })
  it('offers to save a passphrase, selected at first where the preferences say so', async () => {
    const result = await onPage('prompts', 'text-save', async () => {
      const text = { kind: 'text', title: 'Unlock Vault', message: 'Text', secret: true, save: true }
      const input = async () => { const e = document.querySelector<HTMLInputElement>('[role=dialog] input[type=password]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(e, 'secret'); e.dispatchEvent(new Event('input', { bubbles: true })); await ui.wait() }
      const states: boolean[] = []
      for (const [id, more] of [['a', {}], ['b', { saveDefault: true }]] as const) { await ui.prompt({ id, ...text, ...more }); states.push(ui.box('Save Password').checked); await input(); await ui.press('OK') }
      return { states, answers: ui.called('prompt.respond').map(a => a[1]) }
    })
    expect(result).toEqual({ states: [false, true], answers: [{ value: 'secret', save: false }, { value: 'secret', save: true }] })
  })
  it('labels the login fields alike', async () => {
    const labels = await onPage('prompts', 'login-labels', async () => {
      await ui.prompt({ id: 'l', kind: 'login', host: { uuid: 'u', protocol: 'sftp', hostname: 'h', port: 22 }, descriptor: { id: 'sftp', name: 'SFTP', category: 'server' }, prompt: { title: 'Login', reason: '', fields: { username: { label: 'Username' }, password: { label: 'Code?', secret: true }, identity: true } } })
      return ui.labels()
    })
    expect(labels).toEqual(['Username:', 'Code?', 'SSH Private Key:'])
  })
  it('offers a third answer and a cautious default', async () => {
    const result = await onPage('prompts', 'confirm-three', async () => {
      const fallback = () => document.querySelector('button[data-default]')!.textContent
      const vault = { kind: 'confirm', title: 'Unlocked Vault', message: 'Text', ok: 'Keep Encrypted', other: 'Store Decrypted', cancel: 'Cancel' }
      await ui.prompt({ id: 'v1', ...vault })
      const first = fallback()
      await ui.press('Store Decrypted')
      await ui.prompt({ id: 'v2', ...vault })
      await ui.key('Escape')
      await ui.prompt({ id: 'v3', kind: 'confirm', title: 'Overwrite', message: 'Text', ok: 'Replace', cancel: 'Cancel', cautious: true })
      const second = fallback()
      await ui.press('Replace')
      return { first, second, answers: ui.called('prompt.respond') }
    })
    expect(result).toEqual({ first: 'Keep Encrypted', second: 'Cancel', answers: [['v1', { ok: false, other: true }], ['v2', { ok: false }], ['v3', { ok: true }]] })
  })
  it('ignores keys that were meant for the window when a question appears', async () => {
    const result = await onPage('prompts', 'early-keys', async () => {
      const enter = (repeat: boolean) => { const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat }); document.activeElement!.dispatchEvent(e); return e.defaultPrevented }
      await ui.prompt({ id: 'k', kind: 'host-key', hostname: 'www.example.net', port: 22, type: 'ssh-ed25519', fingerprint: 'SHA256:abc', changed: false })
      // Chromium presses the focused button unless the event is cancelled.
      const early = enter(false)
      await ui.wait(700)
      const held = enter(true)
      await ui.wait()
      const before = ui.called('prompt.respond').length
      enter(false)
      await ui.wait()
      return { early, held, before, answers: ui.called('prompt.respond') }
    })
    // The last one is left to the focused button or presses the default one.
    expect(result).toEqual({ early: true, held: true, before: 0, answers: [['k', { accept: true, always: true }]] })
  })
  it('shows what a deceptive name really is', async () => {
    const text = await onPage('prompts', 'names', async () => {
      const transfer = { id: 't', kind: 'download', name: 'photo\u202egpj.exe' }
      await ui.prompt({ id: 'n1', kind: 'exists', transfer, items: [{ id: 'a', name: 'photo\u202egpj.exe', folder: false, create: false }] })
      const list = document.querySelector('[role=dialog]')!.textContent!
      await ui.press('Cancel')
      await ui.prompt({ id: 'n2', kind: 'confirm', title: 'Overwrite', message: 'photo\u202egpj.exe\u2029already exists', ok: 'Replace', cancel: 'Cancel' })
      return list + document.querySelector('[role=dialog]')!.textContent!
    })
    expect(text).toContain('photo\ufffdgpj.exe')
    expect(text).not.toMatch(/[\u202e\u2029]/)
  })
  it('verifies host keys; the default button is safe for changed keys', async () => {
    const answers = await onPage('prompts', 'host-key', async () => {
      const key = { kind: 'host-key', hostname: 'www.example.net', port: 2222, type: 'ssh-ed25519', fingerprint: 'SHA256:abc' }
      const fallback = () => document.querySelector('button[data-default]')!.textContent
      await ui.prompt({ id: 'new', ...key, changed: false })
      const first = [fallback(), ui.text().includes('www.example.net:2222'), ui.text().includes('SHA256:abc')]
      await ui.press('Allow')
      await ui.prompt({ id: 'changed', ...key, changed: true })
      const second = fallback()
      await ui.key('Escape')
      return { first, second, answers: ui.called('prompt.respond') }
    })
    expect(answers).toEqual({ first: ['Allow', true, true], second: 'Deny', answers: [['new', { accept: true, always: true }], ['changed', { accept: false, always: false }]] })
  })
  it('shows the certificate chain', async () => {
    const result = await onPage('prompts', 'certificate', async () => {
      const day = 86_400_000
      const certificate = (n: number, subject: string, issuer: string, to: number) => ({ subject, issuer, validFrom: Date.now() - 100 * day, validTo: Date.now() + to * day, serialNumber: `0${n}ff`, sha1: `${n}a`.repeat(20), sha256: `${n}b`.repeat(32), altNames: n ? [] : ['www.example.net', 'example.net'], pem: `PEM${n}` })
      await ui.prompt({ id: 'x', kind: 'certificate', hostname: 'www.example.net', reason: 'certificate has expired', chain: [certificate(0, 'CN=www.example.net', 'CN=Example CA 1', -1), certificate(1, 'CN=Example CA 1', 'CN=Example Root', 50), certificate(2, 'CN=Example Root', 'CN=Example Root', 900)] })
      await ui.press('Show Certificate')
      const leaf = ui.text()
      await ui.press('Copy')
      await ui.check('Always trust this certificate when connecting to www.example.net')
      await ui.press('Continue')
      return { leaf, copied: ui.called('clipboard.writeText'), answers: ui.called('prompt.respond') }
    }, { size: '640x760' })
    for (const text of ['Example Root', 'Example CA 1', 'www.example.net, example.net', 'expired on', '0B:0B:0B']) expect(result.leaf).toContain(text)
    expect(result.copied).toEqual([['PEM0']])
    expect(result.answers).toEqual([['x', { accept: true, always: true }]])
  })
  it('selects files in the overwrite prompt', async () => {
    const result = await onPage('prompts', 'exists', async () => {
      const items = [{ id: 'd', name: 'images', folder: true, create: false }, { id: 'a', parentId: 'd', name: 'a.jpg', folder: false, create: false, local: { size: 0, modified: 1 }, remote: { size: 2048, modified: 2 }, warning: 'Different size' }, { id: 'b', parentId: 'd', name: 'b.jpg', folder: false, create: true, remote: { size: 1024 } }]
      await ui.prompt({ id: 'e', kind: 'exists', transfer: { id: 't', kind: 'download', name: 'images' }, items })
      const before = ui.text()
      const boxes = () => [...document.querySelectorAll<HTMLInputElement>('[role=dialog] input[type=checkbox]')]
      boxes()[1]!.click()
      await ui.wait()
      const partial = boxes().map(b => b.indeterminate ? 'mixed' : b.checked)
      const after = ui.text()
      const list = document.querySelector<HTMLElement>('[role=dialog] [role=treegrid], [role=dialog] [role=grid], [role=dialog] [role=tree]')!
      list.focus()
      await ui.key('End', list)
      await ui.key(' ', list)
      const keyboard = boxes().map(b => b.checked)
      await ui.key(' ', list)
      await ui.press('Continue')
      await ui.prompt({ id: 'e2', kind: 'exists', transfer: { id: 't', kind: 'download', name: 'images' }, items })
      await ui.press('Cancel')
      return { before, partial, after, keyboard, answers: ui.called('prompt.respond') }
    }, { size: '800x560' })
    expect(result.before).toContain('2 of 2 files selected, 3.0 KB')
    expect(result.partial).toEqual(['mixed', false, true])
    expect(result.after).toContain('1 of 2 files selected, 1.0 KB')
    expect(result.keyboard).toEqual([false, false, false])
    expect(result.answers).toEqual([['e', { action: 'overwrite', excluded: ['a'] }], ['e2', { action: 'cancel', excluded: [] }]])
  })
  it('says plainly that the action also applies to files that are not shown', async () => {
    const result = await onPage('prompts', 'exists-incomplete', async () => {
      const file = (id: string, warning?: string) => ({ id, name: id + '.txt', folder: false, create: false, local: { size: 1 }, remote: { size: 1 }, ...(warning && { warning }) })
      await ui.prompt({ id: 'i', kind: 'exists', transfer: { id: 't1', kind: 'download', name: 'photos' }, items: [file('a', 'Not all files are shown. The action applies to the others as well.'), file('b', 'The file is empty')] })
      const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
      return { text: dialog.innerText.replace(/\s+/g, ' '), warnings: [...dialog.querySelectorAll('[role=row] img[alt]')].map(i => i.getAttribute('alt')).filter(Boolean) }
    }, { size: '800x560' })
    expect(result.text).toContain('Not all files are shown. The action applies to the others as well.')
    expect(result.text).toContain('2 of 2 shown files selected')
    // The note is about the list, not about its first file.
    expect(result.warnings).toEqual(['The file is empty'])
  })
  it('remembers the action when the same transfer asks again', async () => {
    const result = await onPage('prompts', 'exists-again', async () => {
      const ask = (id: string, transfer: string) => ui.prompt({ id, kind: 'exists', transfer: { id: transfer, kind: 'download', name: 'photos' }, items: [{ id: 'a', name: 'a.txt', folder: false, create: false }] })
      const action = () => [...document.querySelectorAll('[role=dialog] [role=combobox]')].at(-1)!
      await ask('1', 't1')
      const first = action().textContent
      ;(action() as HTMLElement).focus()
      for (let i = 0; i < 4; i++) await ui.key('ArrowDown', action() as HTMLElement)
      await ui.press('Continue')
      await ask('2', 't1')
      const second = action().textContent
      await ui.press('Cancel')
      await ask('3', 't1')
      const third = action().textContent
      await ui.press('Cancel')
      await ask('4', 't2')
      return { first, second, third, other: action().textContent, answers: ui.called('prompt.respond').map(a => (a[1] as { action: string }).action) }
    }, { size: '800x560' })
    expect(result).toEqual({ first: 'Overwrite existing files', second: 'Skip files that already exist', third: 'Skip files that already exist', other: 'Overwrite existing files', answers: ['skip', 'cancel', 'cancel'] })
  })
  it('switches the synchronisation direction', async () => {
    const result = await onPage('prompts', 'sync', async () => {
      const item = (direction: string) => [{ id: 'a', name: 'a.txt', folder: false, create: false, direction, local: { size: 10 }, remote: { size: 2000 } }]
      await ui.prompt({ id: 's', kind: 'sync', transfer: { id: 't', kind: 'sync', name: 'css' }, items: { download: item('down'), upload: item('up'), mirror: item('none') } })
      const upload = ui.text()
      const combo = document.querySelector<HTMLElement>('[role=dialog] [role=combobox]')!
      combo.focus()
      await ui.key('ArrowUp', combo)
      const download = ui.text()
      await ui.press('Continue')
      return { upload, download, answers: ui.called('prompt.respond') }
    }, { size: '800x560' })
    expect(result.upload).toContain('1 of 1 files selected, 10 B')
    expect(result.download).toContain('1 of 1 files selected, 2.0 KB')
    expect(result.answers).toEqual([['s', { action: 'download', excluded: [] }]])
  })
  it('reports failed files and waits for the web browser', async () => {
    const result = await onPage('prompts', 'oauth', async () => {
      const error = { name: 'BackendError', code: 'access-denied', title: 'Access denied', message: '550 Permission denied', path: '/a.txt', status: 550 }
      const failure = (id: string) => ui.prompt({ id, kind: 'transfer-error', transfer: { id: 't', name: 'images' }, file: 'a.txt', error })
      await failure('f1')
      const text = ui.text()
      await ui.press('Try Again')
      await failure('f2')
      await ui.press('Continue')
      await failure('f3')
      await ui.key('Escape')
      await ui.prompt({ id: 'o1', kind: 'oauth', provider: 'Dropbox', url: 'https://example.net/a' })
      await ui.press('Open Again')
      const waiting = ui.text().includes('Waiting for the login')
      ui.emit('prompt.closed', { id: 'o1' })
      await ui.wait()
      const closed = !ui.text().includes('Waiting for the login')
      await ui.prompt({ id: 'o2', kind: 'oauth', provider: 'Dropbox', url: 'https://example.net/a' })
      await ui.press('Cancel')
      return { text, waiting, closed, opened: ui.called('shell.openExternal'), answers: ui.called('prompt.respond') }
    })
    for (const text of ['Access denied', '550 Permission denied', '/a.txt']) expect(result.text).toContain(text)
    expect(result).toMatchObject({ waiting: true, closed: true, opened: [['https://example.net/a']] })
    expect(result.answers).toEqual([['f1', 'retry'], ['f2', 'continue'], ['f3', 'cancel'], ['o2', { cancel: true }]])
  })
})
