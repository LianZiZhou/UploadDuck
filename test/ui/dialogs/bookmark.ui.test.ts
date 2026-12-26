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
