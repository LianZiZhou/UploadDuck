import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isInterpreter } from '../../../src/core/editor/apps.ts'
import { execArguments, linuxApps, mediaTypes, parseDesktopFile, parseExec } from '../../../src/core/editor/linux.ts'
import { parseApplications } from '../../../src/core/editor/macos.ts'
import { parseHandlers, windowsApps } from '../../../src/core/editor/windows.ts'

const root = resolve('.tmp/engine/apps-test').replace(/\\/g, '/')
const posix = (p: string) => p.replace(/^[A-Z]:/i, '')

describe('Linux desktop entries', () => {
  const write = async (path: string, text: string) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text) }
  const app = (name: string, exec: string, mime: string, more = '') => `[Desktop Entry]\nType=Application\nName=${name}\nExec=${exec}\nMimeType=${mime}\n${more}\n[Desktop Action new]\nName=Other\nExec=other\n`
  beforeAll(async () => {
    await rm(root, { recursive: true, force: true })
    await write('usr/applications/gedit.desktop', app('Text Editor', 'gedit %U', 'text/plain;', 'Name[de]=Texteditor'))
    await write('usr/applications/vim.desktop', app('Vim', 'vim %F', 'text/plain;', 'Terminal=true'))
    await write('usr/applications/code.desktop', app('Code', '"/opt/my code/code" --new-window %F', 'text/plain;text/html;'))
    await write('usr/applications/kde/kate.desktop', app('Kate', 'kate -b %U', 'text/plain;'))
    await write('usr/applications/hidden.desktop', app('Hidden', 'hidden %f', 'text/plain;'))
    await write('home/.local/share/applications/hidden.desktop', '[Desktop Entry]\nHidden=true\n')
    await write('usr/applications/firefox.desktop', app('Firefox', 'firefox %u', 'text/html;'))
    await write('usr/applications/mimeapps.list', '[Default Applications]\ntext/plain=gedit.desktop;\n')
    await write('home/.config/mimeapps.list', '[Default Applications]\ntext/plain=kde-kate.desktop\n[Added Associations]\ntext/html=gedit.desktop;\n[Removed Associations]\ntext/html=firefox.desktop;\n')
  })
  afterAll(() => rm(root, { recursive: true, force: true }))
  // On Windows a drive letter would be split at the colon of the search path; the current drive is implied instead.
  const registry = (started: string[][] = []) => linuxApps({ XDG_DATA_DIRS: posix(root) + '/usr', XDG_CONFIG_DIRS: posix(root) + '/etc', LANG: 'de_CH.UTF-8' }, posix(root) + '/home', async (p, a) => { started.push([p, ...a]) })

  it('orders by the choice of the user, localises names and leaves out unusable entries', async () => {
    const apps = await registry().find('a.txt')
    expect(apps[0]).toEqual({ id: 'kde-kate.desktop', name: 'Kate', path: 'kate' })
    expect(apps.map(a => a.name)).toEqual(['Kate', 'Texteditor', 'Code'])
  })
  it('honours added and removed associations', async () => {
    expect((await registry().find('a.html')).map(a => a.id)).toEqual(['gedit.desktop', 'code.desktop', 'kde-kate.desktop'])
    expect(await registry().find('a.png')).toEqual([])
  })
  it('expands field codes', async () => {
    const started: string[][] = []
    const r = registry(started)
    const code = (await r.find('a.txt')).find(a => a.name === 'Code')!
    await r.open(code, '/tmp/a b.txt')
    expect(started).toEqual([['/opt/my code/code', '--new-window', '/tmp/a b.txt']])
    expect(execArguments(['x', '%i', '--name=%c', '100%%', 'file=%f'], '/f')).toEqual(['x', '--name=', '100%', 'file=/f'])
    expect(execArguments(['x'], '/f')).toEqual(['x', '/f'])
    expect(parseExec('sh -c "echo \\"a b\\"" x')).toEqual(['sh', '-c', 'echo "a b"', 'x'])
  })
  it('passes names on as they are', async () => {
    const names = ['-rf.txt', 'a"b\'c.txt', '%f %U $(id) `id` & ; |.txt', '--new-window']
    for (const name of names) expect(execArguments(['x', '%f', '--file=%f'], `/tmp/${name}`)).toEqual(['x', `/tmp/${name}`, `--file=/tmp/${name}`])
  })
  it('parses groups and knows textual types', () => {
    expect(parseDesktopFile('# c\n[A]\nx = 1\nx=2\n[B]\nx=3').get('A')!.get('x')).toBe('1')
    expect(mediaTypes('a.json')).toEqual(['application/json', 'text/plain'])
    expect(mediaTypes('Makefile')).toEqual(['text/plain'])
    expect(mediaTypes('a.png')).toEqual(['image/png'])
  })
})

describe('macOS applications', () => {
  it('reads the answer of LaunchServices', () => {
    expect(parseApplications('[{"path":"/System/Applications/TextEdit.app","name":"TextEdit"},{"path":"/Applications/BBEdit.app","name":"BBEdit.app"}]')).toEqual([
      { id: '/System/Applications/TextEdit.app', name: 'TextEdit', path: '/System/Applications/TextEdit.app' }, { id: '/Applications/BBEdit.app', name: 'BBEdit', path: '/Applications/BBEdit.app' }])
  })
})

it('knows programs that would run a script instead of showing it', () => {
  const runs = (path: string) => isInterpreter({ id: path, name: '', path })
  for (const p of ['C:\\Program Files\\AutoHotkey\\v2\\AutoHotkey64.exe', 'C:\\Java\\javaws.exe', 'C:\\Program Files\\Git\\git-bash.exe', 'C:\\R\\bin\\Rscript.exe', 'C:\\lua\\lua54.exe', 'C:\\Tcl\\bin\\wish86t.exe', '/usr/bin/zsh', '/usr/bin/deno']) expect([p, runs(p)]).toEqual([p, true])
  for (const p of ['C:\\Windows\\notepad.exe', 'C:\\Program Files\\Notepad++\\notepad++.exe', 'C:\\Code\\Code.exe', '/usr/bin/gedit', '/Applications/TextEdit.app', '/Applications/Nova.app', '/usr/bin/kate', '/usr/bin/lunacy']) expect([p, runs(p)]).toEqual([p, false])
})

describe('Windows applications', () => {
  it('puts the default handler first', () => {
    expect(parseHandlers('0\tC:\\a.exe\tA\r\n1\t照片查看器\t照片查看器\r\n\r\n')).toEqual([{ id: '照片查看器', name: '照片查看器', path: '照片查看器' }, { id: 'C:\\a.exe', name: 'A', path: 'C:\\a.exe' }])
  })
  it.runIf(process.platform === 'win32')('asks the shell of this computer', async () => {
    const apps = await windowsApps(join(root, 'win')).find('a.txt')
    expect(apps.length).toBeGreaterThan(0)
    expect(apps.every(a => a.id && a.name)).toBe(true)
  })
})
