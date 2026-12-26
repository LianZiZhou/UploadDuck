/** In-memory bridge with realistic sample data. Used when the page runs without Electron's preload script. */
import type { BrowserState, Capabilities, DuckBridge, EngineEvents, EngineMethods, RpcClient, ShellEvents, ShellMethods, WindowKind } from '../../shared/api.ts'
import type { Host, ProtocolDescriptor, RemoteItem, TransferSnapshot } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'
import { dirname, joinPath, makeItem, refOf } from '../../core/util/paths.ts'
import { DEFAULTS } from '../../shared/defaults.ts'

type Handlers<M> = { [K in keyof M]?: M[K] }
const DAY = 86_400_000
const T0 = Date.UTC(2026, 5, 1, 9, 30)

export const sampleProtocols: ProtocolDescriptor[] = [
  defineProtocol({ id: 'ftp', name: 'FTP', description: 'FTP (File Transfer Protocol)', schemes: ['ftp'], category: 'server', secure: false, defaultPort: 21, anonymousConfigurable: true, encodingConfigurable: true, timezoneConfigurable: true, ftpModeConfigurable: true, webUrlConfigurable: true }),
  defineProtocol({ id: 'sftp', name: 'SFTP', description: 'SFTP (SSH File Transfer Protocol)', schemes: ['sftp'], category: 'server', secure: true, defaultPort: 22, identityConfigurable: true, webUrlConfigurable: true, encodingConfigurable: true }),
  defineProtocol({ id: 'davs', name: 'WebDAV (HTTPS)', description: 'WebDAV (HTTPS)', schemes: ['davs', 'https'], category: 'server', secure: true, defaultPort: 443, certificateConfigurable: true, anonymousConfigurable: true, webUrlConfigurable: true }),
  defineProtocol({ id: 's3', name: 'S3', description: 'Amazon S3', schemes: ['s3'], category: 'storage', secure: true, defaultPort: 443, defaultHostname: 's3.amazonaws.com', usernamePlaceholder: 'Access Key ID', passwordPlaceholder: 'Secret Access Key', volumesAtRoot: true }),
  defineProtocol({ id: 'dropbox', name: 'Dropbox', description: 'Dropbox', schemes: ['dropbox'], category: 'drive', secure: true, defaultPort: 443, defaultHostname: 'api.dropboxapi.com', hostnameConfigurable: false, portConfigurable: false, passwordConfigurable: false, usernameConfigurable: false, caseSensitive: false, oauth: { authorizationUrl: 'https://example.net/a', tokenUrl: 'https://example.net/t', scopes: [], redirectUri: 'http://127.0.0.1:0/callback' } }),
]
const host = (n: number, h: Partial<Host> & Pick<Host, 'protocol' | 'hostname' | 'port'>): Host => ({ uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ...h })
export const sampleHosts: Host[] = [
  host(1, { protocol: 'sftp', hostname: 'www.example.net', port: 22, username: 'webmaster', nickname: 'Example Web Server', defaultPath: '/home/webmaster/public_html', comment: 'Production', lastAccessed: T0 }),
  host(2, { protocol: 'ftp', hostname: 'ftp.example.org', port: 21, anonymous: true, username: 'anonymous', nickname: 'Public Mirror' }),
  host(3, { protocol: 's3', hostname: 's3.amazonaws.com', port: 443, username: 'AKIAIOSFODNN7EXAMPLE', nickname: 'Backups', labels: ['Work'] }),
  host(4, { protocol: 'davs', hostname: 'cloud.example.com', port: 443, username: 'alice', nickname: '云盘 (WebDAV)' }),
]
const f = (path: string, size: number, day = 0, extra = {}) => makeItem(path, 'file', { size, modified: T0 - day * DAY, mode: 0o644, owner: 'webmaster', group: 'users', ...extra })
const d = (path: string, day = 0) => makeItem(path, 'directory', { modified: T0 - day * DAY, mode: 0o755, owner: 'webmaster', group: 'users' })
const HOME = '/home/webmaster/public_html'
export const sampleItems: RemoteItem[] = [
  d(`${HOME}/images`, 3), d(`${HOME}/downloads`, 12), d(`${HOME}/css`, 40), d(`${HOME}/images/thumbs`, 5),
  f(`${HOME}/index.html`, 14_231, 1), f(`${HOME}/about.html`, 8_120, 30), f(`${HOME}/robots.txt`, 64, 400), f(`${HOME}/.htaccess`, 312, 90), f(`${HOME}/年度报告.docx`, 482_113, 7),
  f(`${HOME}/downloads/setup.exe`, 48_231_424, 12), f(`${HOME}/downloads/readme.txt`, 2_048, 12), f(`${HOME}/css/style.css`, 21_830, 40),
  ...Array.from({ length: 24 }, (_, i) => f(`${HOME}/images/photo-${String(i + 1).padStart(2, '0')}.jpg`, 180_000 + i * 7_331, i)),
  makeItem(`${HOME}/latest`, 'symlink', { modified: T0, mode: 0o777 }, { linkTarget: 'downloads', linkTargetType: 'directory' }),
]
const yes = { write: true, mkdir: true, touch: true, move: true, copy: true, delete: true, trash: false, symlink: true, permissions: true, owner: true, group: true, timestamps: true, acl: true, metadata: true, storageClass: true, encryption: true, location: true, versions: true, revert: true, versioningConfig: true, lifecycle: true, logging: true, transferAcceleration: true, serverSearch: false, quota: true, shareDownload: true, shareUpload: true, sharePassword: true, shareSearch: false, command: true, restore: true, cdn: true }
export const sampleCapabilities: Capabilities = { ...yes, archive: ['tar', 'tar.gz', 'tar.bz2', 'zip'], regions: [{ id: 'us-east-1', label: 'US East (Northern Virginia)' }, { id: 'eu-central-1', label: 'EU (Frankfurt)' }], defaultRegion: 'us-east-1' }
const transfer = (id: string, t: Partial<TransferSnapshot>): TransferSnapshot => ({ id, kind: 'download', name: 'photo.jpg', state: 'running', host: sampleHosts[0]!, roots: [{ remote: { path: `${HOME}/images`, type: 'directory' }, local: 'C:\\Users\\alice\\Downloads\\images' }], transferred: 0, files: { done: 0, failed: 0, skipped: 0, total: 1 }, speed: 0, createdAt: T0, ...t })
export const sampleTransfers: TransferSnapshot[] = [
  transfer('t1', { name: 'images', message: 'Downloading {0}', currentFile: 'photo-07.jpg', transferred: 1_830_112, size: 5_120_400, speed: 412_300, remaining: 8, files: { done: 6, failed: 0, skipped: 0, total: 24 } }),
  transfer('t2', { kind: 'upload', name: 'setup.exe', state: 'queued', message: 'Maximum allowed connections exceeded. Waiting…', size: 48_231_424 }),
  transfer('t3', { kind: 'sync', name: 'css', state: 'complete', message: 'Synchronization complete', transferred: 21_830, size: 21_830, finishedAt: T0, files: { done: 3, failed: 0, skipped: 9, total: 12 } }),
  transfer('t4', { kind: 'upload', name: 'backup.zip', state: 'failed', message: 'Transfer incomplete', transferred: 9_000_000, size: 100_000_000, error: { name: 'BackendError', code: 'quota-exceeded', title: 'Insufficient disk space', message: '552 Quota exceeded' } }),
]

function client<M, E>(handlers: Handlers<M>): RpcClient<M, E> & { emit<K extends keyof E>(event: K, payload: E[K]): void } {
  const listeners = new Map<keyof E, Set<(p: any) => void>>()
  return {
    call: (async (method: keyof M, ...args: unknown[]) => {
      const fn = handlers[method] as ((...a: unknown[]) => Promise<unknown>) | undefined
      if (!fn) throw new BackendError('unsupported', `Mock has no handler for ${String(method)}`)
      return structuredClone(await fn(...args))
    }) as never,
    on(event, listener) { let s = listeners.get(event); if (!s) listeners.set(event, s = new Set()); s.add(listener); return () => { s.delete(listener) } },
    emit(event, payload) { for (const l of [...(listeners.get(event) ?? [])]) l(payload) },
  }
}

export type MockBridge = DuckBridge & { engine: { emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K]): void }; shell: { emit<K extends keyof ShellEvents>(event: K, payload: ShellEvents[K]): void } }

/** `overrides` replace or add handlers; the page exposes the result as `window.duck` (use `window.duck.engine.emit(...)` in --run scripts). */
export function createMockBridge(overrides: { engine?: Handlers<EngineMethods>; shell?: Handlers<ShellMethods> } = {}): MockBridge {
  const query = new URLSearchParams(location.search)
  const items = structuredClone(sampleItems)
  let hosts = structuredClone(sampleHosts)
  const prefs: Record<string, string> = {}
  const state = (id: string, h: Host): BrowserState => ({ id, host: h, descriptor: sampleProtocols.find(p => p.id === h.protocol) ?? sampleProtocols[1]!, home: { path: HOME, type: 'directory' }, workdir: { path: h.defaultPath ?? HOME, type: 'directory' }, capabilities: sampleCapabilities, secure: h.protocol !== 'ftp' })
  const states = new Map<string, BrowserState>([['mock', state('mock', hosts[0]!)]])
  const engine: ReturnType<typeof client<EngineMethods, EngineEvents>> = client<EngineMethods, EngineEvents>({
    'protocols.list': async () => sampleProtocols,
    'profiles.list': async () => sampleProtocols.map(p => ({ id: p.id, descriptor: p, enabled: true, origin: 'default' as const, installed: true, locked: p.id === 'ftp' })),
    'profiles.setEnabled': async () => {},
    'host.parse': async input => { const m = /^(?:(\w+):\/\/)?(?:([^@]+)@)?([^/:]+)(?::(\d+))?(\/.*)?$/.exec(input); const p = sampleProtocols.find(x => x.schemes.includes(m?.[1] ?? 'ftp')) ?? sampleProtocols[0]!; return { uuid: crypto.randomUUID(), protocol: p.id, hostname: m?.[3] ?? input, port: Number(m?.[4]) || p.defaultPort, ...(m?.[2] && { username: m[2] }), ...(m?.[5] && { defaultPath: m[5] }) } },
    'host.create': async (protocol) => { const p = sampleProtocols.find(x => x.id === protocol) ?? sampleProtocols[0]!; return { uuid: crypto.randomUUID(), protocol: p.id, hostname: p.defaultHostname ?? '', port: p.defaultPort } },
    'host.url': async (h, path) => `${h.protocol}://${h.username ? h.username + '@' : ''}${h.hostname}${path ?? h.defaultPath ?? ''}`,
    'host.reachable': async () => ({ reachable: true }),
    'bookmarks.list': async source => source === 'bookmarks' ? hosts : source === 'history' ? hosts.slice(0, 2) : [],
    'bookmarks.save': async h => { hosts = hosts.some(x => x.uuid === h.uuid) ? hosts.map(x => x.uuid === h.uuid ? h : x) : [...hosts, h]; engine.emit('bookmarks.changed', { source: 'bookmarks' }); return h },
    'bookmarks.remove': async (_s, ids) => { hosts = hosts.filter(h => !ids.includes(h.uuid)); engine.emit('bookmarks.changed', { source: 'bookmarks' }) },
    'bookmarks.reorder': async ids => { hosts = ids.map(id => hosts.find(h => h.uuid === id)!).filter(Boolean) },
    'bookmarks.sort': async by => { hosts = [...hosts].sort((a, b) => String(a[by] ?? '').localeCompare(String(b[by] ?? ''))); engine.emit('bookmarks.changed', { source: 'bookmarks' }) },
    'bookmarks.importers': async () => [{ id: 'filezilla', name: 'FileZilla', path: 'C:\\Users\\alice\\AppData\\Roaming\\FileZilla\\sitemanager.xml', found: true }, { id: 'winscp', name: 'WinSCP', found: false }], 'host.suggest': async () => ({}), 'bookmarks.hasPassword': async () => false, 'bookmarks.favicon': async () => undefined, 'bookmarks.importFrom': async () => ({ added: [], skipped: [{ name: 'Old server', reason: 'The protocol “hsftp” is not supported' }] }),
    'bookmarks.setPassword': async () => {},
    'browser.connect': async (id, h) => { await new Promise(r => setTimeout(r, 150)); const s = state(id, h); states.set(id, s); engine.emit('browser.state', s); return s },
    'browser.disconnect': async id => { states.delete(id); engine.emit('browser.closed', { browser: id }) },
    'browser.state': async id => states.get(id),
    'browser.list': async (_b, dir) => items.filter(i => dirname(i.path) === dir.path),
    'browser.setWorkdir': async (id, dir) => { const s = states.get(id); if (s) s.workdir = dir },
    'browser.resolve': async (_b, path) => { const i = items.find(x => x.path === path); if (!i) throw new BackendError('not-found', undefined, { path }); return i },
    'browser.stop': async () => {}, 'browser.setEncoding': async () => {}, 'browser.quota': async () => ({ used: 3.2e9, available: 7.8e9 }),
    'browser.search': async (_b, dir, q) => items.filter(i => i.path.startsWith(dir.path) && i.name.toLowerCase().includes(q.toLowerCase())),
    'browser.command': async (b, c) => { for (const line of [`$ ${c}`, 'Linux www 6.8.0 x86_64', 'uptime 41 days']) engine.emit('command.output', { browser: b, line }) },
    'files.mkdir': async (_b, parent, name) => { const i = d(joinPath(parent.path, name)); items.push(i); return i },
    'files.touch': async (_b, parent, name) => { const i = f(joinPath(parent.path, name), 0); items.push(i); return i },
    'files.rename': async (_b, item, name) => { const i = items.find(x => x.path === item.path)!; i.path = joinPath(dirname(i.path), name); i.name = name; return i },
    'files.delete': async (b, refs) => { for (const r of refs) { const n = items.findIndex(x => x.path === r.path); if (n >= 0) items.splice(n, 1) } engine.emit('browser.reload', { browser: b, directories: refs.map(r => dirname(r.path)) }) },
    'files.move': async () => [], 'files.copy': async () => [], 'files.size': async () => ({ size: 5_120_400, files: 24 }),
    'files.urls': async i => [{ kind: 'provider', url: `sftp://webmaster@www.example.net${(i as unknown as RemoteItem).path ?? ''}`, label: 'SFTP URL' }, { kind: 'web', url: 'http://www.example.net/index.html', label: 'HTTP URL' }, { kind: 'signed', url: 'https://example.net/x?sig=1', label: 'Pre-Signed URL (expires in 24 hours)', expires: T0 + DAY }],
    'files.shareRecipients': async () => [], 'files.share': async () => ({ kind: 'share', url: 'https://example.net/s/abc123', label: 'Share link' }),
    'editor.list': async () => [{ id: 'notepad', name: 'Notepad', path: 'C:\\Windows\\notepad.exe' }, { id: 'vscode', name: 'Visual Studio Code', path: 'C:\\code.exe' }], 'editor.open': async () => {},
    'info.read': async (_b, refs) => ({
      items: refs.map(r => items.find(i => i.path === r.path) ?? makeItem(r.path, r.type)),
      acl: { value: { entries: [{ kind: 'canonicalUser', identifier: '79a59df900b949e55d96a1e698fbacedfd6e09d98eacf8f8d5218e7cd47ef2be', displayName: 'owner', role: 'FULL_CONTROL' }, { kind: 'group', identifier: 'http://acs.amazonaws.com/groups/global/AllUsers', displayName: 'Everyone', role: 'READ' }] }, roles: ['FULL_CONTROL', 'READ', 'WRITE', 'READ_ACP', 'WRITE_ACP'], grantees: [{ kind: 'canonicalUser', label: 'Canonical User ID', placeholder: 'Canonical User ID' }, { kind: 'email', label: 'Amazon Customer Email Address', placeholder: 'user@example.net' }, { kind: 'group', label: 'Everyone', identifier: 'http://acs.amazonaws.com/groups/global/AllUsers' }] },
      metadata: { value: { 'Content-Type': 'text/html', 'Cache-Control': 'public,max-age=3600' }, suggestions: ['Content-Type', 'Cache-Control', 'Content-Disposition', 'Content-Encoding', 'Expires'] },
      versions: { items: [1, 2, 3].map(n => f(`${HOME}/index.html`, 14_000 - n * 211, n * 9, { previousVersion: true })).map((i, n) => ({ ...i, versionId: `v${3 - n}` })), revert: true, delete: true },
      storageClass: { value: 'STANDARD', options: ['STANDARD', 'STANDARD_IA', 'GLACIER', 'DEEP_ARCHIVE'].map(id => ({ id, label: id })) },
      encryption: { value: { algorithm: 'AES256' }, options: [{ algorithm: 'none', label: 'None' }, { algorithm: 'AES256', label: 'SSE-S3 (AES-256)' }, { algorithm: 'aws:kms', label: 'SSE-KMS (Default)' }] },
      location: 'us-east-1', versioning: { enabled: true, mfaDelete: false }, lifecycle: { value: { transitionDays: 30, transitionClass: 'GLACIER' }, transitionClasses: [{ id: 'GLACIER', label: 'Glacier' }] },
      logging: { value: { enabled: false }, targets: ['logs-bucket'] }, transferAcceleration: false,
      cdn: { name: 'Amazon CloudFront', methods: ['download', 'streaming', 'custom', 'website', 'website-cdn'], distribution: { method: 'download', enabled: true, status: 'Deployed', origin: 'bucket.s3.amazonaws.com', url: 'https://d111111abcdef8.cloudfront.net', cnames: ['cdn.example.net'], indexDocument: 'index.html', logging: { enabled: false } }, supports: { index: true, cname: true, logging: true, analytics: false, purge: true } },
      checksum: { algorithm: 'md5', hash: '9e107d9d372bb6826bd81d3542a419d6' },
      urls: [{ kind: 'web', url: 'http://www.example.net/index.html', label: 'HTTP URL' }, { kind: 'signed', url: 'https://bucket.s3.amazonaws.com/index.html?X-Amz-Expires=86400', label: 'Pre-Signed URL (expires in 24 hours)', expires: T0 + DAY }],
    }),
    'info.readCdn': async (_b, _i, method) => ({ method, enabled: false, status: 'Disabled', cnames: [] }), 'info.setOwner': async () => {}, 'info.setTimestamp': async () => {},
    'files.revert': async () => {}, 'files.preview': async () => 'C:\\Temp\\index.html',
    'info.setPermissions': async () => {}, 'info.setAcl': async () => {}, 'info.setMetadata': async () => {}, 'info.setCdn': async (_b, _i, x) => x, 'info.purgeCdn': async () => {},
    'info.setStorageClass': async () => {}, 'info.setEncryption': async () => {}, 'info.setVersioning': async () => {}, 'info.setLifecycle': async () => {}, 'info.setLogging': async () => {}, 'info.setTransferAcceleration': async () => {},
    'transfers.list': async () => sampleTransfers, 'transfers.add': async r => ({ ...sampleTransfers[1]!, ...r, id: crypto.randomUUID() }), 'transfers.stop': async () => {}, 'transfers.restart': async () => {}, 'transfers.remove': async ids => { for (const id of ids) engine.emit('transfer.removed', { id }) }, 'transfers.removeCompleted': async () => { engine.emit('transfer.removed', { id: 't3' }) }, 'transfers.setBandwidth': async () => {}, 'transfers.setMaxTransfers': async () => {},
    'prefs.all': async () => ({ ...DEFAULTS, ...prefs }), 'prefs.set': async (key, value) => { if (value === undefined) delete prefs[key]; else prefs[key] = value; engine.emit('prefs.changed', { key, ...(value !== undefined && { value }) }) },
    'activities.list': async () => [{ id: 'a1', browserId: 'mock', title: 'Listing directory images', status: 'www.example.net', state: 'running', startedAt: T0 }, { id: 'a2', title: 'Disconnect ftp.example.org', state: 'waiting', startedAt: T0 }], 'activities.cancel': async id => { engine.emit('activity.removed', { id }) },
    'workspace.save': async () => {}, 'workspace.restore': async () => [], 'prompt.respond': async () => {}, 'prompt.pending': async () => [], ...overrides.engine,
  })
  const shell: ReturnType<typeof client<ShellMethods, ShellEvents>> = client<ShellMethods, ShellEvents>({
    'app.info': async () => ({ name: 'UploadDuck', version: '0.0.0-dev', platform: 'win32', locale: query.get('locale') ?? 'en', locales: ['de', 'en', 'fr', 'ja', 'zh-CN'], electron: '0', node: '0', supportFolder: 'C:\\Users\\alice\\AppData\\Roaming\\UploadDuck', logFile: 'uploadduck.log', hostname: 'ALICE-PC', username: 'alice' }),
    'window.params': async () => ({ kind: (query.get('kind') ?? 'browser') as WindowKind, id: 'mock', params: query.get('params') ? JSON.parse(query.get('params')!) : { browserId: 'mock', items: [refOf(sampleItems[4]!)] } }),
    'window.open': async kind => `mock-${kind}`, 'window.notify': async () => {}, 'window.control': async () => {}, 'window.setTitle': async title => { document.title = title }, 'window.setBounds': async () => {},
    'dialog.open': async () => ['C:\\Users\\alice\\Documents\\report.pdf'], 'dialog.save': async () => 'C:\\Users\\alice\\Documents\\export.txt',
    'shell.openExternal': async () => {}, 'shell.openPath': async () => {}, 'shell.quickLook': async () => {}, 'shell.showItem': async () => {}, 'shell.openTerminal': async () => {}, 'clipboard.writeText': async () => {}, 'clipboard.readFiles': async () => [], 'drag.start': async () => {},
    'fs.stat': async () => ({ exists: true, directory: false, size: 1, modified: T0 }), 'print.listing': async () => {}, 'handler.isDefault': async () => false, 'handler.setDefault': async () => {}, 'updates.check': async () => ({ available: false }), 'app.quit': async () => {},
    ...overrides.shell,
  })
  return { engine, shell, pathForFile: file => 'C:\\Users\\alice\\Desktop\\' + file.name }
}
