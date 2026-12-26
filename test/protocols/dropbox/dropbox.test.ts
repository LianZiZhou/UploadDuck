import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PathRef, RemoteItem, UploadedPart } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { createHasher } from '../../../src/core/util/checksum.ts'
import { bufferStream, readAll } from '../../../src/core/util/streams.ts'
import { headerJson } from '../../../src/protocols/dropbox/api.ts'
import { unionError } from '../../../src/protocols/dropbox/errors.ts'
import type { DropboxSession } from '../../../src/protocols/dropbox/session.ts'
import { file, folder, listAll } from '../../support/conformance.ts'
import { referenceHash } from './mock.ts'
import type { DropboxMock } from './mock.ts'
import { check, spec } from './spec.ts'
import { connect, descriptor, renewal, startMock, team } from './support.ts'

const MIB = 1024 * 1024
let mock: DropboxMock
let s: DropboxSession

async function setup(options: Partial<DropboxMock> = {}, context: Parameters<typeof connect>[1] = {}): Promise<void> {
  mock = await startMock(options)
  s = (await connect(mock, context)).session
}
beforeEach(() => { mock = undefined!; s = undefined! })
afterEach(async () => {
  await s?.close()
  await mock?.stop()
  expect(mock?.bugs ?? []).toEqual([])
})
const collect = async (pages: AsyncIterable<RemoteItem[]>) => { const out: RemoteItem[] = []; for await (const p of pages) out.push(...p); return out }
const text = async (ref: PathRef, options = {}) => (await readAll(await s.features.read(ref, options))).toString()
const put = (path: string, data: string | Buffer, options = {}) => s.features.write!(file(path), bufferStream(data), { size: Buffer.byteLength(data as string), ...options })
const hashOf = (data: Buffer) => { const h = createHasher('dropbox'); h.update(data); return h.digest() }

describe('content hash', () => {
  it('combines block digests as in the published example', () => {
    // Digests of the three blocks of milky-way-nasa.jpg from the documentation.
    const blocks = ['2a846fa617c3361fc117e1c5c1e1838c336b6a5cef982c1a2d9bdf68f2f1992a', 'c68469027410ea393eba6551b9fa1e26db775f00eae70a0c3c129a0011a39cf9', '7376192de020925ce6c5ef5a8a0405e931b0a9a8c75517aacd9ca24a8a56818b']
    expect(createHash('sha256').update(Buffer.from(blocks.join(''), 'hex')).digest('hex')).toBe('485291fa0ee50c016982abbfa943957bcd231aae0492ccbaa22c58e3997b35e0')
  })
  it('agrees with the documented steps at block boundaries', () => {
    for (const size of [0, 1, 4 * MIB - 1, 4 * MIB, 4 * MIB + 1, 9 * MIB]) {
      const data = randomBytes(size)
      expect(hashOf(data)).toBe(referenceHash(data))
    }
    expect(hashOf(Buffer.alloc(0))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })
})

describe('specification', () => {
  it('escapes header arguments as documented', () => {
    expect(headerJson({ field: 'some_üñîcødé_and_\x7f' })).toBe('{"field":"some_\\u00fc\\u00f1\\u00eec\\u00f8d\\u00e9_and_\\u007f"}')
    expect(headerJson('😀')).toBe('"\\ud83d\\ude00"')
  })
  it('requests the scopes of all endpoints in use', () => {
    expect(descriptor.oauth!.scopes).toEqual(expect.arrayContaining(Object.values(spec.routes).flatMap(r => r.scope ? [r.scope] : [])))
    expect(descriptor.oauth).toMatchObject({ pkce: true, authorizationParams: { token_access_type: 'offline' } })
    expect(descriptor).toMatchObject({ id: 'dropbox', hostnameConfigurable: false, portConfigurable: false, usernameConfigurable: false, passwordConfigurable: false, caseSensitive: false })
  })
  it('validates like the server', () => {
    expect(check('files.ListFolderArg', { path: '', limit: 1000 })).toBeUndefined()
    expect(check('files.ListFolderArg', { path: 'relative' })).toMatch('did not match pattern')
    expect(check('files.ListFolderArg', { path: '/a', other: 1 })).toMatch('unknown field')
    expect(check('files.ListFolderArg', { path: '/a', limit: 3000 })).toMatch('out of range')
    expect(check('files.WriteMode', 'overwrite')).toBeUndefined()
    expect(check('files.WriteMode', 'update')).toMatch('needs a value')
  })
  it('maps error unions by their innermost known tag', () => {
    const code = (union: unknown) => unionError(union as Parameters<typeof unionError>[0]).code
    expect(code({ '.tag': 'path', reason: { '.tag': 'conflict', conflict: { '.tag': 'folder' } }, upload_session_id: 'x' })).toBe('conflict')
    expect(code({ '.tag': 'path_write', path_write: { '.tag': 'insufficient_space' } })).toBe('quota-exceeded')
    expect(code({ '.tag': 'path', path: { '.tag': 'malformed_path', malformed_path: 'x' } })).toBe('invalid-filename')
    expect(code({ '.tag': 'lock_conflict', lock: { content: { '.tag': 'single_user' } } })).toBe('locked')
    expect(unionError({ '.tag': 'other' })).toMatchObject({ code: 'unknown', message: 'Dropbox reported the error other' })
  })
})

describe('connection', () => {
  it('starts in the root folder of a personal account', async () => {
    await setup()
    expect(await s.features.home()).toEqual({ path: '/', type: 'directory' })
    await listAll(s, folder('/'))
    expect(mock.called('files/list_folder')[0]!.headers['dropbox-api-path-root']).toBeUndefined()
    await s.ping()
  })
  it('opens the member folder of a team space and reaches the team folders', async () => {
    mock = await startMock(team)
    mock.put('/Franz Ferdinand/private.txt', 'p')
    mock.put('/Marketing/plan.txt', 'plan')
    const c = await connect(mock)
    s = c.session
    expect(c.context.saved).toEqual([{ username: 'franz@dropbox.com', oauth: { accessToken: 'test-token', refreshToken: 'test-refresh' } }])
    const home = await s.features.home()
    expect(home.path).toBe('/Franz Ferdinand')
    expect((await listAll(s, home)).map(i => i.path)).toEqual(['/Franz Ferdinand/private.txt'])
    expect((await listAll(s, folder('/'))).map(i => i.name).sort()).toEqual(['Franz Ferdinand', 'Marketing'])
    expect(await text(file('/Marketing/plan.txt'))).toBe('plan')
    expect(mock.called('files/download')[0]!.headers['dropbox-api-path-root']).toBe('{".tag":"root","root":"1000"}')
  })
  it('follows a change of the root namespace', async () => {
    await setup(team)
    mock.put('/Marketing/plan.txt', 'plan')
    mock.rootNamespace = '3000'
    expect((await listAll(s, folder('/Marketing'))).length).toBe(1)
    expect(mock.called('files/list_folder').map(c => c.headers['dropbox-api-path-root'])).toEqual(['{".tag":"root","root":"1000"}', '{".tag":"root","root":"3000"}'])
  })
  it('refreshes an expired token once for parallel requests', async () => {
    mock = await startMock()
    const oauth = renewal(mock)
    s = (await connect(mock, { oauth })).session
    mock.put('/a.txt', 'a')
    mock.token = 'other'
    await Promise.all(Array.from({ length: 5 }, () => s.features.stat(file('/a.txt'))))
    expect(oauth.count).toBe(1)
  })
  it('refreshes before the token expires and before the next upload', async () => {
    mock = await startMock()
    const oauth = renewal(mock)
    s = (await connect(mock, { oauth, tokens: { accessToken: 'test-token', refreshToken: 'r', expiresAt: Date.now() + 1000 } })).session
    expect(oauth.count).toBe(1)
    // Streams cannot be repeated by the session: the failure is reported, and the next attempt has a new token.
    mock.token = 'other'
    const data = randomBytes(9 * MIB)
    await expect(put('/large.bin', data)).rejects.toMatchObject({ code: 'expired-token', retriable: true })
    await put('/large.bin', data)
    expect(oauth.count).toBe(2)
  })
  it('reports tokens that stay invalid, missing scopes and suspended users', async () => {
    await setup()
    mock.scopes = mock.scopes.filter(x => x !== 'files.content.write')
    await expect(s.features.mkdir!(folder('/x'))).rejects.toMatchObject({ code: 'access-denied', status: 401 })
    mock.token = 'other'
    await expect(s.features.stat(file('/x'))).rejects.toMatchObject({ code: 'login-failure' })
  })
  it('cancels a pending refresh when closed', async () => {
    mock = await startMock()
    let aborted = false
    s = (await connect(mock, { oauth: { refresh: (_h, _d, _c, _t, signal) => new Promise((_, reject) => signal!.addEventListener('abort', () => { aborted = true; reject(new BackendError('canceled')) })) } })).session
    mock.token = 'other'
    const pending = expect(s.features.stat(file('/x'))).rejects.toMatchObject({ code: 'canceled' })
    await new Promise(r => setTimeout(r, 100))
    await s.close()
    await pending
    expect(aborted).toBe(true)
  })
  it('keeps tokens out of the transcript', async () => {
    mock = await startMock()
    const c = await connect(mock, { tokens: { accessToken: 'test-token' } })
    s = c.session
    await put('/a.txt', 'a')
    expect(c.context.lines.length).toBeGreaterThan(10)
    expect(c.context.lines.map(l => l.line).join('\n')).not.toContain('test-token')
  })
  it('keeps the token out of errors when the server quotes it', async () => {
    await setup()
    mock.intercept('files/get_metadata', { status: 400, text: 'Error in call to API function "files/get_metadata": Invalid authorization value in HTTP header "Authorization": "Bearer test-token".' })
    const error = await s.features.stat(file('/a.txt')).catch((e: unknown) => e as BackendError)
    expect((error as BackendError).message).toContain('Invalid authorization value')
    expect((error as BackendError).message).not.toContain('test-token')
  })
  it('does not follow redirects, which would carry the token to another host', async () => {
    await setup()
    mock.intercept('files/get_metadata', { status: 307, headers: { location: 'https://evil.example/2/files/get_metadata' }, text: '' })
    await expect(s.features.stat(file('/a.txt'))).rejects.toMatchObject({ code: 'interoperability', status: 307 })
    mock.put('/a.txt', 'a')
    mock.intercept('files/download', { status: 302, headers: { location: 'https://evil.example/' }, text: '' })
    await expect(text(file('/a.txt'))).rejects.toMatchObject({ code: 'interoperability', status: 302 })
    expect(mock.strangers).toEqual([])
  })
})

describe('limits and failures', () => {
  it('can connect again after it was closed', async () => {
    await setup()
    await s.close()
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'connection-lost' })
    await s.connect()
    expect(await listAll(s, folder('/'))).toEqual([])
  })
  it('ends waiting operations when closed', async () => {
    await setup()
    mock.intercept('files/get_metadata', { status: 429, headers: { 'retry-after': '300' }, text: 'too_many_requests' })
    const pending = expect(s.features.stat(file('/a.txt'))).rejects.toMatchObject({ code: 'canceled' })
    await new Promise(r => setTimeout(r, 100))
    await s.close()
    await pending
  })
  it('waits as long as Retry-After demands', async () => {
    await setup()
    mock.put('/a.txt', 'a')
    mock.intercept('files/get_metadata', { status: 429, headers: { 'retry-after': '1' }, json: { error_summary: 'too_many_requests/..', error: { reason: { '.tag': 'too_many_requests' }, retry_after: 1 } } })
    const started = Date.now()
    await s.features.stat(file('/a.txt'))
    expect(Date.now() - started).toBeGreaterThanOrEqual(990)
  })
  it('repeats rejected writes of small files', async () => {
    await setup()
    for (let i = 0; i < 2; i++) mock.intercept('files/upload', { status: 429, headers: { 'retry-after': '0' }, json: { error_summary: 'too_many_write_operations/', error: { reason: { '.tag': 'too_many_write_operations' } } } })
    await put('/a.txt', 'content')
    expect(mock.get('/a.txt')?.data.toString()).toBe('content')
    expect(mock.called('files/upload').length).toBe(3)
  })
  it('reports the delay to callers when the request cannot be repeated', async () => {
    await setup()
    mock.intercept('files/upload', { status: 429, headers: { 'retry-after': '7' }, text: 'too_many_requests' })
    await expect(put('/a.bin', randomBytes(9 * MIB))).rejects.toMatchObject({ code: 'retriable', retryAfter: 7000, status: 429 })
  })
  it('passes on messages for the user and plain text errors', async () => {
    await setup()
    mock.intercept('files/create_folder_v2', { status: 403, json: { error_summary: 'invalid_account_type/feature/.', error: { '.tag': 'invalid_account_type', invalid_account_type: { '.tag': 'feature' } }, user_message: { locale: 'en', text: 'Your team has used all of its calls.' } } })
    await expect(s.features.mkdir!(folder('/x'))).rejects.toMatchObject({ code: 'access-denied', message: 'Your team has used all of its calls.', path: '/x' })
    mock.intercept('files/create_folder_v2', { status: 500, text: 'oops' })
    await expect(s.features.mkdir!(folder('/x'))).rejects.toMatchObject({ code: 'retriable', status: 500 })
    await expect(s.features.checksum!({ path: '/x', type: 'file', versionId: 'zz' })).rejects.toMatchObject({ code: 'invalid-argument', message: expect.stringContaining('did not match pattern') as string })
  })
  it('maps rejected names, quota and restricted content', async () => {
    await setup()
    await expect(put('/desktop.ini', 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
    await expect(put('/trailing ', 'x')).rejects.toMatchObject({ code: 'invalid-filename' })
    mock.put('/secret.mp3', 'x', { restricted: true })
    // The marker is not part of the metadata sent by the server.
    await expect(text(file('/secret.mp3'))).rejects.toMatchObject({ code: 'access-denied', path: '/secret.mp3' })
    mock.allocated = 5
    await expect(put('/big.txt', '0123456789')).rejects.toMatchObject({ code: 'quota-exceeded' })
  })
})

describe('listing and metadata', () => {
  it('pages, and reports a file only once when it changes meanwhile', async () => {
    await setup({ pageSize: 2 })
    for (const n of ['a', 'b', 'c', 'd', 'e']) mock.put(`/dir/${n}.txt`, n)
    const names: string[] = []
    let page = 0
    for await (const items of s.features.list(folder('/dir'))) {
      names.push(...items.map(i => i.name))
      if (++page === 1) { mock.put('/dir/a.txt', 'changed'); mock.drop('/dir/b.txt') }
    }
    expect(names).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'])
    expect(mock.called('files/list_folder/continue').length).toBe(2)
  })
  it('reports a cursor that is no longer valid', async () => {
    await setup({ pageSize: 1 })
    mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
    mock.intercept('files/list_folder/continue', { status: 409, json: { error_summary: 'reset/', error: { '.tag': 'reset' } } })
    await expect(listAll(s, folder('/'))).rejects.toMatchObject({ code: 'retriable' })
  })
  it('shows deleted files with versions only', async () => {
    await setup()
    mock.put('/dir/kept.txt', '1'); mock.put('/dir/gone.txt', '2'); mock.drop('/dir/gone.txt')
    expect((await listAll(s, folder('/dir'))).map(i => i.name)).toEqual(['kept.txt'])
    const items = await collect(s.features.list(folder('/dir'), { versions: true }))
    expect(items.map(i => [i.name, i.attributes.deleteMarker])).toEqual([['kept.txt', undefined], ['gone.txt', true]])
  })
  it('maps attributes', async () => {
    await setup()
    const modified = Date.UTC(2020, 1, 29, 12, 34, 56, 789)
    const { ref, attributes } = await put('/a.txt', 'content', { modified })
    const item = await s.features.stat(file('/a.txt'))
    expect(item).toMatchObject({ fileId: ref.fileId, attributes: { size: 7, modified: Date.UTC(2020, 1, 29, 12, 34, 56), revision: mock.get('/a.txt')!.rev, checksum: { algorithm: 'dropbox', hash: hashOf(Buffer.from('content')) } } })
    expect(item.attributes).toEqual(attributes)
    expect(item.versionId).toBeUndefined()
    expect(await s.features.checksum!(item)).toEqual(attributes.checksum)
    expect(await s.features.checksum!(item, 'md5')).toBeUndefined()
    mock.folder('/shared', { read_only: true })
    mock.put('/doc.gdoc', 'x', { is_downloadable: false, export_info: { export_as: 'docx' } })
    mock.put('/link', 'x', { symlink_info: { target: '../target' } })
    mock.put('/locked.txt', 'x'); mock.lockByOther('/locked.txt')
    const all = Object.fromEntries((await listAll(s, folder('/'))).map(i => [i.name, i]))
    expect(all['shared']!.attributes.writable).toBe(false)
    expect(all['doc.gdoc']!.attributes).toMatchObject({ readable: false })
    expect(all['doc.gdoc']!.attributes.size).toBeUndefined()
    expect(all['link']).toMatchObject({ type: 'symlink', linkTarget: '../target' })
    expect(all['locked.txt']!.attributes.writable).toBe(false)
    await expect(text(all['doc.gdoc']!)).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('ignores case and finds moved files by id', async () => {
    await setup()
    mock.put('/Dir/Name.TXT', 'x')
    const item = await s.features.stat(file('/Dir/name.txt'))
    expect(item).toMatchObject({ path: '/Dir/Name.TXT', name: 'Name.TXT' })
    await s.features.move!.run(file('/Dir/Name.TXT'), file('/Other/New.txt'))
    expect(await s.features.stat(item)).toMatchObject({ path: '/Other/New.txt', fileId: item.fileId })
    expect(await text(item)).toBe('x')
  })
  it('searches below a folder and removes repeated matches', async () => {
    await setup({ pageSize: 2 })
    for (let i = 0; i < 5; i++) mock.put(`/Projects/sub/Report ${i}.txt`, 'x')
    mock.put('/elsewhere/report.txt', 'x')
    const found = await collect(s.features.search!(folder('/projects'), 'report'))
    expect(found.map(i => i.path).sort()).toEqual([0, 1, 2, 3, 4].map(i => `/projects/sub/Report ${i}.txt`))
    expect((await collect(s.features.search!(folder('/'), 'report'))).length).toBe(6)
  })
})

describe('download', () => {
  it('copes with a server that ignores ranges', async () => {
    await setup({ ignoreRange: true })
    mock.put('/r.txt', '0123456789')
    expect(await text(file('/r.txt'), { offset: 2, length: 3 })).toBe('234')
    expect(await text(file('/r.txt'), { offset: 7 })).toBe('789')
  })
  it('returns nothing at the end of the file', async () => {
    await setup()
    mock.put('/r.txt', '0123456789')
    expect(await text(file('/r.txt'), { offset: 10 })).toBe('')
    expect(await text(file('/r.txt'), { offset: 3, length: 0 })).toBe('')
  })
  it('reports interrupted and cancelled transfers', async () => {
    await setup({ cutDownload: 100_000 })
    mock.put('/large.bin', randomBytes(8 * MIB))
    await expect(readAll(await s.features.read(file('/large.bin')))).rejects.toMatchObject({ name: 'BackendError', code: 'connection-lost' })
    mock.cutDownload = undefined
    const controller = new AbortController()
    const stream = await s.features.read(file('/large.bin'), { signal: controller.signal })
    await new Promise(r => stream.once('readable', r))
    controller.abort()
    await expect(readAll(stream)).rejects.toMatchObject({ name: 'BackendError', code: 'canceled' })
  })
})

describe('upload', () => {
  it('replaces a file and keeps its id', async () => {
    await setup()
    const first = await put('/a.txt', 'one')
    const second = await put('/a.txt', 'two')
    expect(second.ref.fileId).toBe(first.ref.fileId)
    expect(second.attributes.revision).not.toBe(first.attributes.revision)
    mock.folder('/dir')
    await expect(put('/dir', 'x')).rejects.toMatchObject({ code: 'conflict' })
    await expect(put('/a.txt/b.txt', 'x')).rejects.toMatchObject({ code: 'conflict' })
  })
  it('sends the checksum along and detects damaged content', async () => {
    await setup()
    for (const size of [1000, 9 * MIB]) {
      const data = randomBytes(size)
      await put('/good.bin', data, { checksum: { algorithm: 'dropbox', hash: hashOf(data) } })
      expect(mock.called('files/upload').at(-1)!.arg.content_hash).toBe(hashOf(data))
      await expect(put('/bad.bin', data, { checksum: { algorithm: 'dropbox', hash: hashOf(Buffer.from('other')) } })).rejects.toMatchObject({ code: 'checksum-mismatch' })
      expect(mock.get('/bad.bin')).toBeUndefined()
    }
  })
  it('uploads streams of unknown size', async () => {
    await setup()
    for (const size of [0, 10, 8 * MIB, 8 * MIB + 1, 20 * MIB]) {
      const data = randomBytes(size)
      const result = await s.features.write!(file('/u.bin'), bufferStream(data), { modified: 1_600_000_000_000 })
      expect(mock.get('/u.bin')!.data.equals(data)).toBe(true)
      expect(result.attributes).toMatchObject({ size, modified: 1_600_000_000_000 })
    }
  })
  it('splits files that are too large for one request', async () => {
    await setup()
    const size = 151 * MIB + 3
    const block = randomBytes(MIB)
    const source = Readable.from((function* () { for (let n = size; n > 0; n -= MIB) yield block.subarray(0, n) })(), { objectMode: false })
    await s.features.write!(file('/huge.bin'), source, { size })
    expect(mock.get('/huge.bin')!.data.length).toBe(size)
    expect(mock.called('files/upload').length).toBe(0)
    expect(mock.called('files/upload_session/append_v2').map(c => c.size).reduce((a, b) => a + b)).toBe(size)
  }, 60_000)
  it('rejects a source that is shorter than announced', async () => {
    await setup()
    await expect(put('/a.txt', 'abc', { size: 5 })).rejects.toMatchObject({ code: 'interoperability' })
    expect(mock.get('/a.txt')).toBeUndefined()
  })
  it('stores nothing when a large source has another size than announced', async () => {
    await setup()
    const size = 9 * MIB
    const pieces = (total: number) => Readable.from((function* () { for (let n = 0; n < total; n += MIB) yield randomBytes(Math.min(MIB, total - n)) })(), { objectMode: false })
    for (const total of [size - 5, size + 1, size + MIB]) {
      await expect(s.features.write!(file('/a.bin'), pieces(total), { size })).rejects.toMatchObject({ code: 'interoperability', message: expect.stringContaining(`${size} bytes`) as string })
      expect(mock.get('/a.bin')).toBeUndefined()
    }
  }, 8000)
  it('detects that the stored content differs without a checksum from the caller', async () => {
    await setup()
    const wrong = mock.put('/other.bin', 'other')
    const metadata = { name: 'a.bin', id: wrong.id, client_modified: wrong.client, server_modified: wrong.server, rev: wrong.rev, size: 9 * MIB, content_hash: wrong.hash }
    mock.intercept('files/upload', { status: 200, json: metadata })
    await expect(put('/a.bin', randomBytes(9 * MIB))).rejects.toMatchObject({ code: 'checksum-mismatch' })
  })
  it('recognises a stored file when the reply to the last request was lost', async () => {
    await setup({}, { options: { 'connection.retry': '1' } })
    const data = randomBytes(17 * MIB)
    mock.loseResponse('files/upload_session/finish')
    const result = await s.features.write!(file('/a.bin'), bufferStream(data), {})
    expect(result.attributes.size).toBe(data.length)
    expect(mock.called('files/upload_session/finish').length).toBe(2)
  })
  it('continues when the response of an append is lost', async () => {
    await setup({}, { options: { 'connection.retry': '1' } })
    mock.loseResponse('files/upload_session/append_v2')
    const data = randomBytes(17 * MIB)
    await s.features.write!(file('/a.bin'), bufferStream(data), {})
    expect(mock.get('/a.bin')!.data.equals(data)).toBe(true)
    expect(mock.called('files/upload_session/append_v2').length).toBe(4)
  })
  it('stores content without sending it again after contention', async () => {
    await setup()
    const data = randomBytes(9 * MIB)
    const id = 'pid_upload_session:kept'
    mock.sessions.set(id, { parts: new Map([[0, data]]), size: data.length, closed: false, committed: false })
    mock.intercept('files/upload', { status: 409, json: { error_summary: 'path/too_many_write_operations/', error: { '.tag': 'path', reason: { '.tag': 'too_many_write_operations' }, upload_session_id: id } } })
    await put('/a.bin', data)
    expect(mock.get('/a.bin')!.data.equals(data)).toBe(true)
    expect(mock.called('files/upload').length).toBe(1)
  })
  it('passes on read errors and cancellation', async () => {
    await setup()
    const broken = new Readable({ read() { this.destroy(Object.assign(new Error('disk'), { code: 'EIO' })) } })
    await expect(s.features.write!(file('/a.txt'), broken, { size: 5 })).rejects.toMatchObject({ code: 'local-io' })
    const controller = new AbortController()
    const endless = new Readable({ read() { /* never yields */ } })
    const pending = expect(s.features.write!(file('/a.txt'), endless, { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
    controller.abort()
    await pending
    expect(endless.destroyed).toBe(true)
  })
})

describe('multipart', () => {
  const send = async (data: Buffer, partSize: number, order?: number[]) => {
    const mp = s.features.multipart!
    const upload = await mp.create(file('/large.bin'), { size: data.length, modified: 1_600_000_000_000, checksum: { algorithm: 'dropbox', hash: hashOf(data) } })
    const count = Math.ceil(data.length / partSize)
    const part = (i: number): Promise<UploadedPart> => {
      const chunk = data.subarray(i * partSize, (i + 1) * partSize)
      return mp.uploadPart(structuredClone(upload), i + 1, bufferStream(chunk), { offset: i * partSize, size: chunk.length, checksum: { algorithm: 'dropbox', hash: hashOf(chunk) } })
    }
    return { mp, upload, count, part, order: order ?? Array.from({ length: count }, (_, i) => i) }
  }
  it('appends parts in order', async () => {
    await setup()
    const data = randomBytes(18 * MIB + 5)
    const { mp, upload, count, part } = await send(data, 4 * MIB)
    // The specification only promises that the final append may close a concurrent session. The transfer engine cannot guarantee that order.
    expect(mp.parallel).toBe(false)
    const parts = []
    for (let i = 0; i < count; i++) parts.push(await part(i))
    expect(await mp.complete(upload, parts)).toMatchObject({ ref: { path: '/large.bin', type: 'file' }, attributes: { size: data.length, modified: 1_600_000_000_000 } })
    expect(mock.get('/large.bin')!.data.equals(data)).toBe(true)
  })
  it('accepts the repetition of parts that the server has already', async () => {
    await setup()
    const data = randomBytes(9 * MIB)
    const { mp, upload, part } = await send(data, 4 * MIB)
    const parts = [await part(0), await part(1)]
    // The record of the last parts got lost together with the program.
    expect(await part(0)).toEqual(parts[0])
    expect(await part(1)).toEqual(parts[1])
    await mp.complete(upload, [...parts, await part(2)])
    expect(mock.get('/large.bin')!.data.equals(data)).toBe(true)
  })
  it('asks to start again when the session is gone or incomplete', async () => {
    await setup()
    const { mp, upload, part } = await send(randomBytes(5 * MIB), 4 * MIB)
    const again = { code: 'not-found', message: expect.stringContaining('started again') as string }
    await expect(part(1)).rejects.toMatchObject(again)
    await part(0)
    await expect(mp.complete(upload, [])).rejects.toMatchObject(again)
    mock.sessions.clear()
    const source = bufferStream(randomBytes(MIB))
    await expect(mp.uploadPart(upload, 2, source, { offset: 4 * MIB, size: MIB })).rejects.toMatchObject(again)
    expect(source.destroyed).toBe(true)
    await expect(mp.complete(upload, [])).rejects.toMatchObject(again)
    await mp.abort(upload)
  })
  it('releases the source of a part that was never sent, and refuses parts of another length', async () => {
    await setup()
    const { mp, upload } = await send(randomBytes(5 * MIB), 4 * MIB)
    const source = bufferStream(randomBytes(4 * MIB))
    await expect(mp.uploadPart(upload, 1, source, { offset: 0, size: 4 * MIB, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'canceled' })
    expect(source.destroyed).toBe(true)
    await expect(mp.uploadPart(upload, 1, bufferStream(randomBytes(3 * MIB)), { offset: 0, size: 4 * MIB })).rejects.toMatchObject({ code: 'interoperability' })
    await expect(mp.uploadPart(upload, 1, bufferStream(randomBytes(5 * MIB)), { offset: 0, size: 4 * MIB })).rejects.toMatchObject({ code: 'interoperability' })
  }, 8000)
  it('recognises the completed file after a lost reply by its checksum, and leaves it to the caller without one', async () => {
    await setup({}, { options: { 'connection.retry': '1' } })
    const data = randomBytes(5 * MIB)
    const { mp, upload, part } = await send(data, 4 * MIB)
    mock.loseResponse('files/upload_session/finish')
    expect((await mp.complete(upload, [await part(0), await part(1)])).attributes.size).toBe(data.length)
    const plain = await mp.create(file('/plain.bin'), { size: data.length })
    const parts = [await mp.uploadPart(plain, 1, bufferStream(data.subarray(0, 4 * MIB)), { offset: 0, size: 4 * MIB }), await mp.uploadPart(plain, 2, bufferStream(data.subarray(4 * MIB)), { offset: 4 * MIB, size: MIB })]
    mock.loseResponse('files/upload_session/finish')
    // The transfer engine looks at the stored file when a repetition fails like this.
    await expect(mp.complete(plain, parts)).rejects.toMatchObject({ code: 'connection-lost' })
    await expect(mp.complete(plain, parts)).rejects.toMatchObject({ code: 'not-found' })
  })
  it('chooses part sizes within the limits', async () => {
    await setup()
    const mp = s.features.multipart!
    // Parts of any size can be mixed, as vaults need it.
    expect(mp.partMultiple).toBeUndefined()
    for (const size of [mp.threshold, 2 ** 30, 2 ** 34, 2 ** 37, 2 ** 41 - 2 ** 22]) {
      const part = mp.partSize(size)
      expect(part % (4 * MIB)).toBe(0)
      expect(part).toBeLessThanOrEqual(150 * MIB)
      expect(Math.ceil(size / part)).toBeLessThanOrEqual(mp.maxParts)
    }
  })
})

describe('move, copy and delete', () => {
  it('runs folders in the background', async () => {
    await setup()
    mock.put('/a/x.txt', 'x')
    expect(await s.features.copy!.run(folder('/a'), folder('/b'))).toMatchObject({ path: '/b', type: 'directory' })
    expect(mock.called('files/copy_batch/check_v2').length).toBe(3)
    await s.features.move!.run(folder('/b'), folder('/c'))
    expect(mock.called('files/move_batch/check_v2').length).toBe(3)
    expect([mock.get('/a/x.txt'), mock.get('/b/x.txt'), mock.get('/c/x.txt')].map(e => e?.data.toString())).toEqual(['x', undefined, 'x'])
    await expect(s.features.move!.run(folder('/missing'), folder('/d'))).rejects.toMatchObject({ code: 'not-found', path: '/missing' })
    await expect(s.features.move!.run(folder('/a'), folder('/a/b'))).rejects.toMatchObject({ code: 'invalid-argument' })
    mock.folder('/shared', { shared_folder_id: '84528192421' })
    await expect(s.features.copy!.run(folder('/shared'), folder('/d'))).rejects.toMatchObject({ code: 'unsupported' })
  })
  it('stops waiting for a job when cancelled', async () => {
    await setup({ polls: 1000 })
    mock.folder('/a')
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    await expect(s.features.move!.run(folder('/a'), folder('/b'), { signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
  })
  it('replaces only when asked to', async () => {
    await setup()
    mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
    await expect(s.features.copy!.run(file('/a.txt'), file('/b.txt'))).rejects.toMatchObject({ code: 'conflict' })
    expect(mock.get('/b.txt')!.data.toString()).toBe('b')
    await s.features.copy!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
    expect(mock.get('/b.txt')!.data.toString()).toBe('a')
  })
  describe('replacing', () => {
    const failure = (tag: string, inner: object) => ({ status: 409, json: { error_summary: `${tag}/`, error: { '.tag': tag, [tag]: inner } } })
    const conflict = failure('to', { '.tag': 'conflict', conflict: { '.tag': 'file' } })
    const contents = () => mock.files().map(e => e.data.toString()).sort()
    const roots = async () => (await listAll(s, folder('/'))).map(i => i.name).sort()
    it('puts the replaced file back when the move fails', async () => {
      await setup()
      mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
      mock.intercept('files/move_v2', conflict)
      // Something else is wrong with the source. The first request that names it is the one that makes room.
      mock.get('/a.txt')!.extra['read_only'] = true
      await expect(s.features.move!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })).rejects.toMatchObject({ code: 'access-denied' })
      expect(mock.get('/b.txt')!.data.toString()).toBe('b')
      expect(await roots()).toEqual(['a.txt', 'b.txt'])
    })
    it.each(['move', 'copy'] as const)('loses nothing when the reply to the %s is lost and the source is only known by its path', async kind => {
      await setup()
      mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
      // The first request is refused, the second one makes room, the third one takes effect without a reply.
      mock.loseAfter(`files/${kind}_v2`, kind === 'move' ? 2 : 1)
      const run = s.features[kind]!.run(file('/a.txt'), file('/b.txt'), { overwrite: true })
      await expect(run).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/previous contents are in “\/b\.txt\.\w+”/) as string })
      expect(contents()).toEqual(kind === 'move' ? ['a', 'b'] : ['a', 'a', 'b'])
      expect(mock.get('/b.txt')!.data.toString()).toBe('a')
    })
    it.each([0, 1, 2])('recognises the result by the id when reply %s is lost', async n => {
      await setup()
      mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
      const source = await s.features.stat(file('/a.txt'))
      if (n === 0) mock.drop('/b.txt')
      mock.loseAfter('files/move_v2', n)
      expect(await s.features.move!.run(source, file('/b.txt'), { overwrite: true })).toMatchObject({ path: '/b.txt', fileId: source.fileId })
      expect(contents()).toEqual(['a'])
      expect(await roots()).toEqual(['b.txt'])
      // Refused, moved aside, moved. Nothing is sent twice.
      expect(mock.called('files/move_v2').length).toBe(n === 0 ? 1 : 3)
    })
    it('recognises a file that an earlier attempt has moved', async () => {
      await setup()
      mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
      const source = await s.features.stat(file('/a.txt'))
      await s.features.move!.run(source, file('/b.txt'), { overwrite: true })
      // The caller has not received the reply and tries again.
      expect(await s.features.move!.run(source, file('/b.txt'), { overwrite: true })).toMatchObject({ path: '/b.txt', fileId: source.fileId })
      expect(contents()).toEqual(['a'])
      // The server may as well report the file at the target, which is the source.
      mock.intercept('files/move_v2', conflict)
      await s.features.move!.run(source, file('/b.txt'), { overwrite: true })
      expect(contents()).toEqual(['a'])
    })
    it('keeps a replaced folder until the new one is in place', async () => {
      await setup()
      mock.put('/new/x.txt', 'new'); mock.put('/old/y.txt', 'old')
      await s.features.copy!.run(folder('/new'), folder('/old'), { overwrite: true })
      expect(contents()).toEqual(['new', 'new'])
      expect(await roots()).toEqual(['new', 'old'])
      // Deleting a large folder takes longer than a request may last.
      expect(mock.called('files/delete_v2')).toEqual([])
      mock.folder('/shared', { shared_folder_id: '84528192421' })
      await expect(s.features.copy!.run(folder('/shared'), folder('/old'), { overwrite: true })).rejects.toMatchObject({ code: 'unsupported' })
      expect(mock.get('/old/x.txt')!.data.toString()).toBe('new')
      expect(await roots()).toEqual(['new', 'old', 'shared'])
    })
    it('gives a folder its name back when nobody can tell whether it stepped aside', async () => {
      await setup({ polls: 0 })
      mock.put('/new/x.txt', 'new'); mock.put('/old/y.txt', 'old')
      const run = () => s.features.copy!.run(folder('/new'), folder('/old'), { overwrite: true })
      mock.loseResponse('files/move_batch_v2'); mock.loseResponse('files/get_metadata')
      await expect(run()).rejects.toMatchObject({ code: 'connection-lost' })
      expect(await roots()).toEqual(['new', 'old'])
      expect(mock.get('/old/y.txt')!.data.toString()).toBe('old')
      // Its temporary name proves that it did.
      mock.loseResponse('files/move_batch_v2')
      await run()
      expect(await roots()).toEqual(['new', 'old'])
      expect(contents()).toEqual(['new', 'new'])
    })
    it('can be cancelled while the server limits the number of requests', async () => {
      await setup()
      mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
      mock.intercept('files/move_v2', conflict)
      mock.intercept('files/move_v2', { status: 429, headers: { 'retry-after': '100' }, text: 'too_many_requests' })
      await expect(s.features.move!.run(file('/a.txt'), file('/b.txt'), { overwrite: true, signal: AbortSignal.timeout(200) })).rejects.toMatchObject({ code: 'canceled' })
      expect(await roots()).toEqual(['a.txt', 'b.txt'])
    }, 5000)
    it('gives a folder its name back when it is cancelled', async () => {
      await setup({ polls: 3 })
      mock.put('/new/x.txt', 'new'); mock.put('/old/y.txt', 'old')
      const controller = new AbortController()
      mock.onCall = route => { if (route === 'files/move_batch_v2') controller.abort() }
      await expect(s.features.copy!.run(folder('/new'), folder('/old'), { overwrite: true, signal: controller.signal })).rejects.toMatchObject({ code: 'canceled' })
      mock.onCall = undefined
      expect(await roots()).toEqual(['new', 'old'])
      expect(mock.get('/old/y.txt')!.data.toString()).toBe('old')
    })
    it('repeats steps that collide with other writers', async () => {
      await setup({ polls: 0 })
      mock.put('/new/x.txt', 'new'); mock.put('/old/y.txt', 'old')
      const busy = { '.tag': 'too_many_write_operations' }
      // Refused because of the existing folder, moved aside after a collision, copied after another one.
      mock.entryFailures = [undefined, busy, undefined, busy]
      await s.features.copy!.run(folder('/new'), folder('/old'), { overwrite: true })
      expect(contents()).toEqual(['new', 'new'])
      expect(await roots()).toEqual(['new', 'old'])
    })
    it('tells where the previous contents are when they cannot be deleted', async () => {
      await setup()
      mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b')
      mock.intercept('files/delete_v2', { status: 500, text: 'oops' })
      const error = await s.features.move!.run(file('/a.txt'), file('/b.txt'), { overwrite: true }).catch((e: unknown) => e)
      // A repetition would not find the source any more.
      expect(error).toMatchObject({ code: 'conflict', retriable: false, message: expect.stringMatching(/“\/b\.txt\.\w+”/) as string })
      expect(mock.get('/b.txt')!.data.toString()).toBe('a')
    })
    it('changes the case despite lost replies, and otherwise gives the file its name back', async () => {
      await setup()
      mock.put('/readme.txt', 'x')
      const run = () => s.features.move!.run(file('/readme.txt'), file('/README.txt'))
      mock.loseResponse('files/move_v2'); mock.loseResponse('files/get_metadata')
      await expect(run()).rejects.toMatchObject({ code: 'connection-lost' })
      expect(await roots()).toEqual(['readme.txt'])
      mock.loseResponse('files/move_v2'); mock.loseAfter('files/move_v2', 0)
      await run()
      expect(await roots()).toEqual(['README.txt'])
    })
  })
  it('never deletes the source to make room for it', async () => {
    await setup()
    mock.put('/dir/sub/x.txt', 'x')
    await expect(s.features.move!.run(folder('/dir/sub'), folder('/Dir'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    await expect(s.features.copy!.run(file('/dir/sub/x.txt'), file('/dir/sub/X.TXT'), { overwrite: true })).rejects.toMatchObject({ code: 'conflict' })
    expect((await s.features.move!.run(file('/dir/sub/x.txt'), file('/dir/sub/x.txt'), { overwrite: true })).path).toBe('/dir/sub/x.txt')
    expect(mock.get('/dir/sub/x.txt')!.data.toString()).toBe('x')
    expect(mock.called('files/delete_v2').length).toBe(0)
  })
  it('changes the case of names', async () => {
    await setup()
    mock.put('/dir/readme.txt', 'x')
    expect(await s.features.move!.run(file('/dir/readme.txt'), file('/dir/README.txt'), { overwrite: true })).toMatchObject({ path: '/dir/README.txt', name: 'README.txt' })
    expect((await listAll(s, folder('/dir'))).map(i => i.name)).toEqual(['README.txt'])
    await s.features.move!.run(folder('/dir'), folder('/Dir'))
    expect((await listAll(s, folder('/'))).map(i => i.name)).toEqual(['Dir'])
  })
  it('deletes many files, repeating those that collide with other writers', async () => {
    await setup()
    const items = Array.from({ length: 1005 }, (_, i) => file(`/many/${i}.txt`))
    for (const i of items) mock.put(i.path, 'x')
    mock.entryFailures = [undefined, { '.tag': 'too_many_write_operations' }]
    const deleted: string[] = []
    await s.features.delete!.run(items, { onDeleted: i => deleted.push(i.path) })
    expect(deleted.sort()).toEqual(items.map(i => i.path).sort())
    expect(await listAll(s, folder('/many'))).toEqual([])
    expect(mock.called('files/delete_batch').map(c => c.arg.entries.length)).toEqual([1000, 1, 5])
  })
  it('does not mistake its own deletions for missing files after a lost reply', async () => {
    await setup({}, { options: { 'connection.retry': '1' } })
    for (const n of ['a', 'b', 'c']) mock.put(`/${n}.txt`, n)
    const deleted: string[] = [], onDeleted = (i: PathRef) => { deleted.push(i.path) }
    mock.loseResponse('files/delete_v2')
    await s.features.delete!.run([file('/a.txt')], { onDeleted })
    mock.loseResponse('files/delete_batch')
    await s.features.delete!.run([file('/b.txt'), file('/c.txt')], { onDeleted })
    expect(deleted).toEqual(['/a.txt', '/b.txt', '/c.txt'])
    await expect(s.features.delete!.run([file('/a.txt')])).rejects.toMatchObject({ code: 'not-found' })
  })
  it('reports the file that could not be deleted', async () => {
    await setup()
    mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b', { read_only: true }); mock.put('/c.txt', 'c')
    const deleted: string[] = []
    await expect(s.features.delete!.run([file('/a.txt'), file('/b.txt'), file('/c.txt')], { onDeleted: i => deleted.push(i.path) })).rejects.toMatchObject({ code: 'access-denied', path: '/b.txt' })
    expect(deleted).toEqual(['/a.txt', '/c.txt'])
  })
  it('deletes a folder together with selected children', async () => {
    await setup()
    mock.put('/dir/a.txt', 'a')
    const deleted: string[] = []
    await s.features.delete!.run([file('/dir/a.txt'), folder('/dir')], { onDeleted: i => deleted.push(i.path) })
    expect(deleted.sort()).toEqual(['/dir', '/dir/a.txt'])
    expect(mock.called('files/delete_batch').length).toBe(1)
    await expect(s.features.delete!.run([{ ...file('/x'), versionId: '5e0000000001' }])).rejects.toMatchObject({ code: 'unsupported' })
  })
})

describe('versions', () => {
  it('lists, reads and restores previous versions', async () => {
    await setup({ pageSize: 2 })
    for (const v of ['1', '22', '333', '4444']) mock.put('/v.txt', v)
    const versions = await s.features.versioning!.versions(file('/v.txt'))
    expect(versions.map(v => v.attributes.size)).toEqual([3, 2, 1])
    expect(versions.every(v => v.attributes.previousVersion && v.versionId !== undefined)).toBe(true)
    expect(await text(versions[1]!)).toBe('22')
    expect(await s.features.stat(versions[1]!)).toMatchObject({ versionId: versions[1]!.versionId, attributes: { size: 2, previousVersion: true } })
    expect(s.features.copy!.supported(versions[1]!, file('/copy.txt'))).toBe(false)
    await s.features.versioning!.revert!(versions[1]!)
    expect(await text(file('/v.txt'))).toBe('22')
    expect((await s.features.versioning!.versions(file('/v.txt'))).length).toBe(4)
  })
  it('restores deleted files', async () => {
    await setup()
    mock.put('/gone.txt', 'old'); mock.put('/gone.txt', 'new'); mock.drop('/gone.txt')
    expect((await s.features.versioning!.versions(file('/gone.txt'))).length).toBe(2)
    const [marker] = await collect(s.features.list(folder('/'), { versions: true }))
    await s.features.versioning!.revert!(marker!)
    expect(await text(file('/gone.txt'))).toBe('new')
    await expect(s.features.versioning!.revert!({ ...file('/gone.txt'), versionId: '5effffffffff' })).rejects.toMatchObject({ code: 'not-found' })
  })
})

describe('sharing', () => {
  it('creates a public link and returns the same one again', async () => {
    await setup({ accountType: 'basic' })
    mock.put('/a.txt', 'a')
    const { share } = s.features
    expect(share!.password).toBe(false)
    expect(share!.recipients).toBeUndefined()
    const first = await share!.download!.create(file('/a.txt'))
    expect(first).toMatchObject({ kind: 'share', label: 'Shared Link' })
    expect(mock.called('sharing/create_shared_link_with_settings')[0]!.arg.settings).toBeUndefined()
    expect(await share!.download!.create(file('/a.txt'))).toEqual(first)
    await expect(share!.download!.create(file('/a.txt'), { password: 'secret' })).rejects.toMatchObject({ code: 'access-denied' })
  })
  it('applies password, expiry and audience to new and existing links', async () => {
    await setup(team)
    mock.folder('/Marketing')
    const { download, recipients } = s.features.share!
    expect((await recipients!(folder('/Marketing'))).map(r => r.id)).toEqual(['public', 'team', 'no_one'])
    const plain = await download!.create(folder('/Marketing'))
    const expires = Math.floor(Date.now() / 1000) * 1000 + 86_400_000
    const link = await download!.create(folder('/Marketing'), { password: 'secret', expires, recipient: 'team' })
    expect(link).toEqual({ kind: 'share', url: plain.url, label: 'Shared Link (password protected)', expires })
    expect(mock.called('sharing/modify_shared_link_settings')[0]!.arg.settings).toEqual({ require_password: true, link_password: 'secret', expires: new Date(expires).toISOString().replace('.000', ''), audience: 'team' })
    mock.put('/Marketing/b.txt', 'b')
    expect(await download!.create(file('/Marketing/b.txt'), { password: 'x' })).toMatchObject({ label: 'Shared Link (password protected)' })
    await expect(download!.create(file('/Marketing/b.txt'), { expires: 1000 })).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(download!.supported(folder('/'))).toBe(false)
  })
  it('requests files', async () => {
    await setup()
    mock.folder('/Inbox')
    const { upload } = s.features.share!
    const expires = Date.UTC(2099, 0, 1)
    expect(await upload!.create(folder('/Inbox'), { expires })).toMatchObject({ kind: 'share', url: expect.stringMatching(/^https:\/\/www\.dropbox\.com\/request\//) as string, expires })
    expect(mock.called('file_requests/create')[0]!.arg).toEqual({ title: 'Inbox', destination: '/Inbox', open: true, deadline: { deadline: '2099-01-01T00:00:00Z' } })
    await expect(upload!.create(folder('/Inbox'), { password: 'x' })).rejects.toMatchObject({ code: 'unsupported' })
    expect(upload!.supported(file('/a.txt'))).toBe(false)
  })
  it('offers web and temporary URLs', async () => {
    await setup()
    mock.put('/My Files/ü #1.txt', 'x')
    const item = await s.features.stat(file('/My Files/ü #1.txt'))
    const [web, signed] = await s.features.urls!(item)
    expect(web).toMatchObject({ kind: 'web', url: 'https://www.dropbox.com/home/My%20Files?preview=%C3%BC%20%231.txt' })
    expect(signed).toMatchObject({ kind: 'signed', url: expect.stringContaining('dropboxusercontent.com') as string })
    expect(signed!.expires! - Date.now()).toBeGreaterThan(3.9 * 3_600_000)
    expect((await s.features.urls!(await s.features.stat(folder('/My Files')))).map(u => u.url)).toEqual(['https://www.dropbox.com/home/My%20Files'])
    mock.intercept('files/get_temporary_link', { status: 409, json: { error_summary: 'not_allowed/', error: { '.tag': 'not_allowed' } } })
    expect((await s.features.urls!(item)).length).toBe(1)
  })
})

describe('quota and locks', () => {
  it('reports the space of individual and team accounts', async () => {
    await setup({ allocated: 1000 })
    mock.put('/a.txt', '0123456789')
    expect(await s.features.quota!()).toEqual({ used: 10, available: 990 })
    const allocation = (limit: number, type: string) => ({ '.tag': 'team', used: 600, allocated: 1000, user_within_team_space_allocated: limit, user_within_team_space_limit_type: { '.tag': type }, user_within_team_space_used_cached: 10 })
    mock.allocation = allocation(0, 'off')
    expect(await s.features.quota!()).toEqual({ used: 10, available: 400 })
    mock.allocation = allocation(50, 'stop_sync')
    expect(await s.features.quota!()).toEqual({ used: 10, available: 40 })
    mock.allocation = allocation(50, 'alert_only')
    expect(await s.features.quota!()).toEqual({ used: 10, available: 400 })
    // The union is open: accounts may get other types of allocation.
    mock.intercept('users/get_space_usage', { status: 200, json: { used: 10, allocation: { '.tag': 'other' } } })
    expect(await s.features.quota!()).toEqual({ used: 10 })
  })
  it('locks and unlocks files', async () => {
    await setup()
    mock.put('/a.txt', 'a'); mock.put('/b.txt', 'b'); mock.lockByOther('/b.txt')
    const { lock } = s.features
    const token = await lock!.lock(file('/a.txt'))
    expect((await s.features.stat(file('/a.txt'))).attributes).toMatchObject({ lockToken: token })
    await lock!.unlock(file('/a.txt'), token)
    expect((await s.features.stat(file('/a.txt'))).attributes.lockToken).toBeUndefined()
    await expect(lock!.lock(file('/b.txt'))).rejects.toMatchObject({ code: 'locked', path: '/b.txt' })
  })
  it('hides locking when the account does not have it', async () => {
    await setup({ fileLocking: false })
    expect(s.features.lock).toBeUndefined()
    await s.close(); await mock.stop()
    await setup({ accountType: 'basic' })
    expect(s.features.lock).toBeUndefined()
    expect(mock.called('users/features/get_values').length).toBe(0)
  })
})
