/** Operates the connection dialog and the bookmark window in Electron with the mock bridge. */
import { beforeAll, describe, expect, it } from 'vitest'
import { buildHarness, onPage } from './page.ts'

beforeAll(buildHarness)
const UUID = '00000000-0000-4000-8000-000000000001'

describe.concurrent('connection dialog', () => {
  it('returns the password apart from the host', async () => {
    const { result, hosts } = await onPage('connection', 'connect', async () => {
      const before = ui.enabled('Connect')
      const focused = document.activeElement?.closest('.k-field')?.textContent
      await ui.type('Server:', 'ftp.example.net')
      await ui.type('Username:', 'alice')
      await ui.type('Password:', 'secret')
      await ui.press('Connect')
      return { result: { before, focused, ...JSON.parse(document.getElementById('result')!.textContent!) }, hosts: JSON.stringify(ui.calls.filter(c => c[0] !== 'prefs.all')) }
    })
    expect(result).toMatchObject({ before: false, focused: 'Server:Port:', host: { protocol: 'ftp', hostname: 'ftp.example.net', port: 21, username: 'alice' }, credentials: { username: 'alice', password: 'secret', save: true } })
    expect(JSON.stringify(result.host)).not.toContain('secret')
    expect(hosts).not.toContain('secret')
  })
  it('applies a pasted URL and keeps its password out of the host', async () => {
    const result = await onPage('connection', 'paste', async () => {
      await ui.type('Server:', 'sftp://bob:pa%20ss@www.example.net:2222/srv/www', { commit: false })
      await ui.wait(150)
      const shown = { server: ui.value('Server:'), user: ui.value('Username:'), password: ui.value('Password:') }
      await ui.press('Connect')
      return { shown, ...JSON.parse(document.getElementById('result')!.textContent!), calls: JSON.stringify(ui.calls) }
    })
    expect(result.shown).toEqual({ server: 'www.example.net', user: 'bob', password: 'pa ss' })
    expect(result.host).toMatchObject({ protocol: 'sftp', port: 2222, defaultPath: '/srv/www', username: 'bob' })
    expect(result.credentials.password).toBe('pa ss')
    expect(result.calls).not.toMatch(/pa(%20| )ss/)
  })
  it('connects with Enter, also while a typed URL is pending', async () => {
    const result = await onPage('connection', 'enter', async () => {
      await ui.type('Server:', 'carol@ftp.example.net', { enter: true })
      await ui.wait(100)
      return JSON.parse(document.getElementById('result')!.textContent!)
    })
    expect(result).toMatchObject({ host: { protocol: 'ftp', hostname: 'ftp.example.net', username: 'carol' } })
    expect(result).not.toHaveProperty('credentials')
  })
  it('renders the fields of the protocol', async () => {
    const labels = await onPage('connection', 'fields', async () => {
      await ui.press('More Options >>')
      const ftp = ui.labels()
      return { ftp, saved: ui.called('prefs.set') }
    }, { size: '480x640' })
    expect(labels.ftp).toEqual(['Server:', 'URL:', 'Username:', 'Password:', 'Path:', 'Web URL:', 'Download Folder:', 'Transfer Files:', 'Connect Mode:', 'Encoding:', 'Timezone:'])
    expect(labels.saved).toEqual([['bookmark.toggle.options', 'true']])
  })
  it('renders everything a descriptor can ask for', async () => {
    const result = await onPage('connection', 'all-fields', async () => {
      const flags = Object.fromEntries(['hostname', 'port', 'path', 'username', 'password', 'anonymous', 'identity', 'certificate', 'encoding', 'timezone', 'kerberos', 'role', 'webUrl'].map(f => [`${f}Configurable`, true]))
      ui.handlers['protocols.list'] = async () => [{ id: 'full', name: 'Full', description: 'Full', schemes: ['full'], category: 'server', secure: true, defaultPort: 1, ...flags, ftpModeConfigurable: true, regions: ['eu-1', 'us-1'], usernamePlaceholder: 'Tenant', hostnamePlaceholder: 'host', oauth: {} }]
      ui.emit('protocols.changed', null)
      await ui.wait(150)
      await ui.press('More Options >>')
      return { labels: ui.labels(), text: ui.text(), placeholders: [...document.querySelectorAll('input')].map(i => i.placeholder) }
    }, { size: '480x800', params: { host: { uuid: 'u', protocol: 'full', hostname: '', port: 1 } } })
    expect(result.labels).toEqual(['Server:', 'URL:', 'Username:', 'Password:', 'SSH Private Key:', 'Client Certificate:', 'Path:', 'Web URL:', 'Download Folder:', 'Transfer Files:', 'Connect Mode:', 'Encoding:', 'Timezone:', 'Region:', 'Role ARN:', 'Kerberos Realm:'])
    expect(result.text).toContain('Leave the username empty to log in with your web browser.')
    expect(result.placeholders).toEqual(expect.arrayContaining(['host', 'Tenant']))
  })
  it('lets the user type a region that has a name of its own', async () => {
    const result = await onPage('connection', 'zone', async () => {
      const irods = (region?: string) => ({ id: 'irods', name: 'iRODS', description: 'iRODS', schemes: ['irods'], category: 'server', secure: false, defaultPort: 1247, hostnameConfigurable: true, usernameConfigurable: true, regionLabel: 'Zone', ...(region && { region }) })
      const zone = () => { const field = [...document.querySelectorAll<HTMLElement>('.k-field')].find(f => f.textContent!.startsWith('Zone:')); return field?.querySelector('input') }
      ui.handlers['protocols.list'] = async () => [irods()]
      ui.emit('protocols.changed', null)
      await ui.wait(150)
      await ui.press('More Options >>')
      const plain = zone()!.placeholder
      ui.handlers['protocols.list'] = async () => [irods('profileZone')]
      ui.emit('protocols.changed', null)
      await ui.wait(150)
      const profile = [zone()!.placeholder, zone()!.value]
      await ui.type('Zone:', 'tempZone:demoResc')
      await ui.press('Connect')
      return { plain, profile, ...JSON.parse(document.getElementById('result')!.textContent!) }
    }, { size: '480x700', params: { host: { uuid: 'u', protocol: 'irods', hostname: 'h', port: 1247 } } })
    expect(result).toMatchObject({ plain: 'Default', profile: ['profileZone', ''], host: { region: 'tempZone:demoResc' } })
  })
  it('is quiet about a missing server until something was entered', async () => {
    const result = await onPage('connection', 'quiet', async () => {
      const warning = () => document.querySelector('.ud-alert')?.getAttribute('aria-label') ?? null
      const untouched = warning()
      await ui.type('Username:', 'alice')
      const touched = warning()
      await ui.type('Server:', 'ftp.example.net')
      return { untouched, touched, complete: warning() }
    })
    expect(result).toEqual({ untouched: null, touched: 'Enter the name of the server.', complete: null })
  })
  it('suggests settings of the server and gives way to the user', async () => {
    const result = await onPage('connection', 'suggest', async () => {
      const known: Record<string, unknown> = { one: { username: 'deploy', port: 2222, identityFile: 'C:\\keys\\one' }, two: { username: 'root' } }
      ui.handlers['host.suggest'] = async (h: { hostname: string }) => known[h.hostname] ?? {}
      const state = () => [ui.value('Username:'), (document.querySelector('.ud-port input') as HTMLInputElement).value, ui.text().includes('Suggested by')]
      const combo = document.querySelector<HTMLElement>('[role=combobox]')!
      combo.focus()
      await ui.key('ArrowDown', combo)
      await ui.wait(150)
      await ui.type('Server:', 'one')
      await ui.wait(150)
      const first = state()
      // Another server: what was suggested for the first one goes away again.
      await ui.type('Server:', 'two')
      await ui.wait(150)
      const second = state()
      await ui.type('Username:', 'alice')
      await ui.type('Server:', 'one')
      await ui.wait(150)
      const third = state()
      await ui.press('Connect')
      return { first, second, third, ...JSON.parse(document.getElementById('result')!.textContent!) }
    })
    expect(result).toMatchObject({ first: ['deploy', '2222', true], second: ['root', '22', true], third: ['alice', '2222', true], host: { protocol: 'sftp', hostname: 'one', username: 'alice', port: 2222, identityFile: 'C:\\keys\\one' } })
  })
  it('does not offer to save passwords while the credential store is switched off', async () => {
    const open = (name: string, params: { tab?: string }) => onPage('connection', name, async () => { await ui.wait(300); return ui.text().includes('Save Password') }, { params })
    expect(await open('store-off', { tab: 'no-store' })).toBe(false)
    expect(await open('store-on', {})).toBe(true)
    const vault = (name: string, params: { tab?: string }) => onPage('vault', name, async () => { const label = [...document.querySelectorAll('[role=dialog] label')].find(l => l.textContent === 'Save Password'); return label ? label.querySelector('input')!.checked : null }, { params })
    expect([await vault('vault-off', {}), await vault('vault-save', { tab: 'save' }), await vault('vault-ask', { tab: 'ask' })]).toEqual([null, true, false])
  }, 60_000)
  it('changes the fields together with the protocol', async () => {
    const result = await onPage('connection', 'protocol-at-once', async () => {
      const create = window.duck.engine.call
      window.duck.engine.call = (async (method: string, ...args: unknown[]) => { if (method === 'host.create') await ui.wait(400); return (create as (...a: unknown[]) => Promise<unknown>)(method, ...args) }) as typeof create
      const combo = document.querySelector<HTMLElement>('[role=combobox]')!
      combo.focus()
      await ui.key('ArrowDown', combo)
      const port = document.querySelector<HTMLInputElement>('.ud-port input')!
      const at = port.value
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(port, '2222')
      port.dispatchEvent(new Event('input', { bubbles: true }))
      await ui.wait(600)
      return [at, port.value]
    })
    expect(result).toEqual(['22', '2222'])
  })
  it('hides what an OAuth protocol does not need', async () => {
    const result = await onPage('connection', 'oauth-fields', async () => ({ labels: ui.labels(), text: ui.text(), ready: ui.enabled('Connect'), focus: document.activeElement?.textContent }),
      { params: { host: { uuid: 'u', protocol: 'dropbox', hostname: 'api.dropboxapi.com', port: 443 } } })
    expect(result.labels).toEqual(['Server:', 'URL:'])
    expect(result.text).toContain('You log in with your web browser')
    expect(result.ready).toBe(true)
    // Enter must not hit the Cancel button.
    expect(result.focus).not.toContain('Cancel')
  })
})

describe.concurrent('bookmark window', () => {
  it('saves while typing and stores the password separately', async () => {
    const result = await onPage('bookmark', 'edit', async () => {
      await ui.wait(200)
      const nickname = ui.value('Nickname:')
      await ui.type('Nickname:', 'Renamed', { commit: false })
      await ui.type('Password:', 'secret')
      await ui.wait(600)
      await ui.wait(300)
      const saved = ui.called('bookmarks.save')
      return { nickname, saved, password: ui.called('bookmarks.setPassword'), title: ui.called('window.setTitle').at(-1) }
    }, { params: { bookmarkUuid: UUID } })
    expect(result.nickname).toBe('Example Web Server')
    expect(result.saved).toHaveLength(1)
    expect(result.saved[0]![0]).toMatchObject({ uuid: UUID, nickname: 'Renamed', hostname: 'www.example.net' })
    expect(JSON.stringify(result.saved)).not.toContain('secret')
    expect(result.password).toEqual([[UUID, 'secret']])
    expect(result.title).toEqual(['Bookmark - Renamed'])
  }, 30_000)
  it('stores the password for the login that was just entered, then forgets it', async () => {
    const result = await onPage('bookmark', 'password-order', async () => {
      const order: string[] = []
      let stored = false
      ui.handlers['bookmarks.save'] = async h => { await ui.wait(80); order.push('save ' + h.username); return h }
      ui.handlers['bookmarks.setPassword'] = async (_uuid, password) => { stored = password !== undefined; order.push(password === undefined ? 'delete' : 'password') }
      ui.handlers['bookmarks.hasPassword'] = async () => stored
      await ui.wait(200)
      const placeholder = () => ([...document.querySelectorAll('input')].find(i => i.type === 'password')!).placeholder
      const before = [placeholder(), ui.enabled('Forget')]
      await ui.type('Username:', 'newuser', { commit: false })
      await ui.type('Password:', 'secret')
      await ui.wait(400)
      const after = [ui.value('Password:'), placeholder(), ui.enabled('Forget')]
      await ui.press('Forget')
      await ui.wait(100)
      return { before, after, forgotten: [placeholder(), ui.enabled('Forget')], order }
    }, { params: { bookmarkUuid: UUID } })
    expect(result.order).toEqual(['save newuser', 'password', 'delete'])
    expect(result.before).toEqual(['Not saved', false])
    expect(result.after).toEqual(['', '\u2022'.repeat(8), true])
    expect(result.forgotten).toEqual(['Not saved', false])
  }, 30_000)
  it('sends everything before a closing window is gone, the bookmark before its password', async () => {
    const result = await onPage('bookmark', 'closing', async () => {
      await ui.wait(200)
      const leave = () => {
        const from = ui.calls.length
        window.dispatchEvent(new Event('beforeunload'))
        // Nothing that is sent later would reach the engine.
        return ui.calls.slice(from).map(([method, a, b]) => method === 'bookmarks.save' ? 'save ' + (a as { username?: string }).username : method + ' ' + String(b))
      }
      ui.handlers['bookmarks.save'] = () => new Promise(() => {})
      await ui.type('Username:', 'first', { commit: false })
      await ui.wait(500)
      await ui.type('Username:', 'second', { commit: false })
      await ui.type('Password:', 'secret', { commit: false })
      const typed = leave()
      await ui.type('Username:', 'third', { commit: false })
      // Left the box: the password waits for the bookmark to be saved.
      await ui.type('Password:', 'other')
      return { typed, left: leave() }
    }, { params: { bookmarkUuid: UUID } })
    expect(result).toEqual({ typed: ['save second', 'bookmarks.setPassword secret'], left: ['save third', 'bookmarks.setPassword other'] })
  }, 30_000)
  it('writes a user name once, not with every letter', async () => {
    const saved = await onPage('bookmark', 'one-save', async () => {
      await ui.wait(200)
      for (const name of ['a', 'al', 'ali', 'alic', 'alice']) await ui.type('Username:', name, { commit: false })
      await ui.wait(700)
      return ui.called('bookmarks.save').map(([h]) => (h as { username: string }).username)
    }, { params: { bookmarkUuid: UUID } })
    expect(saved).toEqual(['alice'])
  }, 30_000)
  it('tells when passwords are not saved at all', async () => {
    const text = await onPage('bookmark', 'password-off', async () => {
      await ui.wait(200)
      await ui.type('Password:', 'secret')
      await ui.wait(300)
      return ui.text()
    }, { params: { bookmarkUuid: UUID } })
    expect(text).toContain('The password was not saved.')
  }, 30_000)
  it('never stores a URL that is being typed', async () => {
    const saved = await onPage('bookmark', 'typed-url', async () => {
      await ui.wait(200)
      for (const text of ['ftp', 'ftp:', 'ftp://a', 'ftp://a:secret', 'ftp://a:secret@', 'ftp://a:secret@h.example.net']) { await ui.type('Server:', text, { commit: false }); await ui.wait(450) }
      await ui.type('Server:', 'ftp://a:secret@h.example.net/x')
      await ui.wait(700)
      return ui.called('bookmarks.save')
    }, { params: { bookmarkUuid: UUID } })
    expect(JSON.stringify(saved)).not.toMatch(/secret|ftp:/)
    expect(saved.at(-1)![0]).toMatchObject({ protocol: 'ftp', hostname: 'h.example.net', username: 'a', defaultPath: '/x' })
  }, 30_000)
  it('follows changes from elsewhere and closes with the bookmark', async () => {
    const result = await onPage('bookmark', 'external', async () => {
      await ui.wait(200)
      const [host] = await window.duck.engine.call('bookmarks.list', 'bookmarks')
      await window.duck.engine.call('bookmarks.save', { ...host!, comment: 'From elsewhere', nickname: 'Other' })
      await ui.wait(150)
      const nickname = ui.value('Nickname:')
      await window.duck.engine.call('bookmarks.remove', 'bookmarks', [host!.uuid])
      await ui.wait(150)
      return { nickname, saves: ui.called('bookmarks.save').length, control: ui.called('window.control') }
    }, { params: { bookmarkUuid: UUID } })
    expect(result).toEqual({ nickname: 'Other', saves: 1, control: [['close']] })
  }, 30_000)
  it('is as high as its content', async () => {
    const heights = await onPage('bookmark', 'height', async () => {
      ui.handlers['window.setBounds'] = async ({ height }: { height: number }) => { window.resizeTo(window.outerWidth, height) }
      await ui.wait(300)
      const measure = () => {
        const page = document.querySelector('.k-client > div') as HTMLElement
        return { height: window.innerHeight, slack: page.clientHeight - (page.firstElementChild as HTMLElement).offsetHeight }
      }
      await ui.press('More Options >>')
      await ui.wait(400)
      const unfolded = measure()
      await ui.press('<< Fewer Options')
      await ui.wait(400)
      return { unfolded, folded: measure(), requests: ui.called('window.setBounds') }
    }, { params: { bookmarkUuid: UUID }, size: '440x700' })
    expect(heights.unfolded.height).toBeGreaterThan(heights.folded.height + 200)
    for (const { slack } of [heights.folded, heights.unfolded]) expect(Math.abs(slack)).toBeLessThanOrEqual(1)
    // One request each for opening, unfolding and folding: no flicker while loading.
    expect(heights.requests).toHaveLength(3)
  }, 30_000)
  it('warns when the server cannot be reached', async () => {
    const text = await onPage('bookmark', 'unreachable', async () => {
      ui.handlers['host.reachable'] = async () => ({ reachable: false, reason: 'DNS lookup failed' })
      await ui.wait(200)
      await ui.type('Server:', 'missing.example.net')
      await ui.wait(900)
      await ui.press('DNS lookup failed')
      return ui.text()
    }, { params: { bookmarkUuid: UUID } })
    expect(text).toContain('Check the server name, the port, and your network connection.')
  }, 30_000)
})
