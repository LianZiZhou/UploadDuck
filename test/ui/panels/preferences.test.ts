import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, test, vi } from 'vitest'
import { builtinDescriptors } from '../../../src/protocols/index.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'
import { AUTOMATIC, ENUMS, VALIDATORS, describeKey, hasDescription, isSecret, kindOf, validatorOf } from '../../../src/ui/windows/preferences/catalogue.ts'
import { oauthProviders, redirectAddress, registrationFor } from '../../../src/ui/windows/preferences/oauth.ts'
import { filterKeys } from '../../../src/ui/windows/preferences/pages/Advanced.tsx'
import { filterProfiles } from '../../../src/ui/windows/preferences/pages/Profiles.tsx'
import { languageName } from '../../../src/ui/windows/preferences/pages/System.tsx'
import { loadPrefStore } from '../../../src/ui/windows/preferences/store.ts'
import { byteList, decimal, email, integer, octal, pattern, proxyUrl, regex } from '../../../src/ui/windows/preferences/validate.ts'
import type { ProfileEntry, ProtocolDescriptor } from '../../../src/core/contracts/index.ts'
import { fakeEngine } from './engine.ts'

const settle = () => new Promise(r => setTimeout(r, 5))

describe('preference store', () => {
  test('merges defaults and marks changed keys', async () => {
    const store = await loadPrefStore(fakeEngine({ 'prefs.all': async () => ({ ...DEFAULTS, 'connection.retry': '3', 'my.hidden.option': 'yes' }) }), () => {})
    expect(store.get('connection.retry')).toBe('3')
    expect(store.modified('connection.retry')).toBe(true)
    expect(store.modified('connection.timeout.seconds')).toBe(false)
    expect(store.keys()).toContain('my.hidden.option')
  })

  test('applies changes at once and removes values equal to the default', async () => {
    const engine = fakeEngine({ 'prefs.all': async () => ({}) })
    const store = await loadPrefStore(engine, () => {})
    store.set('connection.retry', '7')
    expect(store.get('connection.retry')).toBe('7')
    store.set('connection.retry', DEFAULTS['connection.retry']!)
    store.set('dropbox.oauth.clientid', 'abc')
    store.set('dropbox.oauth.clientid', '')
    await settle()
    expect(engine.calls.slice(1)).toEqual([['prefs.set', 'connection.retry', '7'], ['prefs.set', 'connection.retry', undefined], ['prefs.set', 'dropbox.oauth.clientid', 'abc'], ['prefs.set', 'dropbox.oauth.clientid', undefined]])
    expect(store.modified('connection.retry')).toBe(false)
    expect(store.keys()).not.toContain('dropbox.oauth.clientid')
  })

  test('late echoes do not undo newer input', async () => {
    const answers: (() => void)[] = []
    const engine = fakeEngine({ 'prefs.all': async () => ({}), 'prefs.set': (key, value) => new Promise(r => { answers.push(() => { engine.emit('prefs.changed', { key, ...(value !== undefined && { value }) }); r() }) }) })
    const store = await loadPrefStore(engine, () => {})
    for (const v of ['a', 'ab', 'abc']) store.set('connection.login.name', v)
    answers[0]!()
    await settle()
    expect(store.get('connection.login.name')).toBe('abc')
    answers[1]!(); answers[2]!()
    await settle()
    expect(store.get('connection.login.name')).toBe('abc')
  })

  test('shows the stored value again when saving fails', async () => {
    const failure = new Error('disk full')
    const onError = vi.fn()
    const store = await loadPrefStore(fakeEngine({ 'prefs.all': async () => ({ 'connection.retry': '3' }), 'prefs.set': async () => { throw failure } }), onError)
    store.set('connection.retry', '9')
    await settle()
    expect(onError).toHaveBeenCalledWith(failure)
    expect(store.get('connection.retry')).toBe('3')
  })

  test('follows changes of other windows and resets the bound keys', async () => {
    const engine = fakeEngine({ 'prefs.all': async () => ({}) })
    const store = await loadPrefStore(engine, () => {})
    engine.emit('prefs.changed', { key: 'browser.showHidden', value: 'true' })
    engine.emit('prefs.changed', { key: 'connection.retry', value: '5' })
    expect(store.get('browser.showHidden')).toBe('true')
    const release = store.bind('browser.showHidden')
    store.reset(store.bound())
    expect(store.modified('browser.showHidden')).toBe(false)
    expect(store.get('connection.retry')).toBe('5')
    release()
    expect(store.bound()).toEqual([])
    store.close()
    expect(engine.listening()).toBe(0)
  })
})

describe('catalogue', () => {
  test('contains only existing keys and accepts every default', () => {
    for (const key of [...Object.keys(ENUMS), ...Object.keys(VALIDATORS)]) expect(key in DEFAULTS || AUTOMATIC.includes(key), key).toBe(true)
    for (const [key, value] of Object.entries(DEFAULTS)) expect(validatorOf(key)?.(value), key).toBeUndefined()
  })
  test('describes every option', () => {
    expect([...Object.keys(DEFAULTS), ...AUTOMATIC].filter(k => !hasDescription(k))).toEqual([])
  })
  test('offers options that are automatic unless they are set', async () => {
    const engine = fakeEngine({ 'prefs.all': async () => ({}) })
    const store = await loadPrefStore(engine, () => {})
    for (const key of AUTOMATIC) {
      expect(DEFAULTS, key).not.toHaveProperty([key])
      expect(store.keys()).toContain(key)
      expect(validatorOf(key)?.(''), key).toBeUndefined()
      // Without a value the protocol decides; an empty one would count as a value.
      store.set(key, '')
      expect(store.modified(key), key).toBe(false)
    }
    expect(ENUMS['ftp.tls.implicit']).toEqual(['', 'true', 'false'])
    expect(validatorOf('ftp.tls.implicit')!('maybe')).toBeTruthy()
    expect(validatorOf('s3.upload.multipart.parts')!('0')).toBeTruthy()
    expect(validatorOf('s3.upload.multipart.parts')!('1000')).toBeUndefined()
  })
  test('refuses values that the code cannot use', () => {
    const refused: [string, string][] = [['sftp.read.maxunconfirmed', '0'], ['storegate.lock.hours', '-1'], ['openstack.upload.largeobject.size', '10'], ['http.credentials.encoding', 'UTF-9'], ['browser.appearance.scheme', 'xp'], ['s3.glacier.restore.expiration.days', '0'], ['dracoon.upload.multipart.chunksize', '1024'], ['connection.pool.idle.seconds', '-5']]
    for (const [key, value] of refused) expect(validatorOf(key)?.(value), key).toBeTruthy()
  })
  test('pages are bound to existing keys only', () => {
    const pages = 'src/ui/windows/preferences/pages/'
    const source = readdirSync(pages).map(f => readFileSync(pages + f, 'utf8')).join('\n')
    const literal = [...source.matchAll(/(?: k="|useFlag\('|usePref\(')([^"']+)/g)].map(m => m[1]!)
    const templates = [...source.matchAll(/k=\{`\$\{key\}\.([^`]+)`\}/g)].map(m => m[1]!)
    expect(literal.length).toBeGreaterThan(60)
    expect(templates.length).toBeGreaterThan(6)
    for (const key of literal) expect(DEFAULTS, key).toHaveProperty([key])
    for (const rest of templates) for (const direction of ['download', 'upload']) {
      expect([`queue.${direction}.${rest}`, `queue.${direction}.permissions.${rest}`].some(k => k in DEFAULTS), rest).toBe(true)
    }
  })
  test('uncatalogued keys are plain text', () => {
    expect(kindOf('some.hidden.option')).toBe('text')
    expect(validatorOf('some.hidden.option')).toBeUndefined()
    expect(describeKey('some.hidden.option')).toBe('')
    expect(hasDescription('constructor')).toBe(false)
  })
  test('kinds', () => {
    expect(['browser.serialize', 'connection.retry', 'update.feed', 'browser.duplicate.format'].map(kindOf)).toEqual(['boolean', 'number', 'choice', 'text'])
    expect(isSecret('dropbox.oauth.clientsecret')).toBe(true)
  })
})

describe('validation', () => {
  const ok = (v: (x: string) => string | undefined, ...texts: string[]) => texts.map(x => v(x) === undefined)
  test.each([
    ['integer', integer(1, 10), ['1', '10'], ['0', '11', '', '1.5', 'x']],
    ['decimal', decimal(0, 1), ['0.2', '1'], ['1.1', '.', '']],
    ['octal', octal, ['644', '0755'], ['64', '888', 'rwx']],
    ['regex', regex, ['.*\\.html', ''], ['(', '[']],
    ['email', email, ['a@b'], ['a', 'a b@c']],
    ['pattern', pattern('{0}', '{1}'), ['{0}-{1}'], ['{0}', 'a/{0}{1}']],
    ['byteList', byteList, ['1024, 2048'], ['', '1,,2', '-1']],
    ['proxyUrl', proxyUrl, ['', 'http://host:8080', 'socks5://user@host:1080', 'https://[::1]:3128/'], ['host:8080', 'ftp://host', 'http://', 'http://user:secret@host', 'http://host/path']],
  ] as const)('%s', (_name, validate, good, bad) => {
    expect(ok(validate, ...good)).toEqual(good.map(() => true))
    expect(ok(validate, ...bad)).toEqual(bad.map(() => false))
  })
})

describe('lists', () => {
  test('options are found by key, value and description, secrets not by value', () => {
    const values: Record<string, string> = { 'a.timeout': '30', 'connection.retry': '1', 'x.oauth.clientsecret': 'hunter2' }
    const store = { keys: () => Object.keys(values), get: (k: string) => values[k]!, modified: (k: string) => k === 'a.timeout' }
    expect(filterKeys(store, 'networking', false)).toEqual(['connection.retry'])
    expect(filterKeys(store, '30', false)).toEqual(['a.timeout'])
    expect(filterKeys(store, 'hunter2', false)).toEqual([])
    expect(filterKeys(store, '', true)).toEqual(['a.timeout'])
  })
  const profile = (description: string, enabled: boolean, x: Partial<ProtocolDescriptor> = {}): ProfileEntry => ({ id: description, enabled, origin: 'registry', installed: enabled, locked: false, descriptor: { id: 's3', name: 'S3', description, ...x } as ProtocolDescriptor })
  test('profiles: enabled first, search in name and server', () => {
    const all = [profile('Wasabi', false, { defaultHostname: 's3.wasabisys.com' }), profile('Amazon S3', false), profile('MinIO', true)]
    expect(filterProfiles(all, '').map(p => p.id)).toEqual(['MinIO', 'Amazon S3', 'Wasabi'])
    expect(filterProfiles(all, 'wasabisys').map(p => p.id)).toEqual(['Wasabi'])
  })
  test('OAuth: keys as read by the OAuth service', () => {
    const oauth = { authorizationUrl: '', tokenUrl: '', scopes: [], redirectUri: '' }
    const list = [{ id: 'googledrive', vendor: 'mine', description: 'My Drive', oauth: { ...oauth, clientId: 'x' } }, { id: 'ftp', description: 'FTP' }, { id: 'box', description: 'Box', oauth }] as ProtocolDescriptor[]
    expect(oauthProviders(list, () => '').map(p => [p.key, p.clientId, p.clientSecret, p.fixed])).toEqual([
      ['box', 'box.oauth.clientid', 'box.oauth.clientsecret', false],
      ['googledrive/mine', 'googledrive-mine.oauth.clientid', 'googledrive-mine.oauth.clientsecret', true],
    ])
  })
  test('OAuth: every built-in provider has instructions and an address to register', () => {
    const general = registrationFor({ id: 'unknown' })
    for (const { descriptor } of oauthProviders(builtinDescriptors, () => '')) {
      expect(registrationFor(descriptor), descriptor.description).not.toBe(general)
      expect(redirectAddress(descriptor.oauth!.redirectUri).address).not.toMatch(/:0(\/|$)/)
    }
    expect(redirectAddress('http://localhost:0/callback')).toEqual({ address: 'http://localhost/callback', port: 'any' })
    expect(redirectAddress('http://127.0.0.1:0/')).toEqual({ address: 'http://127.0.0.1/', port: 'any' })
    expect(redirectAddress('http://localhost:38927/callback')).toEqual({ address: 'http://localhost:38927/callback', port: 'fixed' })
    expect(redirectAddress('x-uploadduck-action:oauth')).toEqual({ address: 'x-uploadduck-action:oauth', port: undefined })
  })
  test('languages are shown in their own words', () => {
    expect(['de', 'fr', 'ja', 'en'].map(languageName)).toEqual(['Deutsch', 'Français', '日本語', 'English'])
  })
})
