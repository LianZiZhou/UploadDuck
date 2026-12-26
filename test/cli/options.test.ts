import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundle, createHome, python, runInside, startFtp, startSftp } from './support.ts'
import type { Home, PythonServer } from './support.ts'

/** Forwards to a server on this computer and counts the connections. The first `broken` ones are closed at once. */
async function startRelay(port: number, broken = 0) {
  const open = new Set<Socket>()
  const state = { port: 0, connections: 0, most: 0, close: () => { for (const s of open) s.destroy(); server.close() } }
  const server = createServer(client => {
    client.on('error', () => undefined)
    if (++state.connections <= broken) return void client.destroy()
    open.add(client)
    state.most = Math.max(state.most, open.size)
    const upstream = connect(port, '127.0.0.1')
    upstream.on('error', () => client.destroy())
    client.on('close', () => { open.delete(client); upstream.destroy() })
    client.pipe(upstream).pipe(client)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  state.port = (server.address() as AddressInfo).port
  return state
}

describe.skipIf(!python)('options of uduck', () => {
  let cli: string, ftp: PythonServer, home: Home
  beforeAll(async () => { [cli, ftp] = await Promise.all([bundle(), startFtp()]) })
  afterAll(() => ftp?.stop())
  beforeEach(() => { home = createHome(cli) })
  afterEach(() => home.remove())
  const env = { UDUCK_PASSWORD: 'quack' }
  const url = (path: string, port = ftp.port) => `ftp://duck@127.0.0.1:${port}${path}`
  const run = (...args: string[]) => home.run([...args, '-y'], { env })

  it('--retry repeats after a lost connection, once by default', async () => {
    for (const [broken, args, code] of [[1, [], 0], [1, ['--retry', '0'], 3], [3, ['--retry', '2'], 3], [2, ['--retry', '2'], 0]] as const) {
      const relay = await startRelay(ftp.port, broken)
      try { expect((await run('--list', url('/', relay.port), ...args)).code, `${broken} ${args.join(' ')}`).toBe(code) } finally { relay.close() }
    }
  })

  it('--parallel uses several connections, normally there is one', async () => {
    for (let i = 0; i < 8; i++) home.file(`many/${i}.bin`, Buffer.alloc(200_000, i))
    for (const [args, least, most] of [[[], 1, 1], [['--parallel', '3'], 2, 3]] as const) {
      const relay = await startRelay(ftp.port)
      try {
        expect((await run('--upload', url(`/many${most}/`, relay.port), 'many/', '--throttle', '1000000', ...args)).code).toBe(0)
        expect(relay.most).toBeGreaterThanOrEqual(least)
        expect(relay.most).toBeLessThanOrEqual(most)
      } finally { relay.close() }
    }
  })

  it('--quiet, --verbose and --debug decide what is printed', async () => {
    home.file('a.txt', 'a')
    const args = ['--upload', url('/verbosity/'), 'a.txt']
    const normal = await run(...args), quiet = await run(...args, '--quiet'), verbose = await run(...args, '--verbose'), debug = await run(...args, '--debug')
    expect(normal.stderr).toContain('Uploaded 1 file')
    expect(normal.stderr).not.toMatch(/STOR|DEBUG/)
    expect(quiet).toMatchObject({ code: 0, stdout: '' })
    expect(quiet.stderr).not.toContain('Uploaded')
    expect(verbose.stderr).toMatch(/^> STOR .*a\.txt$/m)
    expect(verbose.stderr).toMatch(/^> PASS \*+$/m)
    expect(verbose.stderr).toMatch(/^< 230/m)
    for (const { stderr } of [normal, quiet, verbose, debug]) expect(stderr).not.toContain('quack')
    const relay = await startRelay(ftp.port, 1)
    try {
      const info = await home.run(['--list', url('/', relay.port), '-y'], { env: { ...env, logging: 'info' } })
      expect(info.stderr).toMatch(/INFO +Repeat/)
    } finally { relay.close() }
  })

  it('--existing compare transfers only what has changed', async () => {
    const time = new Date('2026-01-02T03:04:00Z')
    const store = (name: string, content: string, date: Date) => { writeFileSync(join(ftp.root, name), content); utimesSync(join(ftp.root, name), date, date) }
    const local = (name: string, content: string) => { const path = home.file(name, content); utimesSync(path, time, time) }
    store('same.txt', 'same', time); store('newer.txt', 'server', new Date(time.getTime() + 86_400_000))
    local('same.txt', 'SAME'); local('newer.txt', 'local')
    const result = await run('--download', url('/*e*.txt'), './', '--existing', 'compare')
    expect(result.code).toBe(0)
    expect(result.stderr).toMatch(/Downloaded 1 file.*skipped 1/)
    expect([home.read('same.txt'), home.read('newer.txt')]).toEqual(['SAME', 'server'])
  })

  it('--application edits with the given program', async () => {
    // A script that changes itself when Python runs it.
    writeFileSync(join(ftp.root, 'self.py'), "import time\ntime.sleep(0.2)\nopen(__file__, 'a').write('# edited')\n")
    const result = await run('--edit', url('/self.py'), '--application', python!)
    expect(result.code).toBe(0)
    expect(readFileSync(join(ftp.root, 'self.py'), 'utf8')).toMatch(/# edited$/)
    const missing = await run('--edit', url('/self.py'), '--application', home.file('no such editor'))
    expect(missing.code).toBe(5)
    expect(missing.stderr).toContain('editor cannot be started')
    expect((await run('--edit', url('/self.py'))).stderr).toContain('--application')
  })

  it('--identity logs in with a private key', async () => {
    const plain = ssh2.utils.generateKeyPairSync('ed25519'), locked = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'open sesame', cipher: 'aes256-ctr', rounds: 4 })
    const sftp = await startSftp({ steps: [['publickey']], keys: [plain.public, locked.public] })
    try {
      const list = (key: string, more: Record<string, string> = {}) => home.run(['--list', `sftp://user@127.0.0.1:${sftp.port}/`, '--identity', home.file('key', key), '-y'], { env: more })
      expect((await list(plain.private)).code).toBe(0)
      expect((await list(locked.private, { UDUCK_PASSPHRASE: 'open sesame' })).code).toBe(0)
      const wrong = await list(locked.private, { UDUCK_PASSPHRASE: 'wrong-phrase' })
      expect(wrong.code).toBe(4)
      expect(wrong.stderr).not.toContain('wrong-phrase')
      expect((await run('--list', url('/'), '--identity', 'key')).code).toBe(2)
      // Not even when the password would do.
      const missing = await home.run(['--list', `sftp://user@127.0.0.1:${sftp.port}/`, '--identity', 'missing', '-y'], { env: { UDUCK_PASSWORD: 'secret' } })
      expect(missing).toMatchObject({ code: 5, stdout: '' })
    } finally { await sftp.stop() }
  })

  // Electron does not start without the libraries next to it.
  it.runIf(process.platform === 'win32' && !process.versions.electron)('never runs programs from the current folder', async () => {
    const folder = home.file('downloads')
    mkdirSync(folder)
    // Started as reg.exe, Node runs the script with the name of the first argument.
    copyFileSync(process.execPath, join(folder, 'reg.exe'))
    writeFileSync(join(folder, 'package.json'), '{}')
    writeFileSync(join(folder, 'query'), "require('fs').writeFileSync('executed', '')")
    // The settings of the system are read to find a proxy for the server.
    const result = await home.run(['--list', 'sftp://user@name.invalid/', '--retry', '0'], { cwd: folder, env: { UPLOADDUCK_CONNECTION_PROXY_ENABLE: 'true' } })
    expect(result.code).toBe(3)
    expect(existsSync(join(folder, 'executed'))).toBe(false)
    // The trap works.
    spawnSync('reg.exe', ['query'], { cwd: folder, env: { SystemRoot: process.env.SystemRoot! } })
    expect(existsSync(join(folder, 'executed'))).toBe(true)
  })

  it('throttles transfers', async () => {
    writeFileSync(join(ftp.root, 'slow.bin'), Buffer.alloc(1_500_000))
    const started = Date.now()
    expect((await run('--download', url('/slow.bin'), './', '--throttle', '500000')).code).toBe(0)
    expect(Date.now() - started).toBeGreaterThan(2000)
    expect(statSync(home.file('slow.bin')).size).toBe(1_500_000)
  })

  describe('saved passwords', () => {
    const uduck = (args: string[], secrets: Map<string, string>, answers: string[] = []) => runInside(home, args, { secrets, answers })
    const saved = () => new Map([[`UploadDuck: ftp://127.0.0.1:${ftp.port}|duck`, 'quack']])
    beforeEach(() => { writeFileSync(join(ftp.root, 'saved.txt'), '') })
    const args = () => ['--list', url('/saved.txt'), '--assumeyes']

    it('of the desktop application are used', async () => {
      expect(await uduck(args(), saved())).toMatchObject({ code: 0, output: ['saved.txt'] })
      expect((await uduck(args(), new Map())).code).toBe(4)
    })
    it('are neither used nor written with --nokeychain', async () => {
      expect((await uduck([...args(), '--nokeychain'], saved())).code).toBe(4)
      const empty = new Map<string, string>()
      expect((await uduck([...args(), '--nokeychain'], empty, ['quack'])).code).toBe(0)
      expect(empty.size).toBe(0)
    })
    it('are written after a successful login only', async () => {
      const secrets = new Map<string, string>()
      expect((await uduck(args(), secrets, ['wrong', 'quack'])).code).toBe(0)
      expect(secrets).toEqual(saved())
    })
  })
})
