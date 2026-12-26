// Runs inside the browser window with the mock bridge (see page.test.ts); returns one line per failed expectation.
(async () => {
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)]
  const wait = ms => new Promise(r => setTimeout(r, ms))
  const HOME = '/home/webmaster/public_html'
  const failures = []
  const calls = []
  for (const client of [window.duck.engine, window.duck.shell]) {
    const original = client.call
    client.call = (method, ...args) => { calls.push([method, ...args]); return original(method, ...args) }
  }
  const called = method => calls.filter(c => c[0] === method).map(c => c.slice(1))
  const until = async (what, test) => { for (let i = 0; i < 40; i++) { if (test()) return true; await wait(25) } failures.push(what); return false }
  const equal = (what, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${what}: ${JSON.stringify(actual)}`) }
  const at = (el, dx = 30) => { const b = el.getBoundingClientRect(); return { bubbles: true, cancelable: true, view: window, clientX: b.left + Math.min(dx, b.width / 2), clientY: b.top + b.height / 2 } }
  const mouse = (el, type, o = {}) => el.dispatchEvent(new MouseEvent(type, { ...at(el), ...o }))
  const click = async (el, o) => { for (const t of ['mousedown', 'mouseup', 'click']) mouse(el, t, o); await wait(30) }
  const press = async (key, o = {}) => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o })); await wait(30) }
  const type = async (input, text) => { input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })); await wait(30) }
  const row = name => $$('.k-row').find(r => $('.k-cell-text', r).textContent.startsWith(name))
  const label = name => $('.k-cell-text', row(name))
  const names = () => $$('.k-row').map(r => $('.k-cell-text', r).textContent)
  const button = text => $$('.k-dialog .k-button').find(b => b.textContent.trim() === text)
  const path = () => $('.ub-path input').value
  const drag = async (from, to, o = {}) => {
    const dataTransfer = new DataTransfer()
    mouse(from, 'mousedown', o)
    await wait(20)
    from.dispatchEvent(new DragEvent('dragstart', { ...at(from), ...o, dataTransfer }))
    return drop(dataTransfer, to, o, () => from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer })))
  }
  const drop = async (dataTransfer, to, o = {}, end = () => {}) => {
    // The list accepts a drag first; the window handles the rest without an effect, so that files never replace the page.
    let accepted = false
    document.addEventListener('dragover', e => { accepted = e.defaultPrevented }, { once: true })
    to.dispatchEvent(new DragEvent('dragover', { ...at(to), ...o, dataTransfer }))
    await wait(20)
    if (accepted) to.dispatchEvent(new DragEvent('drop', { ...at(to), ...o, dataTransfer }))
    end()
    await wait(60)
    return accepted
  }
  await until('the start folder is listed', () => row('index.html'))

  // Moving and copying with the mouse
  equal('drop of a file into its own folder', await drag(label('robots.txt'), label('index.html')), false)
  equal('drop of a folder into itself', await drag(label('css'), label('css')), false)
  await drag(label('robots.txt'), label('css'))
  if (await until('moving asks', () => button('Move'))) await click(button('Move'))
  equal('move', called('files.move').at(-1), ['mock', [{ path: `${HOME}/robots.txt`, type: 'file' }], { path: `${HOME}/css`, type: 'directory' }])
  await drag(label('robots.txt'), label('css'), { ctrlKey: true })
  equal('copy with Ctrl', called('files.copy').length, 1)

  // Folders open while a drag rests on them
  await window.duck.engine.call('prefs.set', 'browser.springload.delay.seconds', '0.05')
  await wait(30)
  const resting = new DataTransfer()
  resting.items.add(new File(['x'], 'a.txt'))
  label('downloads').dispatchEvent(new DragEvent('dragover', { ...at(label('downloads')), dataTransfer: resting }))
  await until('spring-loaded folder', () => row('setup.exe'))
  $('.k-list-scroll').dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: document.body, dataTransfer: resting }))

  // Local files
  const local = new DataTransfer()
  local.items.add(new File(['x'], 'a.txt'))
  await drop(local, label('images'))
  await until('dropped files are uploaded', () => called('transfers.add').length === 1)
  equal('upload target', called('transfers.add')[0]?.[0].roots, [{ remote: { path: `${HOME}/images/a.txt`, type: 'file' }, local: 'C:\\Users\\alice\\Desktop\\a.txt' }])

  // Dragging out with Alt
  window.duck.engine.call = (original => (m, ...a) => m === 'files.preview' ? Promise.resolve('C:\\tmp\\' + a[1].path.split('/').pop()) : original(m, ...a))(window.duck.engine.call)
  await drag(label('robots.txt'), label('css'), { altKey: true })
  equal('drag out', called('drag.start').at(-1), [['C:\\tmp\\robots.txt']])

  // Rename in place
  await click(label('robots.txt'))
  await press('F2')
  if (await until('F2 opens the editor', () => $('.k-rename'))) {
    equal('editor text', $('.k-rename').value, 'robots.txt')
    await press('Escape')
    equal('Escape cancels', [called('files.rename').length, !!$('.k-rename')], [0, false])
    await press('Enter')
    await type($('.k-rename'), 'robots.bak')
    await press('Enter')
    if (await until('renaming asks', () => button('Rename'))) await click(button('Rename'))
    equal('rename', called('files.rename').at(-1)?.[2], 'robots.bak')
    equal('focus returns to the list', !!document.activeElement.closest('.ub-list'), true)
  }
  // With the option switched off Enter opens
  await window.duck.engine.call('prefs.set', 'browser.enterkey.rename', 'false')
  await click(label('css'))
  await press('Enter')
  await until('Enter opens the folder', () => path() === `${HOME}/css`)
  equal('Enter does not rename', !!$('.k-rename'), false)
  await press('Backspace')
  await until('back from the folder', () => path() === HOME)
  await window.duck.engine.call('prefs.set', 'browser.enterkey.rename', 'true')

  // Keyboard navigation
  await click(label('images'))
  await press('ArrowRight')
  await until('right arrow expands', () => row('photo-01.jpg'))
  await press('ArrowLeft')
  await until('left arrow collapses', () => !row('photo-01.jpg'))
  await press('ArrowDown', { ctrlKey: true })
  await until('Ctrl+Down opens the folder', () => path() === `${HOME}/images`)
  await press('ArrowUp', { ctrlKey: true })
  await until('Ctrl+Up goes up', () => path() === HOME)
  equal('the folder left is selected', $('.k-sel .k-cell-text')?.textContent, 'images')
  mouse(label('images'), 'dblclick')
  await until('double-click opens the folder', () => path() === `${HOME}/images`)
  await press('Backspace')
  await until('Backspace goes up', () => path() === HOME)

  // Path field
  const field = $('.ub-path input')
  await type(field, 'downloads')
  await press('Enter')
  await until('relative path', () => path() === `${HOME}/downloads`)
  await click($('.ub-path .k-drop'))
  equal('all parents', $$('.k-option').map(o => o.textContent), [`${HOME}/downloads`, HOME, '/home/webmaster', '/home', '/'])
  mouse($$('.k-option')[1], 'mouseup')
  await until('parent chosen', () => path() === HOME)

  // Filter and recursive search
  const search = $('.ub-search input')
  await type(search, '*.html')
  equal('filter', names(), ['about.html', 'index.html'])
  await type(search, 'thumb')
  await press('Enter')
  await until('search', () => row('thumbs'))
  await press('Escape')
  await until('Escape clears the search', () => row('index.html') && search.value === '')

  // Sorting and columns
  const head = text => $$('.k-head-item').find(h => h.textContent.trim().startsWith(text))
  equal('visible columns', $$('.k-head-item').map(h => h.textContent.trim()), ['Filename', 'Size', 'Modified', 'Permissions'])
  await window.duck.engine.call('prefs.set', 'browser.columns', 'name,size,owner')
  await until('columns follow the preference', () => head('Owner'))

  // Quick connect completes from the bookmarks
  const quick = $('.ub-toolbar input')
  quick.focus()
  await type(quick, 'pub')
  equal('inline completion', [quick.value, quick.selectionStart, quick.selectionEnd], ['public Mirror'.replace('public', 'pub' + 'lic'), 3, 13])
  await press('Enter')
  await until('quick connect', () => called('browser.connect').at(-1)?.[1].hostname === 'ftp.example.org')
  await until('unencrypted connection is marked', () => document.title.startsWith('Public Mirror'))

  // Font size of the list, and Enter that opens instead of renaming
  await window.duck.engine.call('prefs.set', 'browser.font.size', '18')
  await until('font size', () => $('.ub-list') && getComputedStyle($('.ub-list')).fontSize === '18px')
  await window.duck.engine.call('prefs.set', 'browser.font.size', '11')

  // Bookmarks: reorder by dragging, import dropped address
  await press('b', { ctrlKey: true })
  await until('bookmarks', () => row('Backups'))
  await drag(label('Backups'), label('Example Web Server'))
  await until('reorder', () => called('bookmarks.reorder').length === 1)
  const url = new DataTransfer()
  url.setData('text/uri-list', 'ftp://files.example.org/pub')
  await drop(url, $('.ub-list .k-list-scroll'))
  await until('dropped address', () => called('bookmarks.save').at(-1)?.[0].hostname === 'files.example.org')

  // Icons of web sites replace those of the protocol
  const DOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  window.duck.engine.call = (original => (m, ...a) => m === 'bookmarks.favicon' ? Promise.resolve(DOT) : original(m, ...a))(window.duck.engine.call)
  const hosts = await window.duck.engine.call('bookmarks.list', 'bookmarks')
  await window.duck.engine.call('bookmarks.save', { ...hosts.find(h => h.nickname === 'Backups'), webUrl: 'https://www.example.net/' })
  await until('web site icon', () => $('.ub-favicon img', row('Backups'))?.naturalWidth === 1)
  equal('one icon only', $$('.ub-favicon').length, 1)
  await window.duck.engine.call('prefs.set', 'bookmark.favicon.download', 'false')
  await until('web site icons switched off', () => !$('.ub-favicon'))

  // Names in the list: the extension stays visible, nothing is reordered, a clipped name has a tip
  await press('b', { ctrlKey: true })
  await until('files again', () => row('index.html'))
  const long = 'invoice.pdf' + ' '.repeat(60) + 'x'.repeat(150) + '.exe', spoofed = 'photo\u202egpj.exe'
  for (const name of [long, spoofed]) await window.duck.engine.call('files.touch', 'mock', { path: HOME, type: 'directory' }, name)
  window.duck.engine.emit('browser.reload', { browser: 'mock', directories: [HOME] })
  await until('new names', () => row('invoice') && row('photo\ufffd'))
  const cell = $('.k-first', row('invoice')).getBoundingClientRect(), extension = $('.k-extension', row('invoice')).getBoundingClientRect()
  equal('extension of a long name', [$('.k-extension', row('invoice')).textContent, extension.width > 10, extension.right <= cell.right + 1], ['.exe', true, true])
  equal('spoofed name', label('photo').textContent, 'photo\ufffdgpj.exe')
  for (const direction of ['rtl', 'ltr']) {
    document.documentElement.dir = direction
    await wait(50)
    const [name, end] = ['.k-name', '.k-extension'].map(s => $(s, row('index.html')).getBoundingClientRect())
    equal('the extension is at the end of the name, ' + direction, end.left >= name.right - 1, true)
  }

  // The list changes while its menu is open: the command still belongs to the file it was opened for
  await click(label('index.html'))
  label('index.html').dispatchEvent(new PointerEvent('contextmenu', { ...at(label('index.html')), button: 2, pointerType: 'mouse' }))
  await until('context menu', () => $('.k-menu [data-id="file.delete"]'))
  for (const step of [{ clientX: 1 }, { clientX: 30 }]) mouse($('.k-menu [data-id="file.delete"]'), 'mousemove', step)
  await window.duck.engine.call('files.delete', 'mock', [{ path: HOME + '/about.html', type: 'file' }])
  await until('list without the other file', () => !row('about.html'))
  mouse($('.k-menu [data-id="file.delete"]'), 'mousedown'); mouse($('.k-menu [data-id="file.delete"]'), 'mouseup')
  if (await until('deleting asks', () => button('Delete'))) {
    equal('question names the file', /\u2022 (.*?)(?=Do not ask|$)/.exec($('.k-message').textContent)?.[1], 'index.html')
    equal('Cancel is the default', document.activeElement.textContent, 'Cancel')
    await press('Escape')
  }
  return failures
})()
