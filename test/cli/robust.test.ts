import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo, Server, Socket } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundle, createHome, PROFILE, python, runInside, startFtp, startS3, startSftp, startWebdav } from './support.ts'
import type { Home, PythonServer } from './support.ts'

const listen = (server: Server, at: string | number) => new Promise<void>(done => { if (typeof at === 'string') server.listen(at, done); else server.listen(at, '127.0.0.1', done) })

describe.skipIf(!python)('uduck under difficult conditions', () => {
  let cli: string, sftp: PythonServer, ftp: PythonServer, dav: PythonServer, s3: PythonServer, home: Home
  beforeAll(async () => { [cli, sftp, ftp, dav, s3] = await Promise.all([bundle(), startSftp(), startFtp(), startWebdav(), startS3()]) })
  afterAll(() => Promise.all([sftp, ftp, dav, s3].map(s => s?.stop())))
  beforeEach(() => { home = createHome(cli) })
  afterEach(() => home.remove())
  const url = (path: string) => `sftp://user@127.0.0.1:${sftp.port}${path}`
  const env = { UDUCK_PASSWORD: 'secret' }

  it.each<[string, () => string[], string, RegExp]>([
    ['FTP', () => [`ftp://duck@127.0.0.1:${ftp.port}/`], 'quack', /> PASS \*+/],
    ['WebDAV', () => [`dav://tester@127.0.0.1:${dav.port}/`], 's3cret:pass', /authorization: \*+/i],
    ['S3', () => ['moto:/', '--profile', home.file('p.cyberduckprofile', PROFILE.replace('PORT', String(s3.port))), '-u', 'AKIDEXAMPLE'], 'wJalrXUtnFEMI', /authorization: \*+/i],
  ])('never prints or logs a password: %s', async (_, args, password, masked) => {
    const { code, stderr } = await home.run(['--list', ...args(), '-y', '--verbose', '--debug'], { env: { UDUCK_PASSWORD: password, 'logging.level': 'debug' } })
    expect(code, stderr).toBe(0)
    expect(stderr).toMatch(masked)
    const file = join(home.path, 'support', 'Logs', 'uduck.log'), log = existsSync(file) ? readFileSync(file, 'utf8') : ''
    for (const secret of [password, Buffer.from(`tester:${password}`).toString('base64'), 'Signature=']) for (const text of [stderr, log]) expect(text).not.toContain(secret)
  })

  it('masks passwords when it fails unexpectedly', async () => {
    const crash = home.file('crash.cjs', "setTimeout(() => { throw Object.assign(new Error('Oops: ftp://u:hidden@h/'), { password: 'hidden' }) }, 100)")
    const { code, stderr } = await home.run(['--list', url('/'), '-y'], { env: { ...env, NODE_OPTIONS: `--require "${crash.replaceAll('\\', '/')}"` } })
    expect(code).toBe(1)
    expect(stderr).toContain('Unexpected error: Error: Oops')
    expect(stderr).not.toContain('hidden')
    // Not the source, which is a single line of two megabytes.
    expect(stderr.length).toBeLessThan(2000)
  })

  it('does not report success when it ends without a result', async () => {
    // Input that never comes and that nothing waits for: Node.js ends because there is nothing left to do.
    const hook = home.file('hook.cjs', "const { Readable } = require('node:stream')\nObject.defineProperty(process, 'stdin', { value: new Readable({ read() {} }) })\n")
    const { code } = await home.run(['--list', url('/'), '-y', '--password-stdin'], { env: { NODE_OPTIONS: `--require "${hook.replaceAll('\\', '/')}"` } })
    expect(code).toBe(1)
  })

  it('fails when the results cannot be written', async () => {
    writeFileSync(join(sftp.root, 'a.txt'), '')
    // A file that is only open for reading refuses everything, like a full disk.
    const file = openSync(home.file('readonly', 'x'), 'r')
    try {
      for (const args of [['--list', url('/'), '-y'], ['--version'], ['--help']]) {
        const child = spawn(process.execPath, [cli, ...args], { env: { ...home.env, ...env }, stdio: ['ignore', file, 'pipe'], windowsHide: true })
        let errors = ''
        child.stderr!.on('data', d => { errors += d })
        expect(await new Promise(done => child.on('close', done)), args.join(' ')).toBe(1)
        expect(errors).toContain('The output cannot be written')
      }
    } finally { closeSync(file) }
  })

  /** Starts uduck with a function that acts like Ctrl+C. Windows has no signals for other processes, so that the way of the launcher is used. */
  async function interruptible(args: string[]) {
    if (process.platform !== 'win32') { const started = home.start(args, { env }); return { ...started, interrupt: () => { started.child.kill('SIGINT') }, close: () => undefined } }
    const name = `\\\\.\\pipe\\uduck-test-${process.pid}-${Date.now()}`, sockets: Socket[] = []
    const server = createServer(socket => { socket.on('error', () => undefined); sockets.push(socket) })
    await listen(server, name)
    return { ...home.start(args, { env: { ...env, UDUCK_CONTROL: name } }), interrupt: () => { for (const s of sockets) s.write('\x03') }, close: () => { for (const s of sockets) s.destroy(); server.close() } }
  }

  describe('when it is interrupted', () => {
    it('ends although the server does not answer', async () => {
      const sockets: Socket[] = [], silent = createServer(s => { s.on('error', () => undefined); sockets.push(s) })
      await listen(silent, 0)
      const run = await interruptible(['--list', `ftp://duck@127.0.0.1:${(silent.address() as AddressInfo).port}/`, '-y'])
      try {
        await expect.poll(() => sockets.length, { timeout: 10_000 }).toBe(1)
        const started = Date.now()
        run.interrupt()
        expect((await run.result).code).toBe(130)
        expect(Date.now() - started).toBeLessThan(3000)
      } finally { run.close(); for (const s of sockets) s.destroy(); silent.close() }
    })
  })

  describe('when it is interrupted while it saves the key of a server', () => {
    const knownHosts = () => join(home.path, '.ssh', 'known_hosts')
    /** Interrupts uduck while another program, here the test, keeps it from writing. */
    async function interrupted(releaseAfter?: number) {
      const lock = knownHosts() + '.lock'
      writeFileSync(lock, '')
      const run = await interruptible(['--list', url('/'), '-y'])
      try {
        let errors = ''
        run.child.stderr!.on('data', d => { errors += d })
        await expect.poll(() => errors, { timeout: 10_000 }).toContain('SHA256:')
        await new Promise(done => setTimeout(done, 300))
        const started = Date.now()
        run.interrupt()
        if (releaseAfter !== undefined) setTimeout(() => rmSync(lock, { force: true }), releaseAfter)
        return { ...await run.result, time: Date.now() - started }
      } finally { run.close() }
    }

    it('keeps the key and leaves nothing behind', async () => {
      const { code } = await interrupted(500)
      expect(code).toBe(130)
      expect(readFileSync(knownHosts(), 'utf8')).toContain(`[127.0.0.1]:${sftp.port} ssh-ed25519 `)
      expect(readdirSync(join(home.path, '.ssh')).sort()).toEqual(['config', 'known_hosts'])
    })

    it('is not held up by what a killed run has left behind', async () => {
      const lock = knownHosts() + '.lock', old = new Date(Date.now() - 11_000)
      writeFileSync(lock, '')
      utimesSync(lock, old, old)
      const started = Date.now()
      expect((await home.run(['--list', url('/'), '-y'], { env })).code).toBe(0)
      expect(Date.now() - started).toBeLessThan(5000)
      expect(readdirSync(join(home.path, '.ssh')).sort()).toEqual(['config', 'known_hosts'])
    })

    it('does not wait forever, and says what is missing', async () => {
      const { code, stderr, time } = await interrupted()
      expect(code).toBe(130)
      expect(time).toBeLessThan(6000)
      expect(stderr).toContain('Not everything could be saved')
    })
  })

  it('does not tell an editor the passwords', async () => {
    writeFileSync(join(sftp.root, 'edit.txt'), 'before')
    const editor = home.file('editor.py', "import os, sys\nopen('seen', 'w').write(' '.join(k for k in os.environ if k.startswith(('UDUCK_', 'EDITOR'))))\n")
    const { code } = await home.run(['--edit', url('/edit.txt'), '-y'], { env: { ...env, UDUCK_PASSPHRASE: 'x', EDITOR: `"${python}" "${editor}"` } })
    expect(code).toBe(0)
    expect(home.read('seen')).toBe('EDITOR')
  })

  it('does not append a new version of a file to the beginning of the old one', async () => {
    const size = 6 * 1024 * 1024, file = home.file('big.bin', Buffer.alloc(size, 'a')), target = join(sftp.root, 'big.bin')
    const args = ['--upload', url('/big.bin'), file, '-y']
    const { child, result } = home.start([...args, '--throttle', '1500000'], { env })
    await expect.poll(() => existsSync(target) && readFileSync(target).length, { timeout: 15_000 }).toBeGreaterThan(1024 * 1024)
    child.kill('SIGKILL')
    await result
    writeFileSync(file, Buffer.alloc(size, 'b'))
    utimesSync(file, new Date(), new Date(Date.now() + 60_000))
    expect((await home.run([...args, '--existing', 'resume'], { env })).code).toBe(0)
    expect(readFileSync(target).equals(Buffer.alloc(size, 'b'))).toBe(true)
  })

  it('refuses another certificate than the accepted one, even with --assumeyes', async () => {
    const [one, two] = await Promise.all([startFtp({ tls: 'explicit' }), startFtp({ tls: 'explicit' })])
    try {
      const args = (server: PythonServer) => ['--list', `ftps://duck@127.0.0.1:${server.port}/`], o = { env: { UDUCK_PASSWORD: 'quack' } }
      expect((await runInside(home, args(one), { answers: ['y'], ...o })).code).toBe(0)
      expect((await home.run(args(one), o)).code).toBe(0)
      // Another service on the same computer has a certificate of its own.
      expect((await home.run([...args(two), '-y'], o)).code).toBe(0)
      const file = join(home.path, 'support', 'certificates.json')
      const known = JSON.parse(readFileSync(file, 'utf8')) as { sha256: string }[]
      writeFileSync(file, JSON.stringify(known.map(k => ({ ...k, sha256: 'AA:'.repeat(31) + 'AA' }))))
      const refused = await home.run([...args(one), '-y'], o)
      expect(refused).toMatchObject({ code: 4, stdout: '' })
      expect(refused.stderr).toContain('HAS CHANGED')
    } finally { await Promise.all([one.stop(), two.stop()]) }
  })
})
