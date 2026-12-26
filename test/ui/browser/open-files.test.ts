/** Files opened with the application: dock icon, second start, command line. */
import { describe, expect, it, vi } from 'vitest'
import type { Host } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { sampleCapabilities, sampleHosts, sampleProtocols } from '../../../src/ui/dev/mock.ts'
import type { BrowserState } from '../../../src/shared/api.ts'
import type { Ui } from '../../../src/ui/windows/browser/ui.ts'
import { dir, HOME, settle, testController } from './support.ts'

const [sftpHost, ftpHost, s3Host] = sampleHosts as [Host, Host, Host, Host]
type Test = Awaited<ReturnType<typeof testController>>
const open = (t: Test, ...args: string[]) => t.duck.shell.emit('command', { command: 'file.upload', args })
const choose = (host: Host | undefined) => vi.fn<Ui['chooseHost']>(async () => host)
const uploads = (t: Test) => t.called('transfers.add').map(a => a[0] as { host: Host; roots: { remote: { path: string }; local: string }[] })
const targets = (t: Test) => uploads(t).map(u => [u.host.uuid, ...u.roots.map(r => r.remote.path)])
/** Connection to `host` with other properties than the mock gives it. */
const state = (host: Host, change: Partial<BrowserState>): BrowserState => ({ id: 'mock', host, descriptor: sampleProtocols[1]!, home: dir(HOME), workdir: dir(HOME), capabilities: sampleCapabilities, secure: true, ...change })

describe('without a connection', () => {
  it('asks for a bookmark, connects and uploads to its folder', async () => {
    const chooseHost = choose(sftpHost)
    const t = await testController({ answers: { chooseHost } })
    open(t, 'C:\\a.txt', 'C:\\b.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([[sftpHost.uuid, `${HOME}/a.txt`, `${HOME}/b.txt`]]))
    // Proposes the server that was used last.
    expect(chooseHost.mock.calls[0]![0]).toMatchObject({ selected: sftpHost.uuid, hosts: sampleHosts })
    expect(t.session.store.get().status).toBe('connected')
    expect(t.controller.store.get().pane).toBe('files')
  })
  it('asks once for files that arrive one by one', async () => {
    let answer: ((host: Host) => void) | undefined
    const chooseHost = vi.fn<Ui['chooseHost']>(() => new Promise(resolve => { answer = resolve }))
    const t = await testController({ answers: { chooseHost } })
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(answer).toBeTruthy())
    open(t, 'C:\\b.txt')
    answer!(sftpHost)
    await vi.waitFor(() => expect(t.session.store.get().status).toBe('connecting'))
    open(t, 'C:\\c.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([[sftpHost.uuid, `${HOME}/a.txt`, `${HOME}/b.txt`, `${HOME}/c.txt`]]))
    expect(chooseHost).toHaveBeenCalledOnce()
  })
  it('uploads nothing when canceled or when the connection fails, and asks again next time', async () => {
    const chooseHost = vi.fn<Ui['chooseHost']>().mockResolvedValueOnce(undefined).mockResolvedValue(ftpHost)
    const t = await testController({ answers: { chooseHost }, engine: { 'browser.connect': async () => { throw new BackendError('connection-refused') } } })
    open(t, 'C:\\a.txt')
    await settle(30)
    expect(t.called('browser.connect')).toEqual([])
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(t.ui.errors).toHaveLength(1))
    await settle(30)
    expect(chooseHost).toHaveBeenCalledTimes(2)
    expect(uploads(t)).toEqual([])
  })
  it('opens the connection dialog when there are no bookmarks', async () => {
    const connection = vi.fn<Ui['connection']>(async () => ({ host: sftpHost, credentials: { password: 'secret' } }))
    const t = await testController({ answers: { connection }, engine: { 'bookmarks.list': async () => [] } })
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([[sftpHost.uuid, `${HOME}/a.txt`]]))
    expect(t.called('browser.connect')).toEqual([['mock', sftpHost, { password: 'secret' }]])
    expect(JSON.stringify(uploads(t))).not.toContain('secret')
  })
  it('does not offer read-only bookmarks', async () => {
    const chooseHost = choose(undefined)
    const t = await testController({ answers: { chooseHost }, engine: { 'bookmarks.list': async () => [{ ...sftpHost, readOnly: true }, ftpHost] } })
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(chooseHost).toHaveBeenCalled())
    expect(chooseHost.mock.calls[0]![0].hosts).toEqual([ftpHost])
  })
  it('leaves a connection alone that was opened while asking', async () => {
    let answer: ((host: Host) => void) | undefined
    const t = await testController({ answers: { chooseHost: () => new Promise(resolve => { answer = resolve }) } })
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(answer).toBeTruthy())
    await t.controller.connect(ftpHost)
    answer!(sftpHost)
    await vi.waitFor(() => expect(targets(t)).toEqual([[sftpHost.uuid, `${HOME}/a.txt`]]))
    expect(t.session.store.get().host?.uuid).toBe(ftpHost.uuid)
  })
})

describe('with a connection', () => {
  it('proposes the open server and uploads to its current folder', async () => {
    const chooseHost = choose(sftpHost)
    const t = await testController({ answers: { chooseHost } })
    await t.controller.connect(sftpHost)
    await t.session.navigate(dir(`${HOME}/css`))
    t.controller.setPane('bookmarks')
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([[sftpHost.uuid, `${HOME}/css/a.txt`]]))
    expect(t.controller.store.get().pane).toBe('files')
    expect(chooseHost.mock.calls[0]![0].selected).toBe(sftpHost.uuid)
  })
  it('uploads nothing when the question is canceled', async () => {
    const chooseHost = choose(undefined)
    const t = await testController({ answers: { chooseHost } })
    await t.controller.connect(sftpHost)
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(chooseHost).toHaveBeenCalledOnce())
    await settle(30)
    expect(uploads(t)).toEqual([])
  })
  it('also offers an open server that is no bookmark', async () => {
    const visitor = { ...sftpHost, uuid: 'visitor', nickname: undefined, hostname: 'other.example.net' } as Host
    const chooseHost = choose(visitor)
    const t = await testController({ answers: { chooseHost } })
    await t.controller.connect(visitor)
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([['visitor', `${HOME}/a.txt`]]))
    expect(chooseHost.mock.calls[0]![0]).toMatchObject({ selected: 'visitor', hosts: [{ uuid: 'visitor' }, ...sampleHosts] })
  })
  it('asks when the server is read-only', async () => {
    const t = await testController({ answers: { chooseHost: choose(sftpHost) }, engine: { 'browser.connect': async (_, host) => state(host, { capabilities: { ...sampleCapabilities, write: false } }) } })
    await t.controller.connect(ftpHost)
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([[sftpHost.uuid, `${HOME}/a.txt`]]))
    expect(t.session.store.get().host?.uuid).toBe(ftpHost.uuid)
  })
  it('asks for the folder when only volumes are listed', async () => {
    const t = await testController({ answers: { chooseHost: choose(s3Host), text: async () => '/bucket/in' }, engine: { 'browser.connect': async (_, host) => state(host, { descriptor: sampleProtocols[3]!, home: dir('/'), workdir: dir('/') }) } })
    open(t, 'C:\\a.txt')
    await vi.waitFor(() => expect(targets(t)).toEqual([[s3Host.uuid, '/bucket/in/a.txt']]))
    expect(t.ui.errors).toEqual([])
  })
})
