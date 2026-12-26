import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundle, converse, createHome, python, startSftp } from './support.ts'
import type { Home, PythonServer } from './support.ts'

describe.skipIf(!python)('uduck in a terminal', () => {
  let cli: string, server: PythonServer, home: Home
  const url = (path: string) => `sftp://user@127.0.0.1:${server.port}${path}`
  const env = { UDUCK_PASSWORD: 'secret' }
  beforeAll(async () => { [cli, server] = await Promise.all([bundle(), startSftp()]) })
  afterAll(() => server?.stop())
  beforeEach(() => { home = createHome(cli) })
  afterEach(() => home.remove())
  /** Makes the server known. */
  const trust = async () => { expect((await home.run(['--list', url('/'), '-y'], { env })).code).toBe(0) }

  it('asks for the host key and the password, which is not shown', async () => {
    writeFileSync(join(server.root, 'a.txt'), 'a')
    const { output, code, missing } = await converse(home, ['--list', url('/')], [['Choice \\[n\\]:', 'y\r'], ['Password:', 'wrong-one\r'], ['Password:', 'secret\r']])
    expect(missing).toBeNull()
    expect(output).toContain('SHA256:')
    expect(output).toContain('a.txt')
    expect(output).not.toMatch(/wrong-one|secret/)
    expect(code).toBe(0)
    expect(readFileSync(join(home.path, '.ssh', 'known_hosts'), 'utf8')).toContain('ssh-ed25519')
  })

  it('does not connect to an unknown server without agreement', async () => {
    const { code } = await converse(home, ['--list', url('/')], [['Choice \\[n\\]:', '\r']], { env })
    expect(code).toBe(4)
    expect(existsSync(join(home.path, '.ssh', 'known_hosts'))).toBe(false)
  })

  it('replaces a changed host key only after a deliberate answer', async () => {
    const file = join(home.path, '.ssh', 'known_hosts')
    const old = `[127.0.0.1]:${server.port} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n`
    writeFileSync(file, old)
    expect((await converse(home, ['--list', url('/')], [['HAS CHANGED[\\s\\S]*new key:', 'y\r']], { env })).code).toBe(4)
    expect(readFileSync(file, 'utf8')).toBe(old)
    expect((await converse(home, ['--list', url('/')], [['HAS CHANGED[\\s\\S]*new key:', 'replace\r']], { env })).code).toBe(0)
    expect(readFileSync(file, 'utf8')).not.toBe(old)
  })

  it('asks what to do with existing files', async () => {
    await trust()
    writeFileSync(join(server.root, 'x.txt'), 'new'); home.file('x.txt', 'old')
    const get = (answer: string) => converse(home, ['--download', url('/x.txt'), 'x.txt'], [['x\\.txt \\(local[\\s\\S]*Choice \\[a\\]:', answer]], { env })
    expect((await get('s\r')).code).toBe(0)
    expect(home.read('x.txt')).toBe('old')
    expect((await get('\r')).code).toBe(1)
    expect(home.read('x.txt')).toBe('old')
    const { code, output } = await get('o\r')
    expect(code).toBe(0)
    expect(output).toContain('Downloaded 1 file')
    expect(home.read('x.txt')).toBe('new')
  })

  it('asks for the direction of a synchronization', async () => {
    await trust()
    mkdirSync(join(server.root, 'sync')); writeFileSync(join(server.root, 'sync/far.txt'), 'far'); home.file('sync/near.txt', 'near')
    const { code, output } = await converse(home, ['--synchronize', url('/sync/'), 'sync/'], [['Upload new and changed files \\(1\\)[\\s\\S]*Choice \\[a\\]:', 'd\r']], { env })
    expect(output).toMatch(/< far\.txt \(new\)[^]*> near\.txt \(new\)/)
    expect(code).toBe(0)
    expect(home.read('sync/far.txt')).toBe('far')
    expect(existsSync(join(server.root, 'sync/near.txt'))).toBe(false)
  })

  it('ends at a prompt with Ctrl+C', async () => {
    await trust()
    const { code, output } = await converse(home, ['--list', url('/')], [['Password:', 'abc\x03']])
    expect(code).toBe(130)
    expect(output).not.toContain('abc')
  })

  it('shows progress in one line, and keeps the partial file after Ctrl+C', async () => {
    await trust()
    const content = Buffer.alloc(8 * 1024 * 1024, 'x')
    writeFileSync(join(server.root, 'big.bin'), content)
    const args = ['--download', url('/big.bin'), './']
    // After Ctrl+C, cmd.exe asks whether to end the start script as well, and has an exit code of its own.
    const script = process.platform === 'win32' && process.versions.electron !== undefined
    const { code, output, missing } = await converse(home, [...args, '--throttle', '1500000'], [['[2-9]\\d% +\\d\\.\\d MB of 8\\.0 MB  [^\\r\\n]*big\\.bin', '\x03'], ...(script ? [['\\(\\w/N\\)', 'y\r'] as [string, string]] : [])], { env })
    expect(missing).toBeNull()
    if (!script) expect(code).toBe(130)
    expect(output).not.toContain('Downloaded')
    expect(existsSync(home.file('big.bin'))).toBe(false)
    const part = home.file('big.bin.duckpart'), data = readFileSync(part)
    expect(data.length).toBeGreaterThan(1024 * 1024)
    data[0] = 0x21; writeFileSync(part, data)
    expect((await home.run(args, { env })).code).toBe(0)
    expect(readFileSync(home.file('big.bin')).subarray(0, 2).toString()).toBe('!x')
  })

  it('does not let file names control the terminal', async () => {
    // Windows cannot store such names, so a right-to-left mark stands for the other characters there.
    const name = process.platform === 'win32' ? 'a\u202egpj.exe' : 'a\x1b[2Jb'
    mkdirSync(join(server.root, 'names')); writeFileSync(join(server.root, 'names', name), '')
    await trust()
    const shown = await converse(home, ['--list', url('/names/')], [], { env })
    expect(shown.output).toContain(process.platform === 'win32' ? 'a\\u202egpj.exe' : 'a\\u001b[2Jb')
    expect((await home.run(['--list', url('/names/')], { env })).stdout).toBe(name + '\n')
  })

  it('uploads an edited file when the editor is closed', async () => {
    await trust()
    writeFileSync(join(server.root, 'edit.txt'), 'before')
    // An editor that saves and ends.
    const editor = home.file('editor.py', "import sys, time\ntime.sleep(0.2)\nopen(sys.argv[1], 'a').write(' after')\n")
    const command = `"${python}" "${editor}"`
    const result = await home.run(['--edit', url('/edit.txt')], { env: { ...env, EDITOR: command } })
    expect(result.stderr).toContain('Uploaded edit.txt')
    expect(result.code).toBe(0)
    expect(readFileSync(join(server.root, 'edit.txt'), 'utf8')).toBe('before after')
  })
})

describe.skipIf(!python)('two-factor login', () => {
  let cli: string, server: PythonServer, home: Home
  beforeAll(async () => {
    [cli, server] = await Promise.all([bundle(), startSftp({ steps: [['password'], ['keyboard-interactive']], rounds: [{ instruction: 'Use your token', prompts: [['Verification code: ', false]], answers: ['123456'] }] })])
    home = createHome(cli)
  })
  afterAll(async () => { home?.remove(); await server?.stop() })

  it('asks for the code', async () => {
    const { output, code } = await converse(home, ['--list', `sftp://user@127.0.0.1:${server.port}/`], [['Choice \\[n\\]:', 'y\r'], ['Verification code:', '123456\r']], { env: { UDUCK_PASSWORD: 'secret' } })
    expect(output).not.toContain('123456')
    expect(code).toBe(0)
  })

  it('fails without a terminal', async () => {
    const result = await home.run(['--list', `sftp://user@127.0.0.1:${server.port}/`, '-y'], { env: { UDUCK_PASSWORD: 'secret' } })
    expect(result.code).toBe(4)
    expect(result.stderr).toContain('There is no terminal')
  })
})
