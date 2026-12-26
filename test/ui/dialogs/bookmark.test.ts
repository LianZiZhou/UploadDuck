import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Host } from '../../../src/core/contracts/index.ts'
import { defineProtocol } from '../../../src/core/session/descriptor.ts'
import { applyUrl, isPastedUrl, isPlainHostname, isUrl, oauthHint, parseLabels, patchHost, problemOf, splitPassword, switchProtocol } from '../../../src/ui/windows/bookmark/draft.ts'
import { createSaver } from '../../../src/ui/windows/bookmark/saver.ts'
import { findDescriptor, MORE_PROTOCOLS, protocolItems, protocolKey } from '../../../src/ui/windows/shared/protocols.ts'

const ftp = defineProtocol({ id: 'ftp', name: 'FTP', description: 'FTP', schemes: ['ftp'], category: 'server', secure: false, defaultPort: 21, anonymousConfigurable: true, timezoneConfigurable: true, encodingConfigurable: true, webUrlConfigurable: true })
const sftp = defineProtocol({ id: 'sftp', name: 'SFTP', description: 'SFTP', schemes: ['sftp'], category: 'server', secure: true, defaultPort: 22, identityConfigurable: true, webUrlConfigurable: true })
const s3 = defineProtocol({ id: 's3', name: 'S3', description: 'S3', schemes: ['s3', 'https'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 's3.amazonaws.com' })
const wasabi = { ...s3, vendor: 'wasabi', description: 'Wasabi', defaultHostname: 's3.wasabisys.com' }
const drive = defineProtocol({ id: 'drive', name: 'Drive', description: 'Drive', schemes: ['drive'], category: 'drive', secure: true, defaultPort: 443, defaultHostname: 'api.example.com', hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false })
const blank = (d: typeof ftp): Host => ({ uuid: 'blank', protocol: d.id, ...(d.vendor && { vendor: d.vendor }), hostname: d.defaultHostname ?? '', port: d.defaultPort })
const host: Host = { uuid: 'u1', protocol: 'ftp', hostname: 'ftp.example.net', port: 21, username: 'alice', nickname: 'Mine', timezone: 'Europe/Zurich', defaultPath: '/pub', comment: 'x' }

describe('host draft', () => {
  it('removes emptied values but keeps the host name member', () => {
    expect(patchHost(host, { nickname: '', comment: undefined, hostname: '' })).toEqual({ uuid: 'u1', protocol: 'ftp', hostname: '', port: 21, username: 'alice', timezone: 'Europe/Zurich', defaultPath: '/pub' })
  })
  it('keeps user input when the protocol changes', () => {
    expect(switchProtocol(host, ftp, sftp, blank(sftp))).toEqual({ uuid: 'u1', protocol: 'sftp', hostname: 'ftp.example.net', port: 22, username: 'alice', nickname: 'Mine', defaultPath: '/pub', comment: 'x' })
    expect(switchProtocol({ ...host, port: 2121 }, ftp, sftp, blank(sftp)).port).toBe(2121)
  })
  it('replaces default host names and fixed settings', () => {
    const amazon = { ...blank(s3), uuid: 'u2', username: 'AKIA' }
    expect(switchProtocol(amazon, s3, wasabi, blank(wasabi))).toEqual({ uuid: 'u2', protocol: 's3', vendor: 'wasabi', hostname: 's3.wasabisys.com', port: 443, username: 'AKIA' })
    expect(switchProtocol({ ...host, port: 2121 }, ftp, drive, blank(drive))).toMatchObject({ hostname: 'api.example.com', port: 443 })
    expect(switchProtocol(host, ftp, drive, blank(drive))).not.toHaveProperty('username')
    expect(switchProtocol({ ...host, anonymous: true, username: 'anonymous' }, ftp, sftp, blank(sftp))).not.toHaveProperty('username')
  })
  it('recognises URLs', () => {
    expect(['ftp://h', 'alice@h', 'h:2121', 'h/path', 'sftp://a@[::1]:22/x'].every(isUrl)).toBe(true)
    expect(['h', '', 'www.example.net', '192.0.2.1'].some(isUrl)).toBe(false)
    expect(isPastedUrl('', 'ftp://ftp.example.net')).toBe(true)
    expect(isPastedUrl('ftp://f', 'ftp://ft')).toBe(false)
    expect(['h', '192.0.2.1', '2001:db8::1', '[::1]'].every(isPlainHostname)).toBe(true)
    expect(['ftp://h', 'a:secret@h', 'h/p', 'h:21'].some(isPlainHostname)).toBe(false)
  })
  it('takes passwords out of URLs', () => {
    expect(splitPassword('ftp://alice:p%40ss@h/x')).toEqual({ url: 'ftp://alice@h/x', password: 'p@ss' })
    expect(splitPassword('ftp://alice:a@b@h')).toEqual({ url: 'ftp://alice@h', password: 'a@b' })
    expect(splitPassword('ftp://alice@h:21/a:b@c')).toEqual({ url: 'ftp://alice@h:21/a:b@c' })
    expect(splitPassword('ftp://h:21/x')).toEqual({ url: 'ftp://h:21/x' })
  })
  it('applies URLs', () => {
    const parsed: Host = { uuid: 'p', protocol: 'sftp', hostname: 'other.example.org', port: 2222, username: 'bob', defaultPath: '/srv' }
    expect(applyUrl(host, ftp, 'sftp://bob@other.example.org:2222/srv', parsed, sftp, blank(sftp))).toEqual({ uuid: 'u1', protocol: 'sftp', hostname: 'other.example.org', port: 2222, username: 'bob', nickname: 'Mine', defaultPath: '/srv', comment: 'x' })
    // No scheme: the parser assumed the default protocol, which must not replace the chosen one.
    expect(applyUrl({ ...host, protocol: 'sftp', port: 22 }, sftp, 'other.example.org/srv', { ...parsed, protocol: 'ftp', port: 21 }, ftp, blank(ftp))).toMatchObject({ protocol: 'sftp', port: 22, username: 'alice', defaultPath: '/srv' })
    // An https endpoint pasted into an S3 bookmark stays S3.
    expect(applyUrl(blank(s3), s3, 'https://minio.example.net:9000', { ...parsed, protocol: 'davs' }, sftp, blank(sftp))).toMatchObject({ protocol: 's3', hostname: 'other.example.org', port: 9000 })
  })
  it('explains what is missing', () => {
    expect(problemOf(host, ftp)).toBeUndefined()
    expect(problemOf({ ...host, hostname: '' }, ftp)).toBeDefined()
    expect(problemOf({ ...host, hostname: 'a b' }, ftp)).toBeDefined()
    expect(problemOf({ ...host, port: 0 }, ftp)).toBeDefined()
    expect(problemOf(blank(drive), drive)).toBeUndefined()
  })
  it('describes the browser login from the descriptor', () => {
    const oauth = { authorizationUrl: '', tokenUrl: '', scopes: [], redirectUri: '' }
    expect(oauthHint(ftp)).toBeUndefined()
    expect(oauthHint({ ...ftp, oauth })).toContain('username empty')
    expect(oauthHint({ ...drive, oauth, passwordConfigurable: false, identityConfigurable: true })).toContain('private key')
    expect(oauthHint({ ...drive, oauth, usernameConfigurable: true, passwordConfigurable: false })).toBe('You log in with your web browser when connecting.')
  })
  it('splits labels', () => { expect(parseLabels(' Work, Home ,,Work')).toEqual(['Work', 'Home']); expect(parseLabels(' , ')).toBeUndefined() })
})

describe('protocol list', () => {
  it('groups by category and ends with more options', () => {
    expect(protocolItems([drive, s3, wasabi, ftp]).map(i => i.separator ? '-' : i.value)).toEqual(['ftp', '-', 's3', 's3/wasabi', '-', 'drive', '-', MORE_PROTOCOLS])
  })
  it('falls back to the plain protocol', () => {
    expect(findDescriptor([ftp, s3, wasabi], { protocol: 's3', vendor: 'wasabi' })).toBe(wasabi)
    expect(findDescriptor([ftp, s3, wasabi], { protocol: 's3', vendor: 'removed' })).toBe(s3)
    expect(protocolKey(wasabi)).toBe('s3/wasabi')
  })
})

describe('saver', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  it('saves the last value after a pause', async () => {
    const save = vi.fn(async () => {})
    const saver = createSaver<number>(save, () => {})
    saver.schedule(1); saver.schedule(2)
    expect(saver.busy).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(save.mock.calls).toEqual([[2]])
    expect(saver.busy).toBe(false)
  })
  it('sends the last value at once when the window closes, even during another write', async () => {
    const sent: number[] = []
    const saver = createSaver<number>(v => { sent.push(v); return new Promise(() => {}) }, () => {})
    saver.schedule(1); void saver.flush()
    await vi.advanceTimersByTimeAsync(0)
    saver.schedule(2)
    saver.leave()
    expect(sent).toEqual([1, 2])
    await vi.advanceTimersByTimeAsync(1000)
    expect(sent).toEqual([1, 2])
  })
  it('flushes in order and survives failures', async () => {
    const order: number[] = []
    const failed = vi.fn()
    const saver = createSaver<number>(async v => { if (v === 1) throw new Error('disk'); order.push(v) }, failed)
    saver.schedule(1); void saver.flush(); saver.schedule(2)
    await saver.flush()
    expect(order).toEqual([2])
    expect(failed).toHaveBeenCalledOnce()
  })
})
