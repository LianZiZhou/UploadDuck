import { describe, expect, it, vi } from 'vitest'
import type { RemoteItem } from '../../../src/core/contracts/index.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { sampleHosts } from '../../../src/ui/dev/mock.ts'
import { dir, file, HOME, settle, testController } from './support.ts'

const host = sampleHosts[0]!
/** Server contents as a map from folder to children. */
function tree(contents: Record<string, RemoteItem[]>) {
  return { 'browser.list': async (_b: string, d: { path: string }) => { const items = contents[d.path]; if (!items) throw new BackendError('not-found', undefined, { path: d.path }); return items } }
}
const connected = async (options: Parameters<typeof testController>[0] = {}) => { const t = await testController(options); await t.controller.connect(host); return t }

describe('connection', () => {
  it('connects, lists the start folder and shows files', async () => {
    const t = await connected()
    expect(t.session.store.get()).toMatchObject({ status: 'connected', workdir: { path: HOME }, busy: false })
    expect(t.controller.store.get().pane).toBe('files')
    expect(t.names()).toContain('index.html')
    expect(t.names()).not.toContain('.htaccess')
  })
  it('passes credentials on once and keeps none of them', async () => {
    let attempts = 0
    const { controller, called } = await testController({ engine: { 'browser.connect': async () => { attempts++; throw new BackendError('login-failure') } }, answers: { error: async () => attempts < 2, connection: async () => ({ host, credentials: { password: 'secret' } }) } })
    await controller.openConnection()
    expect(called('browser.connect')).toEqual([['mock', host, { password: 'secret' }], ['mock', host, { password: 'secret' }]])
    expect(JSON.stringify([controller.session.store.get(), controller.store.get()])).not.toContain('secret')
  })
  it('returns to the bookmarks after a failure', async () => {
    const t = await connected({ engine: { 'browser.connect': async () => { throw new BackendError('connection-refused') } } })
    expect(t.ui.errors).toHaveLength(1)
    expect(t.session.store.get().status).toBe('idle')
    expect(t.controller.store.get().pane).toBe('bookmarks')
  })
  it('ignores a connection that was stopped', async () => {
    let answer: (() => void) | undefined
    const t = await testController({ engine: { 'browser.connect': () => new Promise((_, reject) => { answer = () => reject(new BackendError('canceled')) }) } })
    const done = t.controller.connect(host)
    await vi.waitFor(() => expect(answer).toBeTruthy())
    await t.controller.run('go.stop')
    answer!()
    await done
    expect(t.session.store.get().status).toBe('idle')
    expect(t.called('browser.disconnect')).toHaveLength(1)
    expect(t.ui.errors).toEqual([])
  })
  it('selects the file that a bookmark points to', async () => {
    const t = await testController()
    const connect = t.controller.connect(host)
    await vi.waitFor(() => expect(t.session.store.get().status).toBe('connecting'))
    t.duck.engine.emit('browser.reload', { browser: 'mock', directories: [HOME], select: [`${HOME}/robots.txt`] })
    await connect
    expect(t.session.selected().map(i => i.name)).toEqual(['robots.txt'])
  })
  it('offers to reconnect after the connection was lost', async () => {
    const answers = [true]
    const t = await connected({ answers: { error: async () => answers.shift() ?? false } })
    await t.session.navigate(dir(`${HOME}/css`))
    t.duck.engine.emit('browser.closed', { browser: 'mock', error: new BackendError('login-failure').toJSON() })
    expect(t.session.store.get().status).toBe('idle')
    await vi.waitFor(() => expect(t.session.store.get().status).toBe('connected'))
    expect(t.called('browser.connect').at(-1)![1]).toMatchObject({ workdir: `${HOME}/css` })
  })
  it('shows the bookmarks after disconnecting', async () => {
    const t = await connected()
    await t.controller.run('go.disconnect')
    expect(t.session.store.get()).toMatchObject({ status: 'idle', busy: false })
    expect(t.session.rows()).toEqual([])
    expect(t.controller.store.get().pane).toBe('bookmarks')
  })
  it('asks before disconnecting when wanted', async () => {
    const confirm = vi.fn(async () => ({ ok: false, checked: false }))
    const t = await connected({ prefs: { 'browser.confirm.disconnect': 'true' }, answers: { confirm } })
    await t.controller.run('go.disconnect')
    expect(t.session.store.get().status).toBe('connected')
    expect(t.controller.beforeClose()).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(2)
  })
  it('closes the window after the user agreed', async () => {
    const t = await connected({ prefs: { 'browser.confirm.disconnect': 'true' } })
    expect(t.controller.beforeClose()).toBe(false)
    await vi.waitFor(() => expect(t.called('window.control')).toEqual([['close']]))
    expect(t.controller.beforeClose()).toBe(true)
  })
})

describe('listing', () => {
  it('shows a large folder while it is still being listed', async () => {
    let finish: ((items: RemoteItem[]) => void) | undefined
    const t = await testController({ engine: { 'browser.list': () => new Promise(resolve => { finish = resolve }) } })
    const done = t.controller.connect(host)
    await vi.waitFor(() => expect(finish).toBeTruthy())
    t.duck.engine.emit('list.chunk', { browser: 'mock', directory: HOME, items: [file(`${HOME}/a`)] })
    t.duck.engine.emit('list.chunk', { browser: 'other', directory: HOME, items: [file(`${HOME}/x`)] })
    t.duck.engine.emit('list.chunk', { browser: 'mock', directory: HOME, items: [file(`${HOME}/b`)] })
    await vi.waitFor(() => expect(t.names()).toEqual(['a', 'b']))
    await vi.waitFor(() => expect(t.session.store.get().busy).toBe(true))
    finish!([file(`${HOME}/a`), file(`${HOME}/b`), file(`${HOME}/c`)])
    await done
    expect(t.names()).toEqual(['a', 'b', 'c'])
    t.duck.engine.emit('list.chunk', { browser: 'mock', directory: HOME, items: [file(`${HOME}/late`)] })
    await settle(150)
    expect(t.names()).toEqual(['a', 'b', 'c'])
  })
  it('lists an expanded folder once and keeps it', async () => {
    const t = await connected()
    const images = t.session.known(`${HOME}/images`)!
    await t.session.toggle(images, true)
    expect(t.names()).toContain('photo-01.jpg')
    await t.session.toggle(images, false)
    expect(t.names()).not.toContain('photo-01.jpg')
    await t.session.toggle(images, true)
    expect(t.called('browser.list').filter(a => (a[1] as { path: string }).path === images.path)).toHaveLength(1)
  })
  it('reloads visible folders, keeps the selection and selects new files', async () => {
    const contents: Record<string, RemoteItem[]> = { [HOME]: [file(`${HOME}/a`), file(`${HOME}/b`)] }
    const t = await connected({ engine: tree(contents) })
    t.select('a', 'b')
    contents[HOME] = [file(`${HOME}/b`), file(`${HOME}/c`)]
    t.duck.engine.emit('browser.reload', { browser: 'mock', directories: [HOME, '/elsewhere'] })
    await vi.waitFor(() => expect(t.names()).toEqual(['b', 'c']))
    await vi.waitFor(() => expect(t.session.selected().map(i => i.name)).toEqual(['b']))
    // New files are selected unless that would replace a selection of the user.
    t.session.select(new Set())
    t.duck.engine.emit('browser.reload', { browser: 'mock', directories: [HOME], select: [`${HOME}/c`] })
    await vi.waitFor(() => expect(t.session.selected().map(i => i.name)).toEqual(['c']))
  })
  it('closes an expanded folder that was deleted', async () => {
    const contents: Record<string, RemoteItem[]> = { [HOME]: [dir(`${HOME}/d`)], [`${HOME}/d`]: [file(`${HOME}/d/x`)] }
    const t = await connected({ engine: tree(contents) })
    await t.session.toggle(dir(`${HOME}/d`), true)
    contents[HOME] = []
    delete contents[`${HOME}/d`]
    await t.session.refresh()
    expect(t.names()).toEqual([])
    expect(t.ui.errors).toEqual([])
  })
  it('asks for versions only with hidden files', async () => {
    const t = await connected()
    await t.controller.run('view.hidden')
    expect(t.called('browser.list').map(a => (a[2] as { versions?: boolean }).versions)).toEqual([undefined, true])
    expect(t.names()).toContain('.htaccess')
  })
})

describe('navigation', () => {
  it('goes into folders, back, forward and up', async () => {
    const t = await connected()
    const at = () => t.session.store.get().workdir!.path
    await t.controller.open(t.session.known(`${HOME}/images`)!)
    expect(at()).toBe(`${HOME}/images`)
    await t.controller.run('go.back')
    expect(at()).toBe(HOME)
    expect(t.session.selected().map(i => i.name)).toEqual(['images'])
    await t.controller.run('go.forward')
    expect(at()).toBe(`${HOME}/images`)
    await t.controller.run('go.up')
    expect(at()).toBe(HOME)
    expect(t.called('browser.setWorkdir').map(a => (a[1] as { path: string }).path)).toEqual([HOME, `${HOME}/images`, HOME, `${HOME}/images`, HOME])
  })
  it('follows links to folders', async () => {
    const t = await connected()
    await t.controller.open(t.session.known(`${HOME}/latest`)!)
    expect(t.session.store.get().workdir).toEqual({ path: `${HOME}/latest`, type: 'directory' })
  })
  it('stays where it was when a folder cannot be opened', async () => {
    const t = await connected({ engine: tree({ [HOME]: [dir(`${HOME}/locked`), file(`${HOME}/a`)] }) })
    t.select('a')
    await t.session.navigate(dir(`${HOME}/locked`))
    expect(t.session.store.get().workdir!.path).toBe(HOME)
    expect(t.session.selected().map(i => i.name)).toEqual(['a'])
    expect(t.controller.context().canBack).toBe(false)
    expect(t.ui.errors).toHaveLength(1)
  })
  it('goes to typed paths and selects files', async () => {
    const t = await connected()
    await t.session.goTo('downloads/readme.txt')
    expect(t.session.store.get().workdir!.path).toBe(`${HOME}/downloads`)
    expect(t.session.selected().map(i => i.name)).toEqual(['readme.txt'])
    await t.session.goTo('/nowhere')
    expect(t.ui.errors).toHaveLength(1)
  })
  it('follows the engine out of a locked vault, but not while the user navigates', async () => {
    const t = await connected()
    const state = t.session.store.get().connection!
    await t.session.navigate(dir(`${HOME}/images/thumbs`))
    t.duck.engine.emit('browser.state', { ...state, workdir: dir(`${HOME}/images`) })
    await vi.waitFor(() => expect(t.names()).toContain('photo-01.jpg'))
    const going = t.session.navigate(dir(`${HOME}/css`))
    t.duck.engine.emit('browser.state', { ...state, workdir: dir(HOME) })
    await going
    expect(t.session.store.get().workdir!.path).toBe(`${HOME}/css`)
  })
})

describe('filter and search', () => {
  it('filters while typing', async () => {
    const t = await connected()
    t.session.setFilter('*.html')
    expect(t.names()).toEqual(['about.html', 'index.html'])
    t.session.setFilter('')
    expect(t.names().length).toBeGreaterThan(5)
  })
  it('searches recursively and shows results as they arrive', async () => {
    let finish: ((items: RemoteItem[]) => void) | undefined
    const t = await connected({ engine: { 'browser.search': () => new Promise(resolve => { finish = resolve }) } })
    const done = t.session.find('photo-1')
    t.duck.engine.emit('search.chunk', { browser: 'mock', query: 'photo-1', items: [file(`${HOME}/images/photo-10.jpg`)] })
    await vi.waitFor(() => expect(t.names()).toEqual(['images', 'photo-10.jpg']))
    finish!([file(`${HOME}/images/photo-10.jpg`), file(`${HOME}/images/photo-11.jpg`)])
    await done
    expect(t.names()).toEqual(['images', 'photo-10.jpg', 'photo-11.jpg'])
    expect(t.session.store.get().search).toMatchObject({ running: false })
    await t.session.toggle(dir(`${HOME}/images`), false)
    expect(t.names()).toEqual(['images'])
    t.session.setFilter('')
    expect(t.names()).toContain('index.html')
  })
  it('keeps partial results of a stopped search and drops those of an abandoned one', async () => {
    const pending: { query: string; reject: (e: unknown) => void }[] = []
    const t = await connected({ engine: { 'browser.search': (_b, _d, query) => new Promise((_, reject) => { pending.push({ query, reject }) }) } })
    const first = t.session.find('a')
    t.duck.engine.emit('search.chunk', { browser: 'mock', query: 'a', items: [file(`${HOME}/a`)] })
    pending[0]!.reject(new BackendError('canceled'))
    await first
    expect(t.names()).toEqual(['a'])
    const second = t.session.find('b')
    t.session.setFilter('index')
    expect(t.called('browser.stop')).toHaveLength(1)
    pending[1]!.reject(new BackendError('canceled'))
    await second
    expect(t.names()).toEqual(['index.html'])
  })
})